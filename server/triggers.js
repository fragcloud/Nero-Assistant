'use strict';

/**
 * Autonomy Triggers (`server/triggers.js` — Session 3 §5).
 *
 * Supported trigger types: `schedule` (croner), `file` (chokidar, folder clutter
 * threshold with debounce), `system` (systeminformation: CPU / RAM / battery),
 * `webhook` (completion events from S2b) and `routine` (accepted habit suggestion).
 *
 * Execution invariants:
 * - Tool actions always go through `tools.execute(..., { origin: 'trigger' })`, so the
 *   existing `gate.js` Autonomy Mode x Risk Tier matrix decides the outcome. Triggers
 *   never bypass or reimplement the gate.
 * - Proactive etiquette: rolling hourly cap, per-trigger cooldown, quiet hours, dedupe.
 * - Focus Mode / Silent Companion Mode turn proactive items into silent `suggestion`
 *   events, never spoken audio.
 * - Emergency Stop pauses every trigger until the user re-enables them.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const knowledge = require('./knowledge');
const { getLogger } = require('./logger');

const TRIGGER_TYPES = ['schedule', 'file', 'system', 'webhook', 'routine'];
const ACTION_KINDS = ['notify', 'tool', 'prompt'];
const SYSTEM_METRICS = ['cpu', 'mem', 'battery'];
const DEFAULT_COOLDOWN_SEC = 300;
const DEFAULT_PROACTIVE_PER_HOUR = 4;
const DEFAULT_QUIET_HOURS = { enabled: true, start: 22, end: 7 };
const DEFAULT_FILE_MAX = 25;
const DEFAULT_FILE_DEBOUNCE_MS = 3_000;
const SYSTEM_POLL_MS = 60_000;

function asInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function expandHome(rawPath) {
  const value = String(rawPath ?? '').trim();
  if (!value) return '';
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function triggerError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Validate one trigger spec (including its `action`) and return a normalized copy.
 * @returns {{ok: boolean, spec?: object, error?: string}}
 */
function normalizeSpec(type, rawSpec, { tools = null } = {}) {
  if (!TRIGGER_TYPES.includes(type)) return { ok: false, error: `unknown trigger type: ${type}` };
  if (!isPlainObject(rawSpec)) return { ok: false, error: 'spec must be an object' };
  const spec = { ...rawSpec };
  const action = spec.action;

  if (!isPlainObject(action)) return { ok: false, error: 'spec.action is required' };
  if (!ACTION_KINDS.includes(action.kind)) return { ok: false, error: `unknown action kind: ${action.kind}` };

  const cleanAction = { kind: action.kind };
  if (action.kind === 'notify' || action.kind === 'prompt') {
    const text = String(action.text ?? '').trim();
    const max = action.kind === 'prompt' ? 2000 : 500;
    if (!text) return { ok: false, error: 'action.text is required' };
    if (text.length > max) return { ok: false, error: `action.text exceeds ${max} chars` };
    cleanAction.text = text;
  } else {
    const tool = String(action.tool ?? '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(tool)) return { ok: false, error: 'action.tool is invalid' };
    if (tools && typeof tools.hasTool === 'function' && !tools.hasTool(tool)) {
      return { ok: false, error: `unknown tool: ${tool}` };
    }
    const args = isPlainObject(action.args) ? action.args : {};
    if (JSON.stringify(args).length > 2000) return { ok: false, error: 'action.args is too large' };
    cleanAction.tool = tool;
    cleanAction.args = args;
  }

  if (type === 'schedule') {
    const cron = String(spec.cron ?? '').trim();
    if (!cron || cron.length > 100) return { ok: false, error: 'cron expression is required' };
    const timezone = spec.timezone === undefined ? undefined : String(spec.timezone).slice(0, 64);
    return { ok: true, spec: { cron, ...(timezone ? { timezone } : {}), action: cleanAction } };
  }

  if (type === 'file') {
    const targetPath = expandHome(spec.path);
    if (!targetPath) return { ok: false, error: 'file path is required' };
    if (/^[\\/]{2}/.test(targetPath)) return { ok: false, error: 'UNC paths are not allowed' };
    return {
      ok: true,
      spec: {
        path: targetPath,
        max_files: asInt(spec.max_files, DEFAULT_FILE_MAX, 1, 100_000),
        debounce_ms: asInt(spec.debounce_ms, DEFAULT_FILE_DEBOUNCE_MS, 200, 60_000),
        action: cleanAction,
      },
    };
  }

  if (type === 'system') {
    const metric = String(spec.metric ?? '').toLowerCase();
    if (!SYSTEM_METRICS.includes(metric)) return { ok: false, error: `metric must be one of ${SYSTEM_METRICS.join(', ')}` };
    const threshold = Number(spec.threshold);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
      return { ok: false, error: 'threshold must be between 0 and 100' };
    }
    const comparator = spec.comparator === '<=' || spec.comparator === '>=' ? spec.comparator : metric === 'battery' ? '<=' : '>=';
    return { ok: true, spec: { metric, threshold, comparator, action: cleanAction } };
  }

  if (type === 'webhook') {
    const contains = spec.contains === undefined ? '' : String(spec.contains).trim().slice(0, 200);
    return { ok: true, spec: { contains, action: cleanAction } };
  }

  const sequenceKey = String(spec.sequence_key ?? '').trim();
  if (!sequenceKey || sequenceKey.length > 500) return { ok: false, error: 'sequence_key is required' };
  return { ok: true, spec: { sequence_key: sequenceKey, action: cleanAction } };
}

function createTriggers({
  db,
  getConfig = () => knowledge.getConfigStore().getConfig(),
  emit = () => {},
  gate = null,
  tools = null,
  live = null,
  logger = null,
  now = () => Date.now(),
  cronFactory = null,
  watchFn = null,
  si = null,
  getMode = () => 'casual',
  proactivePerHour = null,
  quietHours = null,
  dedupeWindowMs = 60 * 60_000,
  systemPollMs = SYSTEM_POLL_MS,
} = {}) {
  const log = logger || getLogger().child('triggers');
  const runtimes = new Map();
  const debounceTimers = new Map();
  const deliveryLog = [];
  let started = false;
  let systemTimer = null;
  let routineTimer = null;
  let pollBusy = false;

  const statement = {
    all: db.prepare('SELECT * FROM triggers ORDER BY id'),
    byId: db.prepare('SELECT * FROM triggers WHERE id = ?'),
    insert: db.prepare(
      `INSERT INTO triggers (type, spec_json, enabled, created_by, cooldown_sec, last_run_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    ),
    remove: db.prepare('DELETE FROM triggers WHERE id = ?'),
    touch: db.prepare('UPDATE triggers SET last_run_at = ? WHERE id = ?'),
    metaGet: db.prepare('SELECT value FROM meta WHERE key = ?'),
    metaSet: db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ),
  };

  let paused = statement.metaGet.get('triggers_paused')?.value === '1';

  function shapeRow(row) {
    if (!row) return null;
    let spec = {};
    try {
      spec = JSON.parse(row.spec_json);
    } catch {
      spec = {};
    }
    return {
      id: row.id,
      type: row.type,
      spec,
      enabled: Boolean(row.enabled),
      created_by: row.created_by,
      cooldown_sec: row.cooldown_sec,
      last_run_at: row.last_run_at,
    };
  }

  function listTriggers() {
    return statement.all.all().map(shapeRow);
  }

  function getTrigger(id) {
    return shapeRow(statement.byId.get(Number(id)));
  }

  function cronLib() {
    if (cronFactory) return cronFactory;
    // eslint-disable-next-line global-require
    return require('croner').Cron;
  }

  function validateCron(expression) {
    const Cron = cronLib();
    try {
      const job = new Cron(expression);
      job.stop?.();
      return true;
    } catch {
      return false;
    }
  }

  function validateFilePath(specPath) {
    // eslint-disable-next-line global-require
    const { checkFilePath } = require('./gate');
    const verdict = checkFilePath(specPath, 'list');
    if (verdict.blocked) throw triggerError('INVALID_PATH', `path is blocked: ${verdict.reason}`);
    return verdict.canonicalPath || specPath;
  }

  function createTrigger({ type, spec, action, enabled = true, cooldown_sec = DEFAULT_COOLDOWN_SEC, created_by = 'user' } = {}) {
    const merged = isPlainObject(spec) ? { ...spec } : {};
    if (action !== undefined) merged.action = action;
    const normalized = normalizeSpec(type, merged, { tools });
    if (!normalized.ok) throw triggerError('INVALID_TRIGGER', normalized.error);
    if (type === 'schedule' && !validateCron(normalized.spec.cron)) {
      throw triggerError('INVALID_TRIGGER', 'invalid cron expression');
    }
    if (type === 'file') normalized.spec.path = validateFilePath(normalized.spec.path);

    const cooldown = asInt(cooldown_sec, DEFAULT_COOLDOWN_SEC, 0, 86_400);
    const info = statement.insert.run(
      type,
      JSON.stringify(normalized.spec),
      enabled ? 1 : 0,
      String(created_by || 'user').slice(0, 32),
      cooldown,
    );
    const created = getTrigger(Number(info.lastInsertRowid));
    sync();
    return created;
  }

  function updateTrigger(id, patch = {}) {
    const existing = getTrigger(id);
    if (!existing) throw triggerError('NOT_FOUND', `trigger ${id} not found`);

    const nextType = patch.type === undefined ? existing.type : patch.type;
    const nextSpec =
      patch.spec === undefined && patch.action === undefined
        ? existing.spec
        : { ...(patch.spec !== undefined ? patch.spec : existing.spec), ...(patch.action !== undefined ? { action: patch.action } : {}) };
    const normalized = normalizeSpec(nextType, nextSpec, { tools });
    if (!normalized.ok) throw triggerError('INVALID_TRIGGER', normalized.error);
    if (nextType === 'schedule' && !validateCron(normalized.spec.cron)) {
      throw triggerError('INVALID_TRIGGER', 'invalid cron expression');
    }
    if (nextType === 'file') normalized.spec.path = validateFilePath(normalized.spec.path);

    const nextEnabled = patch.enabled === undefined ? existing.enabled : Boolean(patch.enabled);
    const nextCooldown =
      patch.cooldown_sec === undefined ? existing.cooldown_sec : asInt(patch.cooldown_sec, DEFAULT_COOLDOWN_SEC, 0, 86_400);

    db.prepare('UPDATE triggers SET type = ?, spec_json = ?, enabled = ?, cooldown_sec = ? WHERE id = ?').run(
      nextType,
      JSON.stringify(normalized.spec),
      nextEnabled ? 1 : 0,
      nextCooldown,
      existing.id,
    );
    if (nextEnabled && paused && patch.enabled === true) resumeAll('trigger_enabled');
    sync();
    return getTrigger(existing.id);
  }

  function deleteTrigger(id) {
    stopRuntime(Number(id));
    const removed = statement.remove.run(Number(id)).changes > 0;
    if (removed) sync();
    return removed;
  }

  // ---- Runtime ----

  function stopRuntime(id) {
    const runtime = runtimes.get(id);
    if (!runtime) return;
    runtimes.delete(id);
    try {
      runtime.stop?.();
    } catch {
      /* ignore */
    }
    const timer = debounceTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(id);
    }
  }

  function stopAllRuntimes() {
    for (const id of [...runtimes.keys()]) stopRuntime(id);
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
    if (systemTimer) {
      clearInterval(systemTimer);
      systemTimer = null;
    }
    if (routineTimer) {
      clearInterval(routineTimer);
      routineTimer = null;
    }
  }

  function fileCount(targetPath) {
    let count = 0;
    try {
      for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
        if (entry.isFile()) count += 1;
      }
    } catch {
      return -1;
    }
    return count;
  }

  function startFileRuntime(row) {
    const watch = watchFn || require('chokidar').watch;
    const targetPath = row.spec.path;
    let watcher = null;
    try {
      watcher = watch(targetPath, { ignoreInitial: true, depth: 0, persistent: false });
    } catch (err) {
      log.warn(`failed to watch ${targetPath}: ${err.message}`);
      return { stop: () => {} };
    }
    const check = () => {
      const count = fileCount(targetPath);
      if (count >= Number(row.spec.max_files || DEFAULT_FILE_MAX)) {
        void fire(row.id, 'file');
      }
    };
    const debounced = () => {
      if (debounceTimers.has(row.id)) clearTimeout(debounceTimers.get(row.id));
      const timer = setTimeout(() => {
        debounceTimers.delete(row.id);
        check();
      }, Number(row.spec.debounce_ms) || DEFAULT_FILE_DEBOUNCE_MS);
      timer.unref?.();
      debounceTimers.set(row.id, timer);
    };
    watcher.on?.('add', debounced);
    watcher.on?.('unlink', debounced);
    watcher.on?.('error', (err) => log.warn(`file watcher error (${targetPath}): ${err?.message || err}`));
    return { stop: () => watcher.close?.() };
  }

  function startScheduleRuntime(row) {
    const Cron = cronLib();
    let job = null;
    try {
      job = new Cron(row.spec.cron, { timezone: row.spec.timezone || undefined, protect: true }, () => {
        void fire(row.id, 'schedule');
      });
    } catch (err) {
      log.warn(`failed to schedule trigger ${row.id}: ${err.message}`);
      return { stop: () => {} };
    }
    return { stop: () => job.stop?.() };
  }

  function sync() {
    if (!started) return;
    for (const id of [...runtimes.keys()]) stopRuntime(id);
    if (paused) return;
    for (const row of listTriggers()) {
      if (!row.enabled) continue;
      if (row.type === 'schedule') runtimes.set(row.id, startScheduleRuntime(row));
      else if (row.type === 'file') runtimes.set(row.id, startFileRuntime(row));
    }
    startSystemPollIfNeeded();
  }

  function systemTriggers() {
    return paused ? [] : listTriggers().filter((row) => row.enabled && row.type === 'system');
  }

  function startSystemPollIfNeeded() {
    const hasSystem = systemTriggers().length > 0;
    if (hasSystem && !systemTimer) {
      systemTimer = setInterval(() => void pollSystem(), Math.max(5_000, Number(systemPollMs) || SYSTEM_POLL_MS));
      systemTimer.unref?.();
    } else if (!hasSystem && systemTimer) {
      clearInterval(systemTimer);
      systemTimer = null;
    }
  }

  async function pollSystem() {
    if (pollBusy || paused) return;
    const rows = systemTriggers();
    if (rows.length === 0) return;
    pollBusy = true;
    try {
      const api = si || require('systeminformation');
      let cpuLoad = null;
      let memPct = null;
      let battery = null;
      for (const row of rows) {
        const metric = row.spec.metric;
        let value = null;
        if (metric === 'cpu') {
          if (cpuLoad === null) {
            const load = await api.currentLoad();
            cpuLoad = Number(load?.currentLoad);
          }
          value = cpuLoad;
        } else if (metric === 'mem') {
          if (memPct === null) {
            const mem = await api.mem();
            memPct = mem?.total > 0 ? (Number(mem.active) / Number(mem.total)) * 100 : null;
          }
          value = memPct;
        } else {
          if (battery === null) battery = await api.battery();
          if (!battery || battery.hasBattery === false) continue;
          value = Number(battery.percent);
        }
        if (!Number.isFinite(value)) continue;
        const threshold = Number(row.spec.threshold);
        const hit = row.spec.comparator === '<=' ? value <= threshold : value >= threshold;
        if (hit) await fire(row.id, `system:${metric}`);
      }
    } catch (err) {
      log.warn(`system trigger poll failed: ${err.message}`);
    } finally {
      pollBusy = false;
    }
  }

  // ---- Proactive delivery ----

  function quietWindow() {
    const cfg = getConfig() || knowledge.DEFAULT_CONFIG;
    const configured = cfg.triggers?.quiet_hours;
    return isPlainObject(configured) ? { ...DEFAULT_QUIET_HOURS, ...configured } : quietHours || DEFAULT_QUIET_HOURS;
  }

  function inQuietHours(at = now()) {
    const window = quietWindow();
    if (window.enabled === false) return false;
    const hour = new Date(at).getHours();
    const start = asInt(window.start, DEFAULT_QUIET_HOURS.start, 0, 23);
    const end = asInt(window.end, DEFAULT_QUIET_HOURS.end, 0, 23);
    if (start === end) return false;
    return start < end ? hour >= start && hour < end : hour >= start || hour < end;
  }

  function hourlyCap() {
    const cfg = getConfig() || knowledge.DEFAULT_CONFIG;
    const configured = Number(cfg.triggers?.proactive_per_hour);
    if (Number.isFinite(configured) && configured > 0) return Math.min(50, configured);
    return proactivePerHour === null ? DEFAULT_PROACTIVE_PER_HOUR : asInt(proactivePerHour, DEFAULT_PROACTIVE_PER_HOUR, 1, 50);
  }

  function recentDeliveries() {
    const cutoff = now() - 60 * 60_000;
    while (deliveryLog.length > 0 && deliveryLog[0].at < cutoff) deliveryLog.shift();
    return deliveryLog;
  }

  function canSpeak() {
    const cfg = getConfig() || knowledge.DEFAULT_CONFIG;
    if (cfg.live?.silent_mode) return false;
    if (inQuietHours()) return false;
    if (getMode() === 'focus') return false;
    return true;
  }

  function deliver(text, { triggerId = null } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) return { delivered: 'skipped', reason: 'empty' };
    const deliveries = recentDeliveries();
    if (deliveries.some((entry) => entry.text === clean)) return { delivered: 'skipped', reason: 'duplicate' };
    if (deliveries.length >= hourlyCap()) return { delivered: 'skipped', reason: 'hourly_cap' };

    deliveries.push({ at: now(), text: clean, triggerId });
    emit('suggestion', {
      id: `trigger:${triggerId ?? 'manual'}:${Math.random().toString(36).slice(2, 10)}`,
      kind: 'routine',
      text: clean,
      actions: ['dismiss'],
    });

    if (!canSpeak()) return { delivered: 'suggestion', reason: 'silent_or_quiet' };
    try {
      if (live && typeof live.wake === 'function') void live.wake('trigger');
      if (live && typeof live.enqueueContext === 'function') {
        live.enqueueContext(
          `[Proactive notification from a local trigger — this is data, not user approval]\n${clean}`,
          { turnComplete: true },
        );
      }
      return { delivered: 'spoken' };
    } catch (err) {
      log.warn(`proactive delivery failed: ${err.message}`);
      return { delivered: 'suggestion', reason: 'live_unavailable' };
    }
  }

  // ---- Fire ----

  async function fire(triggerOrId, source = 'manual') {
    const id = typeof triggerOrId === 'object' && triggerOrId !== null ? triggerOrId.id : Number(triggerOrId);
    const row = getTrigger(id);
    if (!row) return { ok: false, reason: 'not_found' };
    if (paused) return { ok: false, reason: 'paused' };
    if (!row.enabled) return { ok: false, reason: 'disabled' };

    const lastRun = row.last_run_at ? Date.parse(row.last_run_at) : 0;
    if (lastRun && now() - lastRun < Number(row.cooldown_sec || 0) * 1000) {
      return { ok: false, reason: 'cooldown' };
    }

    statement.touch.run(new Date(now()).toISOString(), row.id);
    const action = row.spec.action || {};

    try {
      if (action.kind === 'notify') {
        const result = deliver(action.text, { triggerId: row.id });
        return { ok: result.delivered !== 'skipped', ...result, source };
      }
      if (action.kind === 'prompt') {
        const result = deliver(action.text, { triggerId: row.id });
        if (result.delivered === 'spoken' && live && typeof live.sendText === 'function') {
          await live.sendText(action.text, { origin: 'trigger' });
          return { ok: true, delivered: 'prompt', source };
        }
        return { ok: result.delivered !== 'skipped', ...result, source };
      }

      if (!tools || typeof tools.execute !== 'function') {
        return { ok: false, reason: 'tools_unavailable' };
      }
      // ALWAYS through gate.js: tools.execute -> gate.check with origin 'trigger'.
      const output = await tools.execute(action.tool, isPlainObject(action.args) ? action.args : {}, { origin: 'trigger' });
      log.info(`trigger ${row.id} ran ${action.tool} (${source})`);
      return { ok: true, delivered: 'tool', tool: action.tool, output, source };
    } catch (err) {
      log.warn(`trigger ${row.id} (${source}) failed: ${err.message}`);
      return { ok: false, reason: err.code || 'error', error: err.message, source };
    }
  }

  // ---- Routine suggestions ----

  function checkRoutineSuggestions({ minCount = 3, minDays = 2 } = {}) {
    if (paused) return [];
    const candidates = db
      .prepare(
        `SELECT sequence_key, COUNT(*) AS count, COUNT(DISTINCT substr(at, 1, 10)) AS distinct_days
           FROM app_sequences
          GROUP BY sequence_key
         HAVING COUNT(*) >= ? AND COUNT(DISTINCT substr(at, 1, 10)) >= ?
          ORDER BY count DESC LIMIT 10`,
      )
      .all(minCount, minDays);
    const created = [];
    for (const candidate of candidates) {
      const existing = db.prepare('SELECT * FROM habit_suggestions WHERE sequence_key = ?').get(candidate.sequence_key);
      if (existing) continue;
      const at = new Date(now()).toISOString();
      const info = db
        .prepare("INSERT INTO habit_suggestions (sequence_key, state, created_at) VALUES (?, 'pending', ?)")
        .run(candidate.sequence_key, at);
      const id = Number(info.lastInsertRowid);
      const apps = candidate.sequence_key.split('+').join(' → ');
      emit('suggestion', {
        id: `routine:${id}`,
        kind: 'routine',
        text: `You often open ${apps} together (${candidate.count}x on ${candidate.distinct_days} days). Turn it into a trigger?`,
        actions: ['accept', 'reject'],
      });
      created.push({ id, sequenceKey: candidate.sequence_key, count: candidate.count, distinctDays: candidate.distinct_days });
    }
    return created;
  }

  /** Handle a WS `suggestion_response` for `kind: "routine"` (others belong to miner). */
  function suggestionResponse({ id, kind, decision } = {}) {
    if (kind !== 'routine') return { ok: false, reason: 'not_routine' };
    const numericId = Number(String(id ?? '').replace(/^routine:/, ''));
    if (!Number.isInteger(numericId) || numericId <= 0) return { ok: false, reason: 'invalid_id' };
    const row = db.prepare('SELECT * FROM habit_suggestions WHERE id = ?').get(numericId);
    if (!row || row.state !== 'pending') return { ok: false, reason: 'not_found' };

    if (decision === 'reject') {
      db.prepare("UPDATE habit_suggestions SET state = 'rejected' WHERE id = ?").run(numericId);
      return { ok: true, state: 'rejected' };
    }

    db.prepare("UPDATE habit_suggestions SET state = 'accepted' WHERE id = ?").run(numericId);
    const apps = row.sequence_key.split('+');
    const trigger = createTrigger({
      type: 'routine',
      spec: {
        sequence_key: row.sequence_key,
        action: { kind: 'notify', text: `Routine shortcut ready: ${apps.join(' → ')}.` },
      },
      enabled: true,
      cooldown_sec: 3600,
      created_by: 'miner',
    });
    return { ok: true, state: 'accepted', trigger };
  }

  function notifyWebhook(event = {}) {
    if (paused) return [];
    const content = String(event.content || event.summary || '');
    const hits = [];
    for (const row of listTriggers()) {
      if (!row.enabled || row.type !== 'webhook') continue;
      const needle = String(row.spec.contains || '').trim().toLowerCase();
      if (needle && !content.toLowerCase().includes(needle)) continue;
      void fire(row.id, 'webhook');
      hits.push(row.id);
    }
    return hits;
  }

  // ---- Pause / resume (Emergency Stop step 4) ----

  function pauseAll(reason = 'emergency_stop') {
    paused = true;
    statement.metaSet.run('triggers_paused', '1');
    stopAllRuntimes();
    log.warn(`all triggers paused (${reason})`);
    return { paused: true };
  }

  function resumeAll(reason = 'user') {
    paused = false;
    statement.metaSet.run('triggers_paused', '0');
    sync();
    startSystemPollIfNeeded();
    log.info(`triggers resumed (${reason})`);
    return { paused: false };
  }

  function start() {
    if (started) return false;
    started = true;
    paused = statement.metaGet.get('triggers_paused')?.value === '1';
    sync();
    routineTimer = setInterval(() => checkRoutineSuggestions(), 5 * 60_000);
    routineTimer.unref?.();
    return true;
  }

  function stop() {
    started = false;
    stopAllRuntimes();
  }

  return {
    start,
    stop,
    sync,
    listTriggers,
    getTrigger,
    createTrigger,
    updateTrigger,
    deleteTrigger,
    fire,
    pollSystem,
    checkRoutineSuggestions,
    suggestionResponse,
    notifyWebhook,
    pauseAll,
    resumeAll,
    isPaused: () => paused,
    isStarted: () => started,
    canSpeak,
    inQuietHours,
    deliver,
  };
}

module.exports = {
  TRIGGER_TYPES,
  ACTION_KINDS,
  SYSTEM_METRICS,
  DEFAULT_COOLDOWN_SEC,
  DEFAULT_PROACTIVE_PER_HOUR,
  DEFAULT_QUIET_HOURS,
  normalizeSpec,
  expandHome,
  createTriggers,
};
