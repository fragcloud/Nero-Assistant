'use strict';

/**
 * Config store (`~/.nero/config.json`).
 *
 * Deep-merged over defaults, unknown keys preserved, versioned migrations,
 * atomic writes, validated numeric ranges / enums. Secrets never live here.
 */

const fs = require('node:fs');
const path = require('node:path');
const paths = require('./paths');

const CURRENT_CONFIG_VERSION = 1;

function readTemplateModels() {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.CONFIG_TEMPLATE, 'utf8'));
    return {
      liveModel: String(raw?.live?.model || ''),
      brainGeminiModel: String(raw?.brain?.gemini_model || ''),
    };
  } catch {
    return { liveModel: '', brainGeminiModel: '' };
  }
}

const TEMPLATE_MODELS = readTemplateModels();

const DEFAULT_CONFIG = Object.freeze({
  config_version: CURRENT_CONFIG_VERSION,
  server: { port: 4817 },
  assistant: { name: 'Nero', language: 'auto' },
  owner: { nickname: 'User', timezone: 'auto' },
  live: {
    model: TEMPLATE_MODELS.liveModel,
    voice: 'Achernar',
    idle_hibernate_ms: 90000,
    listen_mode: 'ptt',
    silent_mode: false,
    delta_memory: false,
  },
  brain: {
    provider: 'gemini',
    routing: 'manual',
    gemini_model: TEMPLATE_MODELS.brainGeminiModel,
    custom: { enabled: false, base_url: '', model: '', vision_verified: false, screen_consent: false },
    timeout_ms: 60000,
  },
  screen_share: {
    enabled: false,
    capture_scope: 'monitor',
    local_fps: 5,
    live_max_fps: 2,
    max_width: 1280,
    full_max_width: 2560,
    jpeg_quality: 75,
    diff_threshold: 0.015,
    settle_ms: 300,
    privacy: {
      process_blacklist: ['1password.exe', 'bitwarden.exe', 'keepass.exe', 'keepassxc.exe'],
      title_patterns: ['InPrivate', 'Incognito', 'Private Browsing', 'Private Window', 'Penyamaran'],
    },
  },
  audio: {
    input_device_id: 'default',
    output_device_id: 'default',
    mic_sensitivity: 0.02,
    hangover_ms: 250,
    preroll_ms: 300,
  },
  hotkeys: { ptt: 'F8', dictate: 'Alt+F8', interrupt: 'Ctrl+F8', emergency: 'Ctrl+Shift+F8' },
  dictation: { enabled: true, strip_fillers: true },
  autonomy: { mode: 'assisted' },
  privacy: {
    observer_enabled: true,
    store_window_titles: false,
    redact_sensitive_context: true,
    activity_retention_days: 60,
    timeline_retention_days: 90,
    telemetry_retention_days: 30,
  },
  miner: { auto_apply: false, max_calls_per_day: 2 },
  skills: { enabled: [] },
  mcp: { enabled: true },
  apps: {},
});

const RANGES = {
  'server.port': [1024, 65535],
  'screen_share.local_fps': [1, 15],
  'screen_share.live_max_fps': [1, 2],
  'screen_share.max_width': [320, 7680],
  'screen_share.full_max_width': [320, 7680],
  'screen_share.jpeg_quality': [10, 100],
  'screen_share.diff_threshold': [0, 1],
  'screen_share.settle_ms': [0, 10000],
  'audio.mic_sensitivity': [0.001, 0.15],
  'audio.hangover_ms': [0, 5000],
  'audio.preroll_ms': [0, 5000],
  'brain.timeout_ms': [1000, 300000],
  'live.idle_hibernate_ms': [0, 3600000],
  'privacy.activity_retention_days': [1, 3650],
  'privacy.timeline_retention_days': [1, 3650],
  'privacy.telemetry_retention_days': [1, 3650],
  'miner.max_calls_per_day': [0, 48],
};

const ENUMS = {
  'brain.provider': ['gemini', 'custom'],
  'brain.routing': ['manual', 'auto'],
  'live.listen_mode': ['ptt', 'open_mic', 'dictate'],
  'autonomy.mode': ['passive', 'assisted', 'autonomous'],
  'assistant.language': ['auto', 'id', 'en'],
  'screen_share.capture_scope': ['monitor', 'window', 'foreground_window'],
};

const BOOLEANS = [
  'live.silent_mode',
  'live.delta_memory',
  'brain.custom.enabled',
  'brain.custom.vision_verified',
  'brain.custom.screen_consent',
  'screen_share.enabled',
  'dictation.enabled',
  'dictation.strip_fillers',
  'privacy.observer_enabled',
  'privacy.store_window_titles',
  'privacy.redact_sensitive_context',
  'miner.auto_apply',
  'mcp.enabled',
];

// Unknown keys are preserved; these are the ones we know how to validate.
const KNOWN_PATHS = new Set(['config_version', 'skills.enabled', 'apps', 'hotkeys', 'screen_share.privacy']);

const SECRET_KEY_RE = /(?:^|[_-])(?:api[_-]?key|apikey|secret|password|passwd|token)(?=$|[_\-\d])/i;

function getPath(obj, dotted) {
  return dotted.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSecretKeyName(key) {
  const normalized = String(key || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return SECRET_KEY_RE.test(normalized);
}

/** Deep-merge patch over base (arrays replace). Returns a new object. */
function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return patch === undefined ? base : patch;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
    else out[key] = value;
  }
  return out;
}

function collectSecretKeys(value, trail = []) {
  const found = [];
  if (!isPlainObject(value)) return found;
  for (const [key, child] of Object.entries(value)) {
    if (isSecretKeyName(key)) found.push([...trail, key].join('.'));
    if (isPlainObject(child)) found.push(...collectSecretKeys(child, [...trail, key]));
  }
  return found;
}

function stripSecretKeys(value) {
  if (Array.isArray(value)) return value.map(stripSecretKeys);
  if (!isPlainObject(value)) return value;
  const clean = {};
  for (const [key, child] of Object.entries(value)) {
    if (!isSecretKeyName(key)) clean[key] = stripSecretKeys(child);
  }
  return clean;
}

function deletePath(value, dotted) {
  const parts = dotted.split('.');
  const leaf = parts.pop();
  let target = value;
  for (const part of parts) {
    if (!isPlainObject(target?.[part])) return;
    target = target[part];
  }
  if (target && leaf) delete target[leaf];
}

function repairConfig(value) {
  const repaired = isPlainObject(value) ? stripSecretKeys(value) : {};
  repaired.config_version = CURRENT_CONFIG_VERSION;

  for (const [dotted, [min, max]] of Object.entries(RANGES)) {
    const candidate = getPath(repaired, dotted);
    if (candidate !== undefined && (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate < min || candidate > max)) {
      deletePath(repaired, dotted);
    }
  }
  for (const [dotted, allowed] of Object.entries(ENUMS)) {
    const candidate = getPath(repaired, dotted);
    if (candidate !== undefined && !allowed.includes(candidate)) deletePath(repaired, dotted);
  }
  for (const dotted of BOOLEANS) {
    const candidate = getPath(repaired, dotted);
    if (candidate !== undefined && typeof candidate !== 'boolean') deletePath(repaired, dotted);
  }

  if (repaired.hotkeys !== undefined && !isPlainObject(repaired.hotkeys)) {
    delete repaired.hotkeys;
  } else if (isPlainObject(repaired.hotkeys)) {
    for (const name of ['ptt', 'dictate', 'interrupt', 'emergency']) {
      const candidate = repaired.hotkeys[name];
      if (candidate !== undefined && (typeof candidate !== 'string' || candidate.trim() === '')) delete repaired.hotkeys[name];
    }
  }
  for (const dotted of ['skills.enabled', 'screen_share.privacy.process_blacklist', 'screen_share.privacy.title_patterns']) {
    const candidate = getPath(repaired, dotted);
    if (candidate !== undefined && !Array.isArray(candidate)) deletePath(repaired, dotted);
  }

  return deepMerge(DEFAULT_CONFIG, repaired);
}

/**
 * Validate a full config object.
 * @returns {string[]} human-readable errors (empty = valid)
 */
function validateConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) return ['config must be an object'];
  if (!Number.isInteger(config.config_version) || config.config_version < 1) {
    errors.push('config_version must be a positive integer');
  }

  for (const [dotted, [min, max]] of Object.entries(RANGES)) {
    const value = getPath(config, dotted);
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`${dotted} must be a number`);
    } else if (value < min || value > max) {
      errors.push(`${dotted} must be between ${min} and ${max}`);
    }
  }

  for (const [dotted, allowed] of Object.entries(ENUMS)) {
    const value = getPath(config, dotted);
    if (!allowed.includes(value)) errors.push(`${dotted} must be one of ${allowed.join(', ')}`);
  }

  for (const dotted of BOOLEANS) {
    if (typeof getPath(config, dotted) !== 'boolean') errors.push(`${dotted} must be a boolean`);
  }

  const hotkeys = config.hotkeys;
  if (!isPlainObject(hotkeys)) {
    errors.push('hotkeys must be an object');
  } else {
    for (const name of ['ptt', 'dictate', 'interrupt', 'emergency']) {
      if (typeof hotkeys[name] !== 'string' || hotkeys[name].trim() === '') {
        errors.push(`hotkeys.${name} must be a non-empty string`);
      }
    }
  }

  if (!Array.isArray(getPath(config, 'skills.enabled'))) errors.push('skills.enabled must be an array');
  if (!Array.isArray(getPath(config, 'screen_share.privacy.process_blacklist'))) {
    errors.push('screen_share.privacy.process_blacklist must be an array');
  }
  if (!Array.isArray(getPath(config, 'screen_share.privacy.title_patterns'))) {
    errors.push('screen_share.privacy.title_patterns must be an array');
  }

  const secrets = collectSecretKeys(config);
  if (secrets.length > 0) errors.push(`secrets are not allowed in config.json: ${secrets.join(', ')}`);

  return errors;
}

/** Config migrations keyed by target version. v1 is the baseline schema. */
const CONFIG_MIGRATIONS = {
  1: (config) => config,
};

function migrateConfig(config, log = () => {}) {
  let next = config;
  while ((next.config_version || 0) < CURRENT_CONFIG_VERSION) {
    const target = (next.config_version || 0) + 1;
    const step = CONFIG_MIGRATIONS[target];
    if (!step) {
      log('warn', `no config migration for v${target}; stopping`);
      break;
    }
    next = { ...step(next), config_version: target };
  }
  return next;
}

function resolveTimezone(config) {
  const tz = getPath(config, 'owner.timezone');
  if (tz && tz !== 'auto') return tz;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function atomicWriteJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * Create an isolated config store (used by tests and by the default singleton).
 */
function createConfigStore({ configPath = paths.CONFIG_PATH, emit = () => {}, log = () => {}, templatePath = paths.CONFIG_TEMPLATE } = {}) {
  let cached = null;

  function readFileConfig() {
    if (!fs.existsSync(configPath)) {
      let seeded = null;
      if (templatePath && fs.existsSync(templatePath)) {
        try {
          seeded = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
        } catch {
          seeded = null;
        }
      }
      return { config: deepMerge(DEFAULT_CONFIG, seeded || {}), changed: true };
    }
    try {
      return { config: JSON.parse(fs.readFileSync(configPath, 'utf8')), changed: false };
    } catch (err) {
      log('error', `config.json is unreadable (${err.message}); falling back to defaults`);
      return { config: {}, changed: true };
    }
  }

  function loadConfig({ force = false } = {}) {
    if (cached && !force) return cached;
    const { config: fileConfig, changed } = readFileConfig();
    const safeFileConfig = isPlainObject(fileConfig) ? fileConfig : {};
    const beforeVersion = safeFileConfig.config_version || 0;
    const migrated = migrateConfig(safeFileConfig, log);
    const candidate = deepMerge(DEFAULT_CONFIG, migrated);
    candidate.config_version = CURRENT_CONFIG_VERSION;
    const errors = validateConfig(candidate);
    if (errors.length > 0) {
      log('warn', `config validation warnings repaired with defaults: ${errors.join('; ')}`);
    }
    const merged = repairConfig(migrated);
    cached = merged;
    const differsFromDisk = JSON.stringify(fileConfig) !== JSON.stringify(merged);
    if (changed || beforeVersion !== CURRENT_CONFIG_VERSION || differsFromDisk) {
      try {
        atomicWriteJson(configPath, merged);
      } catch (err) {
        log('error', `could not persist config.json: ${err.message}`);
      }
    }
    return cached;
  }

  function saveConfig(patch) {
    const current = loadConfig();
    const merged = deepMerge(current, patch || {});
    merged.config_version = CURRENT_CONFIG_VERSION;
    const errors = validateConfig(merged);
    if (errors.length > 0) {
      const err = new Error(`invalid config: ${errors.join('; ')}`);
      err.code = 'INVALID_CONFIG';
      err.errors = errors;
      throw err;
    }
    const changedKeys = Object.keys(patch || {}).filter((key) => JSON.stringify(current[key]) !== JSON.stringify(merged[key]));
    atomicWriteJson(configPath, merged);
    cached = merged;
    emit('config_changed', { keys: changedKeys });
    return merged;
  }

  return {
    configPath,
    loadConfig,
    saveConfig,
    getConfig: () => loadConfig(),
    validateConfig,
    resolveTimezone,
    defaults: DEFAULT_CONFIG,
  };
}

let defaultStore = null;
function getConfigStore() {
  if (!defaultStore) defaultStore = createConfigStore();
  return defaultStore;
}

module.exports = {
  CURRENT_CONFIG_VERSION,
  DEFAULT_CONFIG,
  CONFIG_MIGRATIONS,
  RANGES,
  ENUMS,
  deepMerge,
  validateConfig,
  migrateConfig,
  resolveTimezone,
  createConfigStore,
  getConfigStore,
  atomicWriteJson,
};
