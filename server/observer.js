'use strict';

/**
 * Habit Observer (`server/observer.js` — Session 3 §2).
 *
 * Consumes `window` samples from the native Python sentinel (never PowerShell
 * polling), coalesces consecutive samples of the same app into one activity block,
 * and records coarse categories plus optional redacted titles.
 *
 * Privacy invariants:
 * - `privacy.observer_enabled` is checked on every sample (takes effect immediately).
 * - Windows matching `screen_share.privacy` (processes or title patterns) are skipped
 *   entirely: neither the app name nor any row is stored.
 * - `privacy.store_window_titles` defaults to false; when enabled, titles are redacted
 *   (secrets, emails, long digit runs, URL query strings) and truncated.
 * - `idle_sec > 300` means away: no activity is logged for that interval.
 */

const knowledge = require('./knowledge');
const { redactSensitive } = require('./security');
const { getLogger } = require('./logger');

const CATEGORIES = ['coding', 'browser', 'terminal', 'media', 'gaming', 'documents', 'communication', 'other'];
const AWAY_IDLE_SEC = 300;
const SEQUENCE_WINDOW_MS = 5 * 60_000;
const DEFAULT_HEARTBEAT_MS = 2_000;
const MAX_APP_NAME = 120;

const PROCESS_CATEGORY_MAP = {
  coding: [
    'code.exe',
    'code - insiders.exe',
    'cursor.exe',
    'devenv.exe',
    'idea64.exe',
    'pycharm64.exe',
    'webstorm64.exe',
    'sublime_text.exe',
    'notepad++.exe',
    'vim.exe',
    'nvim.exe',
    'zed.exe',
    'fleet.exe',
    'rider64.exe',
    'goland64.exe',
    'clion64.exe',
  ],
  browser: ['chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe', 'arc.exe', 'iexplore.exe', 'chromium.exe'],
  terminal: [
    'windowsterminal.exe',
    'wt.exe',
    'powershell.exe',
    'pwsh.exe',
    'cmd.exe',
    'conhost.exe',
    'alacritty.exe',
    'wezterm-gui.exe',
    'mintty.exe',
    'putty.exe',
    'openconsole.exe',
  ],
  media: ['spotify.exe', 'vlc.exe', 'mpv.exe', 'wmplayer.exe', 'musicbee.exe', 'foobar2000.exe', 'potplayermini64.exe', 'aimp.exe'],
  gaming: [
    'steam.exe',
    'steamwebhelper.exe',
    'epicgameslauncher.exe',
    'gameoverlayui.exe',
    'riotclientux.exe',
    'battle.net.exe',
    'eadesktop.exe',
    'goggalaxy.exe',
  ],
  documents: [
    'winword.exe',
    'excel.exe',
    'powerpnt.exe',
    'onenote.exe',
    'acrobat.exe',
    'acrord32.exe',
    'notepad.exe',
    'obsidian.exe',
    'notion.exe',
    'evernote.exe',
    'sumatrapdf.exe',
    'soffice.bin',
    'wordpad.exe',
  ],
  communication: [
    'discord.exe',
    'slack.exe',
    'teams.exe',
    'ms-teams.exe',
    'zoom.exe',
    'telegram.exe',
    'whatsapp.exe',
    'skype.exe',
    'outlook.exe',
    'thunderbird.exe',
    'signal.exe',
  ],
};

const PROCESS_TO_CATEGORY = new Map();
for (const [category, processes] of Object.entries(PROCESS_CATEGORY_MAP)) {
  for (const processName of processes) PROCESS_TO_CATEGORY.set(processName, category);
}

function normalizeProcessName(value) {
  const base = String(value ?? '')
    .trim()
    .toLowerCase()
    .split(/[\\/]/)
    .pop();
  return base || '';
}

/** Coarse category from a process name, with user overrides (`config.apps`). */
function classifyCategory(processName, appName = '', appsConfig = {}) {
  const process = normalizeProcessName(processName || appName);
  const app = String(appName ?? '').trim().toLowerCase();
  const overrides = appsConfig && typeof appsConfig === 'object' ? appsConfig : {};
  for (const [key, value] of Object.entries(overrides)) {
    if (!CATEGORIES.includes(value)) continue;
    const needle = normalizeProcessName(key);
    if (needle && (process === needle || app === String(key).toLowerCase())) return value;
  }
  if (PROCESS_TO_CATEGORY.has(process)) return PROCESS_TO_CATEGORY.get(process);
  if (PROCESS_TO_CATEGORY.has(app)) return PROCESS_TO_CATEGORY.get(app);
  return 'other';
}

/**
 * Redact a window title before optional storage: secrets, emails, long digit runs,
 * URL query strings / fragments, control chars. Bounded to 200 chars.
 */
function sanitizeTitle(title) {
  let text = redactSensitive(String(title ?? ''));
  text = text.replace(/((?:https?:\/\/|www\.)[^\s?#]+)[?#][^\s]*/gi, '$1');
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED:EMAIL]');
  text = text.replace(/\b\d{6,}\b/g, '[REDACTED:NUMBER]');
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  return text.slice(0, 200);
}

function privacyLists(getConfig) {
  const cfg = getConfig() || knowledge.DEFAULT_CONFIG;
  const privacy = cfg.screen_share?.privacy || {};
  const processes = (Array.isArray(privacy.process_blacklist) ? privacy.process_blacklist : [])
    .map((item) => normalizeProcessName(item))
    .filter(Boolean);
  const patterns = (Array.isArray(privacy.title_patterns) ? privacy.title_patterns : [])
    .map((item) => String(item).trim().toLowerCase())
    .filter(Boolean);
  return { processes, patterns };
}

/** True when the sample matches a process blacklist entry or a private-window title pattern. */
function isBlacklisted(sample, getConfig) {
  const { processes, patterns } = privacyLists(getConfig);
  const process = normalizeProcessName(sample?.process || sample?.app);
  const app = normalizeProcessName(sample?.app);
  const isMatch = (entry) => entry === process || entry === app || (app && entry === `${app}.exe`);
  if (processes.some(isMatch)) return true;
  const title = String(sample?.title ?? '').toLowerCase();
  if (title && patterns.some((pattern) => title.includes(pattern))) return true;
  return false;
}

function createObserver({
  db,
  getConfig = () => knowledge.getConfigStore().getConfig(),
  logger = null,
  now = () => Date.now(),
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  onSequence = null,
} = {}) {
  const log = logger || getLogger().child('observer');
  let current = null;
  let lastRecordedSequence = null;
  let lastSequenceAt = 0;
  /** @type {Array<{app: string, at: number}>} */
  let recentApps = [];

  const insertActivity = db
    ? db.prepare(
        `INSERT INTO activity_log (at, hour_of_day, day_of_week, app_name, window_title, category, duration_sec)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
    : null;
  const insertSequence = db
    ? db.prepare('INSERT INTO app_sequences (at, sequence_key, apps_json) VALUES (?, ?, ?)')
    : null;

  function flush(reason = 'change') {
    if (!current) return null;
    const block = current;
    current = null;
    const durationSec = Math.max(1, Math.round((block.lastAt - block.startedAt + heartbeatMs) / 1000));
    if (durationSec < 1) return null;
    const endedAt = new Date(block.lastAt + heartbeatMs);
    try {
      insertActivity?.run(
        endedAt.toISOString(),
        endedAt.getHours(),
        endedAt.getDay(),
        block.app,
        block.title,
        block.category,
        durationSec,
      );
      log.debug(`activity ${block.app} (${block.category}) ${durationSec}s [${reason}]`);
    } catch (err) {
      log.warn(`failed to record activity block: ${err.message}`);
    }
    return { app: block.app, category: block.category, durationSec };
  }

  function recordSequences(app, atMs) {
    if (!insertSequence || !app) return;
    recentApps.push({ app, at: atMs });
    const cutoff = atMs - SEQUENCE_WINDOW_MS;
    recentApps = recentApps.filter((entry) => entry.at >= cutoff);
    const apps = [...new Set(recentApps.map((entry) => entry.app))].sort();
    if (apps.length < 2) return;
    const key = apps.join('+');
    if (lastRecordedSequence === key && atMs - lastSequenceAt < SEQUENCE_WINDOW_MS) return;
    lastRecordedSequence = key;
    lastSequenceAt = atMs;
    try {
      insertSequence.run(new Date(atMs).toISOString(), key, JSON.stringify(apps));
      if (typeof onSequence === 'function') {
        try {
          onSequence({ sequenceKey: key, apps, at: new Date(atMs).toISOString() });
        } catch (err) {
          log.warn(`sequence listener failed: ${err.message}`);
        }
      }
    } catch (err) {
      log.warn(`failed to record app sequence: ${err.message}`);
    }
  }

  /**
   * Observe one native `window` sample.
   * @returns {{logged: boolean, category: string|null, reason?: string, coalesced?: boolean}}
   */
  function observe(sample = {}, { at = null } = {}) {
    const cfg = getConfig() || knowledge.DEFAULT_CONFIG;
    const observedAt = Number.isFinite(at) ? at : now();

    if (cfg.privacy?.observer_enabled === false) {
      if (current) flush('observer_disabled');
      recentApps = [];
      return { logged: false, category: null, reason: 'observer_disabled' };
    }

    const idleSec = Number(sample.idle_sec) || 0;
    if (idleSec > AWAY_IDLE_SEC) {
      const flushed = flush('away');
      recentApps = [];
      return { logged: false, category: null, reason: 'away', flushed };
    }

    if (isBlacklisted(sample, getConfig)) {
      if (current) flush('privacy_blacklist');
      return { logged: false, category: null, reason: 'privacy_blacklist' };
    }

    const app = String(sample.app || sample.process || 'unknown')
      .replace(/[\u0000-\u001f]/g, ' ')
      .trim()
      .slice(0, MAX_APP_NAME) || 'unknown';
    const processName = normalizeProcessName(sample.process || sample.app);
    const category = classifyCategory(processName, app, cfg.apps);
    const storeTitles = cfg.privacy?.store_window_titles === true;
    const title = storeTitles && sample.title ? sanitizeTitle(sample.title) : null;

    if (current && current.app === app) {
      current.lastAt = observedAt;
      if (title) current.title = title;
      return { logged: false, category, coalesced: true };
    }

    flush('app_change');
    current = {
      app,
      process: processName,
      category,
      title,
      startedAt: observedAt,
      lastAt: observedAt,
    };
    recordSequences(app, observedAt);
    return { logged: true, category };
  }

  /** Nightly retention purge for activity rows and app sequences. */
  function pruneActivity(days = 60) {
    if (!db) return 0;
    const safeDays = Math.max(1, Number(days) || 60);
    const cutoff = new Date(now() - safeDays * 86_400_000).toISOString();
    const result = db.transaction(() => {
      const activity = db.prepare('DELETE FROM activity_log WHERE at < ?').run(cutoff).changes;
      const sequences = db.prepare('DELETE FROM app_sequences WHERE at < ?').run(cutoff).changes;
      return activity + sequences;
    })();
    if (result > 0) log.info(`activity retention purge: ${result} rows older than ${safeDays} days`);
    return result;
  }

  /** Delete all observation data (`/api/data/wipe` scope activity). */
  function wipeActivity() {
    if (!db) return { activity: 0, sequences: 0, suggestions: 0 };
    current = null;
    recentApps = [];
    lastRecordedSequence = null;
    return db.transaction(() => {
      const activity = db.prepare('DELETE FROM activity_log').run().changes;
      const sequences = db.prepare('DELETE FROM app_sequences').run().changes;
      const suggestions = db.prepare('DELETE FROM habit_suggestions').run().changes;
      return { activity, sequences, suggestions };
    })();
  }

  /** Recent activity for UI/debug (never returns titles unless stored). */
  function recentActivity(limit = 50) {
    if (!db) return [];
    return db
      .prepare('SELECT id, at, app_name, window_title, category, duration_sec FROM activity_log ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Number(limit) || 50));
  }

  function getCurrentBlock() {
    return current ? { ...current } : null;
  }

  return {
    observe,
    flush,
    pruneActivity,
    wipeActivity,
    recentActivity,
    getCurrentBlock,
    close: () => flush('shutdown'),
  };
}

module.exports = {
  CATEGORIES,
  AWAY_IDLE_SEC,
  SEQUENCE_WINDOW_MS,
  PROCESS_CATEGORY_MAP,
  normalizeProcessName,
  classifyCategory,
  sanitizeTitle,
  isBlacklisted,
  createObserver,
};
