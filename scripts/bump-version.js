'use strict';

/**
 * Bump every release-visible version in lockstep (Session 5 §3.4).
 *
 *   node scripts/bump-version.js 3.2.0
 *   node scripts/bump-version.js 3.2.0 --dry-run
 *
 * Updates package.json (`version` + `nero.ui.version`), src-tauri/tauri.conf.json
 * and src-tauri/Cargo.toml. Add a CHANGELOG.md entry and commit the result.
 */

const path = require('node:path');
const { bumpVersion } = require('./lib/version');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const version = args.find((arg) => !arg.startsWith('-'));
const dryRun = args.includes('--dry-run');

if (!version) {
  console.error('usage: node scripts/bump-version.js <semver> [--dry-run]');
  process.exit(1);
}

try {
  const result = bumpVersion({ root: ROOT, version, dryRun });
  console.log(`${dryRun ? 'would update' : 'updated'} ${result.files.length} files to ${result.version}:`);
  for (const file of result.files) console.log(`  ${file}`);
  if (!dryRun) {
    console.log('Next: add a CHANGELOG.md entry, run `npm test`, then commit and tag v' + result.version + '.');
  }
} catch (err) {
  console.error(`bump-version failed: ${err.message}`);
  process.exit(1);
}