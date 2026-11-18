'use strict';

/**
 * Version bump helper (Session 5 §3.4).
 *
 * Keeps the three release-visible versions in sync:
 *   - package.json      `version` + `nero.ui.version` (pin used by setup.js)
 *   - src-tauri/tauri.conf.json `version`
 *   - src-tauri/Cargo.toml      `[package] version`
 *
 * Pure read/compare helpers are exported for tests; `bumpVersion()` is the
 * only function that writes files (and supports `dryRun`).
 */

const fs = require('node:fs');
const path = require('node:path');

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const CARGO_VERSION_RE = /(\[package\][\s\S]*?\nversion\s*=\s*")([^"]+)(")/;

function parseVersion(value) {
  const match = SEMVER_RE.exec(String(value ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || null,
    build: match[5] || null,
  };
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new Error('compareVersions requires two semver strings');
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (ap === bp) return 0;
  if (ap === null) return 1;
  if (bp === null) return -1;
  return ap < bp ? -1 : ap > bp ? 1 : 0;
}

function filePaths(root) {
  return {
    packageJson: path.join(root, 'package.json'),
    tauriConf: path.join(root, 'src-tauri', 'tauri.conf.json'),
    cargoToml: path.join(root, 'src-tauri', 'Cargo.toml'),
  };
}

/** Read the versions currently declared in every release file. */
function readVersions({ root }) {
  const files = filePaths(root);
  const pkg = JSON.parse(fs.readFileSync(files.packageJson, 'utf8'));
  const tauri = JSON.parse(fs.readFileSync(files.tauriConf, 'utf8'));
  const cargo = fs.readFileSync(files.cargoToml, 'utf8');
  const cargoMatch = cargo.match(CARGO_VERSION_RE);
  return {
    package: String(pkg.version || ''),
    uiPin: String(pkg.nero?.ui?.version || ''),
    tauri: String(tauri.version || ''),
    cargo: cargoMatch ? cargoMatch[2] : '',
  };
}

function checkVersions({ root, expected }) {
  const versions = readVersions({ root });
  const mismatches = Object.entries(versions)
    .filter(([, value]) => value !== expected)
    .map(([field, value]) => ({ field, value, expected }));
  return { ok: mismatches.length === 0, expected, versions, mismatches };
}

/**
 * Update every release file to `version`.
 * @returns {{version: string, files: string[], dryRun: boolean}}
 */
function bumpVersion({ root, version, dryRun = false }) {
  const clean = String(version ?? '').trim().replace(/^v/, '');
  if (!parseVersion(clean)) {
    const err = new Error(`invalid semver: ${version ?? '(missing)'}`);
    err.code = 'invalid_version';
    throw err;
  }

  const files = filePaths(root);
  const edits = [];

  const pkg = JSON.parse(fs.readFileSync(files.packageJson, 'utf8'));
  pkg.version = clean;
  if (!pkg.nero || typeof pkg.nero !== 'object') pkg.nero = {};
  if (!pkg.nero.ui || typeof pkg.nero.ui !== 'object') pkg.nero.ui = {};
  pkg.nero.ui.version = clean;
  edits.push({ file: files.packageJson, content: `${JSON.stringify(pkg, null, 2)}\n` });

  const tauri = JSON.parse(fs.readFileSync(files.tauriConf, 'utf8'));
  tauri.version = clean;
  edits.push({ file: files.tauriConf, content: `${JSON.stringify(tauri, null, 2)}\n` });

  const cargo = fs.readFileSync(files.cargoToml, 'utf8');
  if (!CARGO_VERSION_RE.test(cargo)) {
    const err = new Error('Cargo.toml has no [package] version');
    err.code = 'cargo_version_missing';
    throw err;
  }
  edits.push({ file: files.cargoToml, content: cargo.replace(CARGO_VERSION_RE, `$1${clean}$3`) });

  if (!dryRun) {
    for (const edit of edits) fs.writeFileSync(edit.file, edit.content, 'utf8');
  }

  return {
    version: clean,
    files: edits.map((edit) => path.relative(root, edit.file).replace(/\\/g, '/')),
    dryRun,
  };
}

module.exports = {
  SEMVER_RE,
  bumpVersion,
  checkVersions,
  compareVersions,
  parseVersion,
  readVersions,
};