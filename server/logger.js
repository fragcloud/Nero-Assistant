'use strict';

/**
 * Daily rotating app log + `actions.jsonl` audit writer (INTERFACES.md §8).
 * Every line passes through security.redactSensitive() before it touches disk.
 */

const fs = require('node:fs');
const path = require('node:path');
const paths = require('./paths');
const { redactSensitive } = require('./security');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const ACTION_MAX_BYTES = 10 * 1024 * 1024;
const ACTION_KEEP = 5;

function todayStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function rotateIfNeeded(file, maxBytes, keep) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  if (stat.size < maxBytes) return false;
  fs.rmSync(`${file}.${keep}`, { force: true });
  for (let i = keep - 1; i >= 1; i -= 1) {
    const from = `${file}.${i}`;
    const to = `${file}.${i + 1}`;
    if (fs.existsSync(from)) fs.renameSync(from, to);
  }
  fs.renameSync(file, `${file}.1`);
  return true;
}

function createLogger({
  logDir = paths.LOGS_DIR,
  actionsPath = paths.ACTIONS_LOG_PATH,
  level = process.env.NERO_LOG_LEVEL || process.env.LOG_LEVEL || 'info',
  scope = 'nero',
  echo = process.env.NERO_ECHO_LOGS !== '0',
} = {}) {
  const threshold = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;
  fs.mkdirSync(logDir, { recursive: true });

  function currentFile(date = new Date()) {
    return path.join(logDir, `nero-${todayStamp(date)}.log`);
  }

  function write(levelName, message, meta) {
    const numeric = LEVELS[levelName] ?? LEVELS.info;
    if (numeric < threshold) return;
    const line = {
      ts: new Date().toISOString(),
      level: levelName.toUpperCase(),
      scope,
      msg: redactSensitive(String(message)),
    };
    let text = `${line.ts} [${line.level}] [${line.scope}] ${line.msg}`;
    if (meta !== undefined) {
      try {
        text += ` ${redactSensitive(JSON.stringify(meta))}`;
      } catch {
        text += ' [unserializable meta]';
      }
    }
    try {
      fs.appendFileSync(currentFile(), `${text}\n`, 'utf8');
    } catch {
      /* logging must never crash the app */
    }
    if (echo) {
      const sink = levelName === 'error' ? console.error : levelName === 'warn' ? console.warn : console.log;
      sink(text);
    }
  }

  const logger = {
    level,
    scope,
    debug: (msg, meta) => write('debug', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
    child(childScope) {
      return createLogger({ logDir, actionsPath, level, scope: `${scope}:${childScope}`, echo });
    },
    /** Append one audit line to actions.jsonl with 10 MB rotation, 5 files kept. */
    appendAction(entry = {}) {
      const record = {
        ts: entry.ts || new Date().toISOString(),
        callId: entry.callId ?? null,
        tool: entry.tool ?? null,
        args_summary: String(entry.argsSummary ?? entry.args_summary ?? '').slice(0, 200),
        tier: entry.tier ?? null,
        origin: entry.origin ?? null,
        tainted: entry.tainted === true,
        decision: entry.decision ?? null,
        status: entry.status ?? null,
        duration_ms: entry.durationMs ?? entry.duration_ms ?? null,
        retry_of: entry.retryOf ?? entry.retry_of ?? null,
        error: entry.error ?? null,
      };
      const line = redactSensitive(JSON.stringify(record));
      try {
        fs.mkdirSync(path.dirname(actionsPath), { recursive: true });
        rotateIfNeeded(actionsPath, ACTION_MAX_BYTES, ACTION_KEEP);
        fs.appendFileSync(actionsPath, `${line}\n`, 'utf8');
      } catch (err) {
        write('error', `failed to append action audit line: ${err.message}`);
      }
      return record;
    },
  };
  return logger;
}

let defaultLogger = null;
function getLogger() {
  if (!defaultLogger) defaultLogger = createLogger();
  return defaultLogger;
}

module.exports = {
  LEVELS,
  ACTION_MAX_BYTES,
  ACTION_KEEP,
  createLogger,
  getLogger,
  rotateIfNeeded,
  todayStamp,
};