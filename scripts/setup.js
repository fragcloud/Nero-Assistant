'use strict';

/**
 * Idempotent installer (Session 1 §7, extended in Session 5 §3.3).
 *
 * 1. Warns loudly on a Node version where better-sqlite3 prebuilds may be missing.
 * 2. Creates ~/.nero (+ templates) and auto-generates NERO_WEBHOOK_TOKEN.
 * 3. Installs pinned npm deps into ./node_modules.
 * 4. Creates ./.venv and installs native/requirements.txt (never `sounddevice`).
 * 5. Downloads the pinned `nero-ui.exe` + `SHA256SUMS` and verifies SHA-256
 *    before installing to ./bin. Any failure keeps the browser fallback.
 *
 * Flags: --force (reinstall npm + pip), --skip-python, --skip-ui.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const paths = require('../server/paths');
const { installUiBinary } = require('./lib/ui-binary');

const ROOT = paths.ROOT;
const VENV_DIR = path.join(ROOT, '.venv');
const REQUIREMENTS = path.join(ROOT, 'native', 'requirements.txt');

const flags = new Set(process.argv.slice(2));

function info(message) {
  console.log(`[setup] ${message}`);
}

function warn(message) {
  console.warn(`[setup] WARNING: ${message}`);
}

function checkNodeVersion() {
  const [majorRaw, minor, patch] = process.versions.node.split('.');
  const major = Number(majorRaw);
  info(`Node ${process.versions.node} (${process.platform}/${process.arch})`);
  if (major < 22) {
    warn(`Node ${major} is too old: better-sqlite3 13 needs Node >= 22. Install Node 22 or 24 LTS.`);
  } else if (major % 2 !== 0) {
    warn(
      `Node ${major} is an odd (non-LTS) release. better-sqlite3 prebuilds may be missing, ` +
        'and a source build would need Visual Studio C++ Build Tools. Node 22/24 LTS is recommended.',
    );
  }
  if (minor && patch) info(`native module ABI ${process.versions.modules}`);
}

function seedHome() {
  const seeded = paths.ensureHome();
  info(`home: ${paths.NERO_HOME}`);
  if (seeded.config) info('seeded config.json from nero.config.example.json');
  if (seeded.env) info('seeded .env from .env.example');
}

function ensureWebhookToken() {
  // These modules are installed by installNodeDeps(). Keep them out of the
  // bootstrap path so setup can run from a clean clone.
  const dotenv = require('dotenv');
  const { writeEnvFile } = require('../server/keys');
  let current = {};
  try {
    current = dotenv.parse(fs.readFileSync(paths.ENV_PATH, 'utf8'));
  } catch {
    current = {};
  }
  if (current.NERO_WEBHOOK_TOKEN && current.NERO_WEBHOOK_TOKEN.trim()) {
    info('NERO_WEBHOOK_TOKEN already set');
    return;
  }
  const token = crypto.randomBytes(32).toString('hex');
  writeEnvFile(paths.ENV_PATH, { NERO_WEBHOOK_TOKEN: token });
  info(`generated NERO_WEBHOOK_TOKEN (${token.slice(0, 8)}…, stored in ${paths.ENV_PATH})`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    ...options,
  });
  return result.status === 0;
}

function resolveGitHubToken() {
  const explicit = String(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  if (explicit) return explicit;

  const origin = spawnSync('git', ['config', '--get', 'remote.origin.url'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  const username = String(origin.stdout || '').trim().match(/^https:\/\/([^@/]+)@github\.com\//i)?.[1] || '';
  const credentialInput = ['protocol=https', 'host=github.com', ...(username ? [`username=${username}`] : []), '', ''].join('\n');
  const credential = spawnSync('git', ['credential', 'fill'], {
    cwd: ROOT,
    input: credentialInput,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GCM_INTERACTIVE: 'Never' },
  });
  if (credential.status !== 0) return '';
  for (const line of String(credential.stdout || '').split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator > 0 && line.slice(0, separator) === 'password') return line.slice(separator + 1).trim();
  }
  return '';
}

function installNodeDeps() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const hasLock = fs.existsSync(path.join(ROOT, 'package-lock.json'));
  const args = [hasLock ? 'ci' : 'install', '--no-audit', '--no-fund'];
  info(`running npm ${args[0]}…`);
  // Windows needs a shell to execute npm.cmd.
  if (!run(npm, args, { shell: process.platform === 'win32' })) {
    warn('npm install failed. Fix the error above and re-run `node scripts/setup.js --force`.');
    return false;
  }
  return true;
}

function findSystemPython() {
  const candidates = process.platform === 'win32' ? ['py.exe', 'python.exe'] : ['python3', 'python'];
  for (const candidate of candidates) {
    const check = spawnSync(candidate, ['--version'], { stdio: 'ignore' });
    if (check.status === 0) return candidate;
  }
  return null;
}

function installPythonDeps() {
  if (flags.has('--skip-python')) {
    info('--skip-python: not touching .venv');
    return true;
  }
  if (!fs.existsSync(REQUIREMENTS)) {
    warn(`missing ${REQUIREMENTS}; skipping .venv`);
    return false;
  }
  let python = paths.resolvePythonBin();
  if (!python) {
    const systemPython = findSystemPython();
    if (!systemPython) {
      warn('Python 3 not found on PATH. Install it, then re-run: node scripts/setup.js --force');
      return false;
    }
    info(`creating .venv with ${systemPython}…`);
    if (!run(systemPython, ['-m', 'venv', VENV_DIR])) {
      warn('could not create .venv');
      return false;
    }
    python = paths.resolvePythonBin();
  }
  if (!python) {
    warn('could not resolve .venv/Scripts/python.exe');
    return false;
  }
  info('installing pinned Python requirements…');
  const args = ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', REQUIREMENTS];
  if (flags.has('--force')) args.push('--upgrade');
  if (!run(python, args)) {
    warn('pip install failed (native helpers are only needed from session 2b).');
    return false;
  }
  return true;
}

async function fetchUiBinary() {
  if (flags.has('--skip-ui')) {
    info('--skip-ui: not downloading nero-ui.exe (browser fallback stays available)');
    return { ok: false, reason: 'skipped' };
  }
  if (process.platform !== 'win32') {
    info('not Windows: skipping nero-ui.exe download');
    return { ok: false, reason: 'unsupported_platform' };
  }
  let packageJson;
  try {
    packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  } catch (err) {
    warn(`could not read package.json (${err.message}); skipping UI download`);
    return { ok: false, reason: 'package_json_unreadable' };
  }

  const version = packageJson?.nero?.ui?.version || packageJson.version || '?';
  info(`verifying prebuilt UI v${version} (nero-ui.exe + SHA256SUMS)…`);
  const githubToken = resolveGitHubToken();
  if (githubToken) info('using authenticated GitHub release access');
  const result = await installUiBinary({ root: ROOT, packageJson, githubToken });
  if (result.ok) {
    if (result.reason === 'already_verified') {
      info('bin/nero-ui.exe already matches the published SHA-256');
    } else {
      info(`installed bin/nero-ui.exe (SHA-256 ${String(result.sha256).slice(0, 12)}…)`);
    }
  } else {
    warn(
      `UI binary not installed (${result.reason}${result.error ? `: ${result.error}` : ''}); ` +
        'the launcher will open the browser UI instead.',
    );
  }
  return result;
}

async function main() {
  info('NERO 3.1 setup');
  checkNodeVersion();
  const npmOk = installNodeDeps();
  seedHome();
  if (npmOk) {
    ensureWebhookToken();
  } else {
    warn('skipping webhook token generation until npm dependencies are installed');
  }
  const pyOk = installPythonDeps();

  const ui = await fetchUiBinary().catch((err) => {
    warn(`UI download skipped: ${err.message}`);
    return { ok: false, reason: 'error' };
  });

  info('');
  info(`config:      ${paths.CONFIG_PATH}`);
  info(`env:         ${paths.ENV_PATH}`);
  info(`database:    ${paths.DB_PATH}`);
  info(`runtime:     ${paths.RUNTIME_PATH}`);
  info(`npm deps:    ${npmOk ? 'ok' : 'FAILED'}`);
  info(`python deps: ${flags.has('--skip-python') ? 'skipped' : pyOk ? 'ok' : 'FAILED (needed from session 2b)'}`);
  info(`ui binary:   ${ui.ok ? 'verified' : `browser fallback (${ui.reason})`}`);
  info('');
  info('Next: add GEMINI_API_KEY_1 to ~/.nero/.env, then run `npm start` or launcher\\start-nero.cmd.');
  if (!npmOk) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[setup] fatal: ${err.stack || err.message}`);
  process.exitCode = 1;
});
