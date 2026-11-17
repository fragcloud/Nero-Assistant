'use strict';

/**
 * Paths & runtime resolver (Session 1).
 *
 * Everything personal lives under NERO_HOME (`~/.nero`). The repo stays generic:
 * templates are copied into NERO_HOME on first run and never read from there again.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function resolveHome() {
  const fromEnv = process.env.NERO_HOME;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), '.nero');
}

const NERO_HOME = resolveHome();
const DATA_DIR = path.join(NERO_HOME, 'data');
const LOGS_DIR = path.join(NERO_HOME, 'logs');
const SKILLS_DIR = path.join(NERO_HOME, 'skills');

const CONFIG_PATH = path.join(NERO_HOME, 'config.json');
const ENV_PATH = path.join(NERO_HOME, '.env');
const DB_PATH = path.join(DATA_DIR, 'nero.db');
const RUNTIME_PATH = path.join(NERO_HOME, 'runtime.json');
const PERSONA_PATH = path.join(DATA_DIR, 'persona.json');
const ACTIONS_LOG_PATH = path.join(LOGS_DIR, 'actions.jsonl');

const CONFIG_TEMPLATE = path.join(ROOT, 'nero.config.example.json');
const ENV_TEMPLATE = path.join(ROOT, '.env.example');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function copyIfMissing(source, target) {
  if (fs.existsSync(target)) return false;
  if (!fs.existsSync(source)) return false;
  ensureDir(path.dirname(target));
  fs.copyFileSync(source, target);
  return true;
}

/** Create NERO_HOME + subdirs and seed config.json/.env from the repo templates when missing. */
function ensureHome() {
  ensureDir(NERO_HOME);
  ensureDir(DATA_DIR);
  ensureDir(LOGS_DIR);
  ensureDir(SKILLS_DIR);
  const seeded = {
    config: copyIfMissing(CONFIG_TEMPLATE, CONFIG_PATH),
    env: copyIfMissing(ENV_TEMPLATE, ENV_PATH),
  };
  return seeded;
}

/** Resolve a pinned local npm binary from ./node_modules/.bin. Returns null when absent. */
function resolveNpmBinary(pkgOrName, exe) {
  const name = exe || pkgOrName;
  const candidate = path.join(ROOT, 'node_modules', '.bin', name);
  const withCmd = `${candidate}.cmd`;
  if (fs.existsSync(candidate)) return candidate;
  if (fs.existsSync(withCmd)) return withCmd;
  return null;
}

/** Resolve the repo-local Python interpreter (./.venv/Scripts/python.exe). Returns null when absent. */
function resolvePythonBin() {
  const candidate = path.join(ROOT, '.venv', 'Scripts', 'python.exe');
  return fs.existsSync(candidate) ? candidate : null;
}

/** Resolve the prebuilt Tauri shell (./bin/nero-ui.exe). Returns null when absent. */
function resolveTauriBinary() {
  const candidate = path.join(ROOT, 'bin', 'nero-ui.exe');
  return fs.existsSync(candidate) ? candidate : null;
}

let runtimeCache = null;

/** Write runtime.json (port + internal token) with a user-only ACL. */
function writeRuntime({ port, internalToken, sessionToken }) {
  const payload = {
    port,
    internal_token: internalToken,
    session_token: sessionToken,
    pid: process.pid,
    started_at: new Date().toISOString(),
  };
  const tmp = `${RUNTIME_PATH}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, RUNTIME_PATH);
  lockDownAcl(RUNTIME_PATH);
  runtimeCache = payload;
  return payload;
}

/** Best-effort ACL lock: drop inheritance, grant the current user full control. */
function lockDownAcl(file) {
  if (process.platform !== 'win32') return false;
  const user = os.userInfo().username;
  try {
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function readRuntime() {
  if (runtimeCache) return runtimeCache;
  try {
    runtimeCache = JSON.parse(fs.readFileSync(RUNTIME_PATH, 'utf8'));
    return runtimeCache;
  } catch {
    return null;
  }
}

module.exports = {
  ROOT,
  NERO_HOME,
  DATA_DIR,
  LOGS_DIR,
  SKILLS_DIR,
  CONFIG_PATH,
  ENV_PATH,
  DB_PATH,
  RUNTIME_PATH,
  PERSONA_PATH,
  ACTIONS_LOG_PATH,
  CONFIG_TEMPLATE,
  ENV_TEMPLATE,
  ensureDir,
  ensureHome,
  copyIfMissing,
  resolveNpmBinary,
  resolvePythonBin,
  resolveTauriBinary,
  writeRuntime,
  readRuntime,
  lockDownAcl,
};