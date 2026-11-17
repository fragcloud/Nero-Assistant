'use strict';

/**
 * Key pool: GEMINI_API_KEY_1..5 + optional GEMINI_API_KEYS, per-slot health,
 * error classification, rotation, hot reload and masked status for the UI.
 *
 * Rules (Session 1 §5): 429 -> cooldown + rotate; daily quota -> cooldown until
 * reset; 401/403 -> disable until the key changes; 400/404 -> no rotation;
 * 5xx/network -> bounded retry without burning a key.
 */

const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const paths = require('./paths');

const SLOT_COUNT = 5;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const QUOTA_TIMEZONE = 'America/Los_Angeles';

function getHeader(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    if (value !== undefined) return value;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

/** Parse Retry-After (seconds or HTTP date) / RetryInfo into milliseconds. */
function parseRetryAfterMs(err) {
  if (!err) return null;
  if (Number.isFinite(err.retryAfterMs)) return Number(err.retryAfterMs);
  const raw = getHeader(err.headers, 'retry-after') ?? err.retryAfter;
  if (raw === undefined || raw === null || raw === '') return null;
  const asNumber = Number(raw);
  if (Number.isFinite(asNumber)) return Math.max(0, asNumber * 1000);
  const asDate = Date.parse(String(raw));
  if (!Number.isNaN(asDate)) return Math.max(0, asDate - Date.now());
  return null;
}

function extractErrorInfo(err) {
  if (!err) return { status: null, code: null, message: '', headers: null };
  const status = Number(err.status ?? err.statusCode ?? err.response?.status ?? err.error?.code) || null;
  const code = String(err.code ?? err.error?.status ?? err.error?.code ?? '');
  const message = String(err.message ?? err.error?.message ?? '');
  return { status, code, message, headers: err.headers ?? err.response?.headers ?? null };
}

function zonedOffsetMs(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const map = {};
  for (const part of parts) map[part.type] = part.value;
  const asUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour) % 24,
    Number(map.minute),
    Number(map.second),
  );
  return asUtc - date.getTime();
}

function zonedTimeToUtc(year, month, day, timeZone) {
  const guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  const firstOffset = zonedOffsetMs(new Date(guess), timeZone);
  let ts = guess - firstOffset;
  const secondOffset = zonedOffsetMs(new Date(ts), timeZone);
  if (secondOffset !== firstOffset) ts = guess - secondOffset;
  return ts;
}

/** Epoch ms of the next quota reset (midnight in the Gemini quota timezone). */
function nextQuotaResetMs(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: QUOTA_TIMEZONE,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const map = {};
  for (const part of parts) map[part.type] = part.value;
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  for (let add = 0; add <= 2; add += 1) {
    const candidate = zonedTimeToUtc(year, month, day + add, QUOTA_TIMEZONE);
    if (candidate > now.getTime()) return candidate;
  }
  return now.getTime() + 86_400_000;
}

/**
 * Pure error classifier. Unit-tested as a table.
 * @returns {{kind: 'rate_limit'|'quota_exhausted'|'invalid_key'|'bad_request'|'transient'|'unknown',
 *            rotate: boolean, retry: boolean, disableKey: boolean, cooldownMs: number|null, reason: string}}
 */
function classifyError(err, { now = () => new Date() } = {}) {
  const { status, code, message, headers } = extractErrorInfo(err);
  const lower = `${code} ${message}`.toLowerCase();

  const dailyQuota =
    /\bper\s+day\b/.test(lower) ||
    /daily\s+(limit|quota)/.test(lower) ||
    /quota\s+(exceeded|exhausted)/.test(lower) ||
    /resource_exhausted/.test(lower);

  if (status === 429 || /rate[_ -]?limit|too many requests/.test(lower)) {
    if (dailyQuota) {
      return {
        kind: 'quota_exhausted',
        rotate: true,
        retry: false,
        disableKey: false,
        cooldownMs: Math.max(60_000, nextQuotaResetMs(now()) - now().getTime()),
        reason: 'daily_quota_exhausted',
      };
    }
    return {
      kind: 'rate_limit',
      rotate: true,
      retry: false,
      disableKey: false,
      cooldownMs: parseRetryAfterMs({ headers, retryAfterMs: err?.retryAfterMs }) ?? RATE_LIMIT_COOLDOWN_MS,
      reason: 'rate_limited',
    };
  }

  if (status === 401 || status === 403 || /api_key_invalid|invalid[_ ]api[_ ]key|permission_denied|unauthenticated/.test(lower)) {
    return { kind: 'invalid_key', rotate: false, retry: false, disableKey: true, cooldownMs: null, reason: 'invalid_api_key' };
  }

  if (status === 400 || status === 404 || status === 422) {
    return { kind: 'bad_request', rotate: false, retry: false, disableKey: false, cooldownMs: null, reason: 'bad_request' };
  }

  const networkCodes = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'];
  if ((status && status >= 500) || networkCodes.includes(code) || /fetch failed|socket hang up|network error/.test(lower)) {
    return { kind: 'transient', rotate: false, retry: true, disableKey: false, cooldownMs: null, reason: 'transient_failure' };
  }

  return { kind: 'unknown', rotate: false, retry: false, disableKey: false, cooldownMs: null, reason: 'unclassified_error' };
}

function readEnvFile(envPath) {
  try {
    return dotenv.parse(fs.readFileSync(envPath, 'utf8'));
  } catch {
    return {};
  }
}

function parseSlotKeys(env) {
  const entries = [];
  const seen = new Set();
  const push = (slot, raw) => {
    const key = String(raw ?? '').trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    entries.push({ slot, key });
  };
  for (let slot = 1; slot <= SLOT_COUNT; slot += 1) push(slot, env[`GEMINI_API_KEY_${slot}`]);
  const extra = String(env.GEMINI_API_KEYS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  let slot = SLOT_COUNT;
  for (const key of extra) {
    slot += 1;
    push(slot, key);
  }
  return entries;
}

/** Write `.env` atomically, replacing/adding only the given keys. */
function writeEnvFile(envPath, patch) {
  let lines = [];
  try {
    lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  } catch {
    lines = [];
  }
  const pending = new Map(Object.entries(patch).map(([key, value]) => [key, String(value ?? '')]));
  const out = lines.map((line) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && pending.has(match[1])) {
      const value = pending.get(match[1]);
      pending.delete(match[1]);
      return `${match[1]}=${value}`;
    }
    return line;
  });
  for (const [key, value] of pending) out.push(`${key}=${value}`);
  const text = `${out.filter((line, index) => !(index === out.length - 1 && line === '')).join('\n')}\n`;
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  const tmp = `${envPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, envPath);
  return text;
}

function maskKey(key, visible = 4) {
  if (!key) return '';
  return `****${key.slice(-visible)}`;
}

/** Default key validator: one cheap ListModels call. */
async function defaultValidateKey(key) {
  const { GoogleGenAI } = require('@google/genai');
  const client = new GoogleGenAI({ apiKey: key });
  const iterator = client.models.list({ config: { pageSize: 1 } });
  if (iterator && typeof iterator[Symbol.asyncIterator] === 'function') {
    const first = await iterator[Symbol.asyncIterator]().next();
    if (first && first.done) return { valid: false, error: 'no_models_returned' };
    return { valid: true };
  }
  return { valid: true };
}

/**
 * @param {object} opts
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.envPath]
 * @param {object} [opts.telemetry] telemetry store (cloud side effect free in tests)
 * @param {(type: string, payload: object) => void} [opts.emit]
 * @param {Function} [opts.validateFn]
 * @param {() => Date} [opts.now]
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 */
function createKeyPool({
  env = process.env,
  envPath = paths.ENV_PATH,
  telemetry = null,
  emit = () => {},
  log = () => {},
  validateFn = defaultValidateKey,
  now = () => new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  /** slot -> { slot, key, status, cooldownUntil, lastError } */
  let slots = new Map();
  let cursor = 0;

  function statusOf(entry) {
    if (entry.status === 'disabled') return 'disabled';
    if (entry.status === 'cooldown' && entry.cooldownUntil && entry.cooldownUntil > now().getTime()) return 'cooldown';
    return 'healthy';
  }

  function load(source = readEnvFile(envPath), processEnv = env) {
    const entries = parseSlotKeys({ ...processEnv, ...source });
    const next = new Map();
    for (const { slot, key } of entries) {
      const previous = slots.get(slot);
      if (previous && previous.key === key) {
        next.set(slot, previous);
        continue;
      }
      next.set(slot, {
        slot,
        key,
        status: 'healthy',
        cooldownUntil: null,
        lastError: null,
        // A rotated key starts clean even if the old one was disabled.
        changed: previous ? previous.key !== key : false,
      });
    }
    slots = next;
    if (cursor >= next.size) cursor = 0;
    return hasKeys();
  }

  function hasKeys() {
    return slots.size > 0;
  }

  function listSlots() {
    return [...slots.values()].sort((a, b) => a.slot - b.slot);
  }

  function healthySlots() {
    return listSlots().filter((entry) => statusOf(entry) === 'healthy');
  }

  function getNextKey() {
    const healthy = healthySlots();
    if (healthy.length === 0) return null;
    const entry = healthy[cursor % healthy.length];
    cursor = (cursor + 1) % healthy.length;
    return { slot: entry.slot, key: entry.key };
  }

  function markCooldown(slot, cooldownMs) {
    const entry = slots.get(slot);
    if (!entry) return;
    entry.status = 'cooldown';
    entry.cooldownUntil = now().getTime() + Math.max(1000, Number(cooldownMs) || RATE_LIMIT_COOLDOWN_MS);
    entry.lastError = 'cooldown';
  }

  function markDisabled(slot, reason = 'invalid_api_key') {
    const entry = slots.get(slot);
    if (!entry) return;
    entry.status = 'disabled';
    entry.cooldownUntil = null;
    entry.lastError = reason;
  }

  function markHealthy(slot) {
    const entry = slots.get(slot);
    if (!entry || entry.status === 'disabled') return;
    entry.status = 'healthy';
    entry.cooldownUntil = null;
    entry.lastError = null;
  }

  /** Apply the classifier to a failed slot and return the verdict. */
  function recordError(slot, err) {
    const verdict = classifyError(err, { now });
    if (verdict.disableKey) markDisabled(slot, verdict.reason);
    else if (verdict.cooldownMs) markCooldown(slot, verdict.cooldownMs);
    else if (verdict.kind === 'transient') {
      const entry = slots.get(slot);
      if (entry) entry.lastError = verdict.reason;
    }
    log('warn', `key slot ${slot} error: ${verdict.kind} (${verdict.reason})`);
    return verdict;
  }

  /**
   * Run one operation with rotation. `operation({slot, key})` is awaited.
   * Transient failures retry on the same key with backoff (bounded, no key burn).
   * Rate limit / quota rotate immediately; invalid keys are disabled; bad
   * requests return the original error without rotating.
   */
  async function runWithRotation(operation, { maxAttempts = 3, baseDelayMs = 250 } = {}) {
    if (!hasKeys()) {
      const err = new Error('no_api_key');
      err.code = 'NO_API_KEY';
      throw err;
    }
    let attempts = 0;
    let lastError = null;
    while (attempts < maxAttempts) {
      const candidate = getNextKey();
      if (!candidate) break;
      attempts += 1;
      try {
        const result = await operation(candidate);
        markHealthy(candidate.slot);
        return { ...candidate, result };
      } catch (err) {
        lastError = err;
        const verdict = recordError(candidate.slot, err);
        if (verdict.retry && attempts < maxAttempts) {
          await sleep(baseDelayMs * 2 ** (attempts - 1));
          continue;
        }
        if (!verdict.rotate) throw err;
      }
    }
    const err = lastError || new Error('no_healthy_key');
    err.code = err.code || 'NO_HEALTHY_KEY';
    throw err;
  }

  /** Reload keys from `.env` + process env and apply immediately (no restart). */
  function reloadKeys(source) {
    const has = load(source);
    log('info', `key pool reloaded: ${slots.size} key(s)`);
    return has;
  }

  /** Persist a patch into `.env` and apply it in-memory right away. */
  function saveEnvKeys(patch = {}) {
    const writable = {};
    for (const [key, value] of Object.entries(patch)) {
      if (!/^(GEMINI_API_KEY_[1-5]|GEMINI_API_KEYS|CUSTOM_LLM_API_KEY|NERO_WEBHOOK_TOKEN|MCP_[A-Z0-9_]{1,64})$/.test(key)) continue;
      writable[key] = String(value ?? '');
      process.env[key] = writable[key];
    }
    writeEnvFile(envPath, writable);
    reloadKeys();
    return { updated: Object.keys(writable) };
  }

  async function validateKey(key) {
    const value = String(key ?? '').trim();
    if (!value) return { valid: false, error: 'empty_key' };
    try {
      const result = await validateFn(value);
      return { valid: result?.valid !== false, ...(result?.error ? { error: result.error } : {}) };
    } catch (err) {
      const verdict = classifyError(err, { now });
      return { valid: false, error: verdict.reason };
    }
  }

  /** Masked per-slot health for Settings + telemetry dashboard. */
  function getKeyStatusSummary() {
    const summary = [];
    for (let slot = 1; slot <= SLOT_COUNT; slot += 1) {
      const entry = slots.get(slot);
      const usage = telemetry ? telemetry.getSlotUsageToday(slot) : { calls: 0, inputTokens: 0, outputTokens: 0 };
      summary.push({
        slot,
        configured: Boolean(entry),
        masked: entry ? maskKey(entry.key) : '',
        status: entry ? statusOf(entry) : 'unconfigured',
        cooldownRemainingMs:
          entry && entry.status === 'cooldown' && entry.cooldownUntil ? Math.max(0, entry.cooldownUntil - now().getTime()) : 0,
        lastError: entry ? entry.lastError : null,
        today: { calls: usage.calls, tokens: usage.inputTokens + usage.outputTokens },
      });
    }
    return summary;
  }

  load();

  return {
    hasKeys,
    listSlots,
    getNextKey,
    markHealthy,
    markCooldown,
    markDisabled,
    recordError,
    runWithRotation,
    reloadKeys,
    saveEnvKeys,
    validateKey,
    getKeyStatusSummary,
    getSlot: (slot) => slots.get(slot) || null,
  };
}

module.exports = {
  SLOT_COUNT,
  RATE_LIMIT_COOLDOWN_MS,
  classifyError,
  nextQuotaResetMs,
  createKeyPool,
  parseSlotKeys,
  writeEnvFile,
  maskKey,
  defaultValidateKey,
};