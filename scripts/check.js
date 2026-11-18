'use strict';

/**
 * `node --check` every JS/MJS file in server/, scripts/, public/ and tests/.
 *
 * Files served as browser ES modules (`public/app.js`,
 * `public/worklets/*.js`) carry top-level `import` statements. Node parses a
 * `.js` file as CommonJS, so those are syntax-checked through a temporary
 * `.mjs` copy while still reporting the original filename.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['server', 'scripts', 'public', 'tests'];
const SKIP = new Set(['node_modules', '.venv', '.git', 'data', 'logs', 'bin', 'src-tauri']);
const MODULE_RE = /^\s*(?:import|export)\s/m;

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) files.push(full);
  }
  return files;
}

const targets = DIRS.flatMap((dir) => {
  const full = path.join(ROOT, dir);
  return fs.existsSync(full) ? walk(full) : [];
});

let failures = 0;
for (const file of targets) {
  let checkTarget = file;
  let temporary = null;
  try {
    if (file.endsWith('.js') && MODULE_RE.test(fs.readFileSync(file, 'utf8'))) {
      temporary = path.join(os.tmpdir(), `nero-check-${process.pid}-${path.basename(file, '.js')}.mjs`);
      fs.copyFileSync(file, temporary);
      checkTarget = temporary;
    }
  } catch (err) {
    failures += 1;
    console.error(`FAIL ${path.relative(ROOT, file)}`);
    console.error(err.message);
    continue;
  }

  const result = spawnSync(process.execPath, ['--check', checkTarget], { encoding: 'utf8' });
  if (temporary) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      /* ignore */
    }
  }
  if (result.status !== 0) {
    failures += 1;
    console.error(`FAIL ${path.relative(ROOT, file)}`);
    console.error(result.stderr.trim());
  }
}

console.log(`node --check: ${targets.length - failures}/${targets.length} OK`);
if (failures > 0) process.exit(1);
