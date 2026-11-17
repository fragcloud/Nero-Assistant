'use strict';

/**
 * Local Skills Manager (`server/skills.js` — Session 2b §5.1, INTERFACES.md §1, §4).
 *
 * Scans `~/.nero/skills/<dir>/skill.json`:
 * - Strict manifest validation.
 * - Disabled by default; enabling is UI-only and warns that local skills run with full
 *   user permissions (forked child process = crash/kill isolation, NOT an OS sandbox).
 * - Pins a deterministic SHA-256 digest of the entire skill directory on enable; if any
 *   file inside the directory changes, is added, or is deleted, the skill is immediately
 *   auto-disabled before it can list as enabled or execute.
 * - Effective Risk Tier = `max(declared, 2)`, or `3` if capabilities request `shell` or `fs-write`.
 * - Output is always `untrustedOutput: true` (wrapped + taints turn).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');

const paths = require('./paths');
const knowledge = require('./knowledge');
const { killProcessTree } = require('./gate');
const { redactSensitive } = require('./security');
const { getLogger } = require('./logger');

const SKILL_NAME_RE = /^[a-z][a-z0-9_-]{1,63}$/;
const ALLOWED_CAPABILITIES = new Set(['network', 'clipboard', 'fs-read', 'fs-write', 'shell']);
const R3_CAPABILITIES = new Set(['shell', 'fs-write']);
const SKILL_PINS_META_KEY = 'skill_pins_json';
const DEFAULT_SKILL_TIMEOUT_MS = 30_000;
const RUNNER_PATH = path.join(__dirname, 'skill-runner.js');

const RESERVED_BUILTIN_TOOLS = new Set([
  'consult_brain',
  'recall_memory',
  'remember',
  'update_memory',
  'forget',
  'get_time',
  'system_exec',
  'file_ops',
  'window_manager',
  'clipboard_ops',
  'desktop_act',
  'click_at',
  'browser',
  'web_search',
  'media_control',
  'system_telemetry',
  'toggle_screen_share',
  'emergency_stop',
]);

function safeRealpath(p) {
  return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
}

function isInsideDir(candidate, rootDir) {
  const c = path.resolve(candidate).toLowerCase();
  const r = path.resolve(rootDir).replace(/[\\/]+$/, '').toLowerCase();
  return c === r || c.startsWith(`${r}${path.sep}`);
}

/**
 * Compute a deterministic SHA-256 hash over every file path and file content in `skillDir`.
 * Rejects symlinks/junctions escaping `skillDir`.
 */
function computeSkillDirHash(skillDir) {
  const realRoot = safeRealpath(skillDir);
  const hash = crypto.createHash('sha256');
  const relFiles = [];

  function walk(currDir) {
    const entries = fs.readdirSync(currDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(currDir, entry.name);
      const realFull = safeRealpath(full);
      if (!isInsideDir(realFull, realRoot)) {
        throw new Error(`symlink_escape_in_skill:${entry.name}`);
      }
      if (entry.isDirectory()) {
        walk(realFull);
      } else if (entry.isFile()) {
        const rel = path.relative(realRoot, realFull).replace(/\\/g, '/');
        relFiles.push({ rel, full: realFull });
      }
    }
  }

  walk(realRoot);
  relFiles.sort((a, b) => a.rel.localeCompare(b.rel));
  for (const file of relFiles) {
    hash.update(`file:${file.rel}\0`, 'utf8');
    const bytes = fs.readFileSync(file.full);
    hash.update(`${bytes.length}\0`, 'utf8');
    hash.update(bytes);
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

/**
 * Strictly validate `skill.json` manifest and verify `entry` exists inside `skillDir`.
 */
function validateSkillManifest(manifest, skillDir, expectedDirName = null) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { valid: false, errors: ['skill.json must be a JSON object'] };
  }

  const name = String(manifest.name ?? '').trim();
  if (!SKILL_NAME_RE.test(name)) {
    errors.push('name must match ^[a-z][a-z0-9_-]{1,63}$');
  }
  if (expectedDirName && name && name !== expectedDirName) {
    errors.push(`name "${name}" must match folder name "${expectedDirName}"`);
  }
  if (RESERVED_BUILTIN_TOOLS.has(name) || name.startsWith('mcp:')) {
    errors.push(`name "${name}" collides with a reserved tool namespace`);
  }

  const description = String(manifest.description ?? '').trim();
  if (!description || description.length > 500) {
    errors.push('description must be a non-empty string (<= 500 chars)');
  }

  const entryRel = String(manifest.entry ?? 'index.js').trim();
  if (!entryRel || path.isAbsolute(entryRel) || !/\.(?:js|cjs|mjs)$/i.test(entryRel)) {
    errors.push('entry must be a relative .js/.cjs/.mjs path');
  }

  const params = manifest.parameters ?? { type: 'object', properties: {} };
  if (!params || typeof params !== 'object' || Array.isArray(params) || params.type !== 'object') {
    errors.push('parameters must be a JSON Schema object with type: "object"');
  }

  const caps = manifest.capabilities ?? [];
  if (!Array.isArray(caps)) {
    errors.push('capabilities must be an array');
  } else {
    for (const cap of caps) {
      if (typeof cap !== 'string' || !ALLOWED_CAPABILITIES.has(cap)) {
        errors.push(`unknown capability: ${String(cap)}`);
      }
    }
  }

  const declaredTier = manifest.tier === undefined ? 2 : manifest.tier;
  if (!Number.isInteger(declaredTier) || declaredTier < 1 || declaredTier > 3) {
    errors.push('tier must be integer 1, 2, or 3');
  }

  let resolvedEntry = null;
  if (errors.length === 0 && skillDir) {
    try {
      const realRoot = safeRealpath(skillDir);
      const candidate = path.resolve(realRoot, entryRel);
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
        errors.push(`entry file not found: ${entryRel}`);
      } else {
        const realEntry = safeRealpath(candidate);
        if (!isInsideDir(realEntry, realRoot)) {
          errors.push('entry file escapes skill directory');
        } else {
          resolvedEntry = realEntry;
        }
      }
    } catch (err) {
      errors.push(`entry validation error: ${err.message}`);
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const effectiveTier = caps.some((c) => R3_CAPABILITIES.has(c)) ? 3 : Math.max(2, declaredTier);

  return {
    valid: true,
    errors: [],
    normalized: {
      name,
      version: String(manifest.version || '1.0.0').slice(0, 32),
      description,
      entry: entryRel,
      entryPath: resolvedEntry,
      parameters: params,
      capabilities: [...new Set(caps)],
      declaredTier,
      effectiveTier,
    },
  };
}

function buildSanitizedSkillEnv(baseEnv = process.env) {
  const safeKeys = [
    'PATH',
    'PATHEXT',
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMFILES',
    'NODE_ENV',
    'TZ',
  ];
  const env = {};
  for (const key of safeKeys) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  return env;
}

function createSkillsManager({
  skillsDir = paths.SKILLS_DIR,
  db = null,
  configStore = null,
  tools,
  gate = null,
  emit = () => {},
  logger = null,
  timeoutMs = DEFAULT_SKILL_TIMEOUT_MS,
} = {}) {
  const log = logger || getLogger().child('skills');
  const store = configStore || knowledge.getConfigStore();
  const registeredSkillNames = new Set();
  /** name -> string (e.g. 'hash_mismatch') */
  const tamperReasons = new Map();
  let memoryPins = {};

  function loadPins() {
    if (!db || typeof db.prepare !== 'function') return { ...memoryPins };
    try {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(SKILL_PINS_META_KEY);
      return row?.value ? JSON.parse(row.value) : {};
    } catch {
      return {};
    }
  }

  function savePins(pins) {
    memoryPins = { ...pins };
    if (!db || typeof db.prepare !== 'function') return;
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      SKILL_PINS_META_KEY,
      JSON.stringify(pins),
    );
  }

  function getEnabledSet() {
    const cfg = store.loadConfig();
    const arr = Array.isArray(cfg?.skills?.enabled) ? cfg.skills.enabled : [];
    return new Set(arr.map((s) => String(s)));
  }

  function persistEnabledSet(enabledSet) {
    store.saveConfig({ skills: { enabled: [...enabledSet].sort() } });
  }

  function runSkillInChild({ name, skillDir, entryPath, args, ctx }) {
    return new Promise((resolve, reject) => {
      const child = fork(RUNNER_PATH, [], {
        cwd: skillDir,
        env: buildSanitizedSkillEnv(process.env),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
      gate?.track?.(child, `skill:${name}`);

      let stderr = '';
      let settled = false;

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ctx?.signal) ctx.signal.removeEventListener?.('abort', onAbort);
        if (err) reject(err);
        else resolve(val);
      };

      const onAbort = () => {
        if (child.pid) void killProcessTree(child.pid, 'SIGKILL');
        const err = new Error('skill_aborted');
        err.name = 'AbortError';
        err.code = 'ABORTED';
        finish(err);
      };

      const timer = setTimeout(() => {
        if (child.pid) void killProcessTree(child.pid, 'SIGKILL');
        const err = new Error(`skill_timeout_${timeoutMs}ms`);
        err.code = 'TIMEOUT';
        finish(err);
      }, timeoutMs);
      timer.unref?.();

      if (ctx?.signal) {
        if (ctx.signal.aborted) {
          onAbort();
          return;
        }
        ctx.signal.addEventListener?.('abort', onAbort, { once: true });
      }

      child.stderr?.on('data', (chunk) => {
        if (stderr.length < 8192) stderr += chunk.toString('utf8');
      });

      child.on('message', (msg) => {
        if (!msg || msg.type !== 'result') return;
        if (msg.ok) {
          finish(null, msg.result);
        } else {
          const err = new Error(redactSensitive(String(msg.error || 'skill_failed')));
          err.code = 'SKILL_ERROR';
          finish(err);
        }
      });

      child.once('error', (err) => finish(err));
      child.once('exit', (code) => {
        if (!settled) {
          const err = new Error(`skill_process_exited_${code}: ${redactSensitive(stderr.trim().slice(0, 200))}`);
          err.code = 'SKILL_CRASHED';
          finish(err);
        }
      });

      child.send({
        type: 'invoke',
        entryPath,
        args,
        callId: ctx?.callId || null,
      });
    });
  }

  function registerSkillTool(spec, skillDir, pinnedHash) {
    tools?.registerTool({
      name: spec.name,
      description: `[Skill] ${spec.description}`,
      parameters: spec.parameters,
      readOnly: false,
      untrustedOutput: true,
      isSkill: true,
      source: 'skill',
      tier: () => spec.effectiveTier,
      handler: async (args, ctx) => {
        // Re-verify directory SHA-256 right before execution so live edits immediately disable.
        let currentHash;
        try {
          currentHash = computeSkillDirHash(skillDir);
        } catch (err) {
          currentHash = `error:${err.message}`;
        }
        if (currentHash !== pinnedHash) {
          log.warn(`skill "${spec.name}" modified on disk; auto-disabling before execution`);
          disableDueToTamper(spec.name, 'hash_mismatch');
          const err = new Error(`skill_disabled_hash_mismatch:${spec.name}`);
          err.code = 'GATE_DENIED';
          throw err;
        }
        const out = await runSkillInChild({
          name: spec.name,
          skillDir,
          entryPath: spec.entryPath,
          args,
          ctx,
        });
        return typeof out === 'string' ? redactSensitive(out) : out;
      },
    });
    registeredSkillNames.add(spec.name);
  }

  function disableDueToTamper(name, reason = 'hash_mismatch') {
    const enabled = getEnabledSet();
    const pins = loadPins();
    const wasEnabled = enabled.delete(name);
    delete pins[name];
    savePins(pins);
    if (wasEnabled) persistEnabledSet(enabled);
    if (registeredSkillNames.has(name)) {
      tools?.unregisterTool(name);
      registeredSkillNames.delete(name);
    }
    tamperReasons.set(name, reason);
    emit('skills_changed', { keys: [name] });
  }

  /**
   * Scan `~/.nero/skills`, verify SHA-256 pins for enabled skills, and synchronize `tools`.
   */
  function scanSkills() {
    fs.mkdirSync(skillsDir, { recursive: true });
    const enabledSet = getEnabledSet();
    const pins = loadPins();
    let enabledMutated = false;
    let pinsMutated = false;
    const changedKeys = new Set();

    const entries = fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const discovered = [];
    const seenValidNames = new Set();

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dirName = entry.name;
      const dirPath = path.join(skillsDir, dirName);
      const manifestPath = path.join(dirPath, 'skill.json');
      if (!fs.existsSync(manifestPath)) continue;

      let rawManifest;
      try {
        rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch (err) {
        discovered.push({
          name: dirName,
          valid: false,
          enabled: false,
          errors: [`invalid JSON in skill.json: ${err.message}`],
        });
        continue;
      }

      const validation = validateSkillManifest(rawManifest, dirPath, dirName);
      if (!validation.valid) {
        if (enabledSet.delete(dirName)) {
          enabledMutated = true;
          changedKeys.add(dirName);
        }
        if (registeredSkillNames.has(dirName)) {
          tools?.unregisterTool(dirName);
          registeredSkillNames.delete(dirName);
          changedKeys.add(dirName);
        }
        discovered.push({
          name: dirName,
          valid: false,
          enabled: false,
          errors: validation.errors,
        });
        continue;
      }

      const spec = validation.normalized;
      let sha256;
      try {
        sha256 = computeSkillDirHash(dirPath);
      } catch (err) {
        discovered.push({
          name: spec.name,
          valid: false,
          enabled: false,
          errors: [err.message],
        });
        continue;
      }

      seenValidNames.add(spec.name);
      let isEnabled = enabledSet.has(spec.name);

      if (isEnabled) {
        const pinned = pins[spec.name];
        if (!pinned || pinned !== sha256) {
          log.warn(`skill "${spec.name}" hash changed (expected ${pinned || 'none'}, got ${sha256}); auto-disabling`);
          isEnabled = false;
          enabledSet.delete(spec.name);
          delete pins[spec.name];
          enabledMutated = true;
          pinsMutated = true;
          tamperReasons.set(spec.name, 'hash_mismatch');
          changedKeys.add(spec.name);
          if (registeredSkillNames.has(spec.name)) {
            tools?.unregisterTool(spec.name);
            registeredSkillNames.delete(spec.name);
          }
        } else {
          registerSkillTool(spec, dirPath, sha256);
        }
      } else if (registeredSkillNames.has(spec.name)) {
        tools?.unregisterTool(spec.name);
        registeredSkillNames.delete(spec.name);
        changedKeys.add(spec.name);
      }

      discovered.push({
        name: spec.name,
        version: spec.version,
        description: spec.description,
        capabilities: spec.capabilities,
        declaredTier: spec.declaredTier,
        effectiveTier: spec.effectiveTier,
        sha256,
        pinnedSha256: pins[spec.name] || null,
        valid: true,
        enabled: isEnabled,
        disabledReason: !isEnabled ? tamperReasons.get(spec.name) || null : null,
      });
    }

    // Clean up tools whose folders were deleted.
    for (const prevName of [...registeredSkillNames]) {
      if (!seenValidNames.has(prevName)) {
        tools?.unregisterTool(prevName);
        registeredSkillNames.delete(prevName);
        if (enabledSet.delete(prevName)) enabledMutated = true;
        changedKeys.add(prevName);
      }
    }

    if (pinsMutated) savePins(pins);
    if (enabledMutated) persistEnabledSet(enabledSet);
    if (changedKeys.size > 0) emit('skills_changed', { keys: [...changedKeys] });

    return discovered;
  }

  /**
   * UI-only toggle (`POST /api/skills/:name/toggle`).
   */
  function toggleSkill(name, enabled) {
    const cleanName = String(name || '').trim();
    const list = scanSkills();
    const found = list.find((s) => s.name === cleanName);
    if (!found) {
      const err = new Error(`skill_not_found:${cleanName}`);
      err.code = 'NOT_FOUND';
      throw err;
    }
    if (!found.valid) {
      const err = new Error(`invalid_skill:${(found.errors || []).join('; ')}`);
      err.code = 'INVALID_SKILL';
      throw err;
    }

    const enabledSet = getEnabledSet();
    const pins = loadPins();
    const dirPath = path.join(skillsDir, cleanName);

    if (enabled) {
      const freshHash = computeSkillDirHash(dirPath);
      pins[cleanName] = freshHash;
      savePins(pins);
      enabledSet.add(cleanName);
      tamperReasons.delete(cleanName);
      persistEnabledSet(enabledSet);
    } else {
      enabledSet.delete(cleanName);
      delete pins[cleanName];
      savePins(pins);
      tamperReasons.delete(cleanName);
      persistEnabledSet(enabledSet);
    }

    const refreshed = scanSkills();
    emit('skills_changed', { keys: [cleanName] });
    return refreshed.find((s) => s.name === cleanName) || null;
  }

  return {
    scanSkills,
    listSkills: () => scanSkills(),
    toggleSkill,
    warning:
      'Local skills execute in a child process with your full Windows user permissions (crash isolation, not a security sandbox). Enable only trusted skills.',
  };
}

module.exports = {
  SKILL_NAME_RE,
  ALLOWED_CAPABILITIES,
  computeSkillDirHash,
  validateSkillManifest,
  createSkillsManager,
};
