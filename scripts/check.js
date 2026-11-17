'use strict';

/** `node --check` every JS file in server/, scripts/, public/ and tests/. */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['server', 'scripts', 'public', 'tests'];
const SKIP = new Set(['node_modules', '.venv', '.git', 'data', 'logs', 'bin']);

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

const targets = DIRS.flatMap((dir) => {
  const full = path.join(ROOT, dir);
  return fs.existsSync(full) ? walk(full) : [];
});

let failures = 0;
for (const file of targets) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failures += 1;
    console.error(`FAIL ${path.relative(ROOT, file)}`);
    console.error(result.stderr.trim());
  }
}

console.log(`node --check: ${targets.length - failures}/${targets.length} OK`);
if (failures > 0) process.exit(1);