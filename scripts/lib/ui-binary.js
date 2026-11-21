'use strict';

/**
 * Checksum-verified download of the prebuilt Tauri shell (`bin/nero-ui.exe`).
 *
 * Session 5 §3.3:
 *   - the pinned UI version/repository comes from `package.json` (`nero.ui`);
 *   - both `nero-ui.exe` and `SHA256SUMS` are downloaded over HTTPS;
 *   - the SHA-256 is verified before the binary is moved into `bin/`;
 *   - any failure (offline, 404, missing checksum, mismatch) aborts the install
 *     and leaves the repo untouched so the launcher falls back to the browser.
 *
 * The downloaded file is never executed by this module.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ASSET_NAME = 'nero-ui.exe';
const CHECKSUMS_NAME = 'SHA256SUMS';
const MAX_BINARY_BYTES = 100 * 1024 * 1024;
const MAX_CHECKSUMS_BYTES = 64 * 1024;
const MAX_RELEASE_METADATA_BYTES = 1024 * 1024;
const CHECKSUM_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function codedError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Constant-time SHA-256 string comparison (case-insensitive hex). */
function checksumEqual(a, b) {
  const left = Buffer.from(String(a || '').trim().toLowerCase(), 'utf8');
  const right = Buffer.from(String(b || '').trim().toLowerCase(), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

/** Accept `https://github.com/owner/repo(.git)`, `git@github.com:owner/repo.git` or a bare `owner/repo`. */
function normalizeRepository(value) {
  if (!value) return '';
  const raw = typeof value === 'object' ? value.url : value;
  if (!raw) return '';
  let text = String(raw).trim().replace(/^git\+/, '');
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(text)) return text;
  const ssh = text.match(/^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  if (ssh) return ssh[1];
  const https = text.match(/^https?:\/\/[^/]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (https) return https[1];
  return '';
}

/**
 * Read the UI pin from package.json.
 * @returns {{version: string, repository: string}}
 */
function readUiPin(packageJson) {
  const pkg = packageJson && typeof packageJson === 'object' ? packageJson : {};
  const ui = pkg.nero && typeof pkg.nero === 'object' ? pkg.nero.ui || {} : {};
  const version = String(ui.version || pkg.version || '').trim();
  const repository = normalizeRepository(ui.repository || pkg.repository);
  if (!VERSION_RE.test(version)) throw codedError('ui_version_invalid', `invalid nero.ui.version: ${version || '(missing)'}`);
  if (!REPO_RE.test(repository)) {
    throw codedError('ui_repository_invalid', 'nero.ui.repository must be "owner/repo" (or set package.json.repository)');
  }
  return { version: version.replace(/^v/, ''), repository };
}

/**
 * Release asset URLs. `releaseBaseUrl` overrides the GitHub Releases host
 * (useful for mirrors and for tests); production must use HTTPS.
 */
function resolveReleaseUrls({ version, repository }, { releaseBaseUrl = '' } = {}) {
  const cleanVersion = String(version || '').replace(/^v/, '');
  if (!VERSION_RE.test(cleanVersion)) throw codedError('ui_version_invalid', `invalid UI version: ${version}`);
  if (!REPO_RE.test(String(repository || ''))) throw codedError('ui_repository_invalid', 'invalid release repository');
  const base =
    String(releaseBaseUrl || '').trim().replace(/\/+$/, '') ||
    `https://github.com/${repository}/releases/download/v${cleanVersion}`;
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw codedError('release_url_invalid', `invalid release base URL: ${base}`);
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw codedError('release_url_insecure', 'release downloads must use HTTPS');
  }
  return {
    base,
    binaryUrl: `${base}/${ASSET_NAME}`,
    checksumsUrl: `${base}/${CHECKSUMS_NAME}`,
  };
}

/**
 * Parse `SHA256SUMS` (`<64-hex>  <name>` / `<64-hex> *<name>`).
 * @returns {Map<string, string>} basename -> lowercase hash
 */
function parseChecksums(text) {
  const table = new Map();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const name = path.basename(match[2].trim());
    if (name) table.set(name, match[1].toLowerCase());
  }
  return table;
}

async function downloadBuffer(
  url,
  { fetchFn = globalThis.fetch, maxBytes = MAX_BINARY_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS, headers = {} } = {},
) {
  if (typeof fetchFn !== 'function') throw codedError('fetch_unavailable', 'global fetch is not available');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchFn(url, { signal: controller.signal, redirect: 'follow', headers });
    if (!response || !response.ok) {
      throw codedError(`http_${response?.status ?? 'error'}`, `download failed: HTTP ${response?.status ?? '?'}`);
    }
    const declared = Number(response.headers?.get?.('content-length') || 0);
    if (declared > maxBytes) throw codedError('download_too_large', `download exceeds ${maxBytes} bytes`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) throw codedError('download_empty', 'download returned no bytes');
    if (bytes.length > maxBytes) throw codedError('download_too_large', `download exceeds ${maxBytes} bytes`);
    return bytes;
  } catch (err) {
    if (err && err.name === 'AbortError') throw codedError('download_timeout', `download timed out after ${timeoutMs}ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveAuthenticatedReleaseUrls({ version, repository }, { fetchFn, githubToken }) {
  const releaseUrl = `https://api.github.com/repos/${repository}/releases/tags/v${version}`;
  const raw = await downloadBuffer(releaseUrl, {
    fetchFn,
    maxBytes: MAX_RELEASE_METADATA_BYTES,
    timeoutMs: CHECKSUM_TIMEOUT_MS,
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  let release;
  try {
    release = JSON.parse(raw.toString('utf8'));
  } catch {
    throw codedError('release_metadata_invalid', 'GitHub release metadata is not valid JSON');
  }
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const binary = assets.find((asset) => asset?.name === ASSET_NAME);
  const checksums = assets.find((asset) => asset?.name === CHECKSUMS_NAME);
  if (!binary?.url || !checksums?.url) {
    throw codedError('release_asset_missing', `release v${version} is missing ${ASSET_NAME} or ${CHECKSUMS_NAME}`);
  }
  return {
    base: releaseUrl,
    binaryUrl: binary.url,
    checksumsUrl: checksums.url,
  };
}

/**
 * Download + verify + atomically install `nero-ui.exe`.
 *
 * Never throws for expected failures: returns `{ ok: false, reason, error? }`
 * so the installer can fall back to the browser launcher.
 *
 * @param {object} options
 * @param {string} options.root Repository root.
 * @param {object} options.packageJson Parsed package.json (with `nero.ui`).
 * @param {Function} [options.fetchFn] Injectable fetch (tests).
 * @param {string} [options.githubToken] Token used for private GitHub release assets.
 * @param {string} [options.releaseBaseUrl] Mirror override.
 * @param {string} [options.binDir] Destination directory (default `<root>/bin`).
 * @param {boolean} [options.verifyOnly] Only verify an already-installed binary.
 * @param {(msg: string) => void} [options.log]
 */
async function installUiBinary({
  root,
  packageJson,
  fetchFn = globalThis.fetch,
  githubToken = '',
  releaseBaseUrl = '',
  binDir = '',
  verifyOnly = false,
  log = () => {},
} = {}) {
  if (!root) return { ok: false, reason: 'missing_root' };

  let pin;
  try {
    pin = readUiPin(packageJson);
  } catch (err) {
    return { ok: false, reason: err.code || 'ui_pin_invalid', error: err.message };
  }

  let urls;
  try {
    urls = githubToken && !releaseBaseUrl
      ? await resolveAuthenticatedReleaseUrls(pin, { fetchFn, githubToken })
      : resolveReleaseUrls(pin, { releaseBaseUrl });
  } catch (err) {
    return { ok: false, reason: err.code || 'release_url_invalid', error: err.message };
  }

  const target = path.join(binDir || path.join(root, 'bin'), ASSET_NAME);
  const assetHeaders = githubToken && !releaseBaseUrl
    ? {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/octet-stream',
        'X-GitHub-Api-Version': '2022-11-28',
      }
    : {};

  let checksums;
  try {
    const raw = await downloadBuffer(urls.checksumsUrl, {
      fetchFn,
      maxBytes: MAX_CHECKSUMS_BYTES,
      timeoutMs: CHECKSUM_TIMEOUT_MS,
      headers: assetHeaders,
    });
    checksums = parseChecksums(raw.toString('utf8'));
  } catch (err) {
    return {
      ok: false,
      reason: 'checksums_unavailable',
      error: err.code || err.message,
      url: urls.checksumsUrl,
    };
  }

  const expected = checksums.get(ASSET_NAME);
  if (!expected) {
    return { ok: false, reason: 'checksum_missing', url: urls.checksumsUrl, expectedFile: ASSET_NAME };
  }

  if (fs.existsSync(target)) {
    const actual = sha256(fs.readFileSync(target));
    if (checksumEqual(actual, expected)) {
      return { ok: true, reason: 'already_verified', path: target, sha256: actual, version: pin.version };
    }
    log(`${ASSET_NAME} exists but does not match the published checksum; re-downloading`);
  } else if (verifyOnly) {
    return { ok: false, reason: 'not_installed', path: target, version: pin.version };
  }

  let binary;
  try {
    binary = await downloadBuffer(urls.binaryUrl, { fetchFn, maxBytes: MAX_BINARY_BYTES, headers: assetHeaders });
  } catch (err) {
    return { ok: false, reason: 'download_failed', error: err.code || err.message, url: urls.binaryUrl };
  }

  const actual = sha256(binary);
  if (!checksumEqual(actual, expected)) {
    return { ok: false, reason: 'checksum_mismatch', expected, actual, url: urls.binaryUrl };
  }

  const staging = `${target}.part`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(staging, binary);
    fs.renameSync(staging, target);
  } catch (err) {
    try {
      fs.rmSync(staging, { force: true });
    } catch {
      /* ignore cleanup failure */
    }
    return { ok: false, reason: 'write_failed', error: err.message };
  }

  return { ok: true, reason: 'installed', path: target, sha256: actual, version: pin.version };
}

module.exports = {
  ASSET_NAME,
  CHECKSUMS_NAME,
  MAX_BINARY_BYTES,
  MAX_CHECKSUMS_BYTES,
  checksumEqual,
  downloadBuffer,
  installUiBinary,
  normalizeRepository,
  parseChecksums,
  readUiPin,
  resolveReleaseUrls,
  resolveAuthenticatedReleaseUrls,
  sha256,
};
