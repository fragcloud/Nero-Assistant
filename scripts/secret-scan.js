'use strict';

/**
 * Repository secret/PII scanner (Session 5 §5).
 *
 * Scans files that are shipped with the repo for:
 *   - live-looking API keys (Gemini, OpenAI, GitHub, Slack, AWS),
 *   - PEM private keys,
 *   - absolute Windows home paths (`C:\Users\<user>`).
 *
 * Test fixtures intentionally contain placeholder keys; `isPlaceholder()`
 * treats repeated-character bodies and obvious dummy markers as safe. Files
 * under `tests/` are additionally exempt from key patterns (they are synthetic
 * by construction) unless `--include-fixtures` is passed; absolute home paths
 * are still checked everywhere. Findings are printed redacted, never in full.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SKIP_DIRS = new Set([
  '.git',
  '.venv',
  'node_modules',
  'plan',
  'bin',
  'data',
  'logs',
  'target',
  'dist',
  'coverage',
]);
const SKIP_FILES = new Set(['package-lock.json', 'npm-debug.log']);
const PLACEHOLDER_USERS = new Set([
  'alice',
  'bob',
  'user',
  'users',
  'public',
  'default',
  'default user',
  'you',
  '<user>',
  '<name>',
  '<you>',
  '%username%',
  '%userprofile%',
]);

const PATTERNS = [
  { name: 'gemini_key', regex: /AIza[0-9A-Za-z_-]{35}/g },
  { name: 'gemini_auth_key', regex: /\bAQ\.[0-9A-Za-z_-]{40,}(?![0-9A-Za-z_-])/g },
  { name: 'openai_key', regex: /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: 'github_token', regex: /gh[pousr]_[A-Za-z0-9]{36,}/g },
  { name: 'slack_token', regex: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'aws_access_key', regex: /AKIA[0-9A-Z]{16}/g },
  { name: 'private_key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: 'absolute_home_path', regex: /[A-Za-z]:\\Users\\([^\\\s"'`(),;]+)/g, pathGroup: 1 },
];

function distinctChars(text) {
  return new Set(String(text)).size;
}

/** True when a match is an obvious placeholder/fixture rather than a live secret. */
function isPlaceholder(match, { pathGroup = 0 } = {}) {
  const value = String(match || '');
  if (!value) return true;
  if (pathGroup > 0) {
    const user = value.split('\\').pop() || '';
    return PLACEHOLDER_USERS.has(user.toLowerCase());
  }
  if (/redacted/i.test(value)) return true;
  if (distinctChars(value) <= 2) return true;
  const body = value.replace(/^(?:AIza|AQ\.|sk-(?:proj-)?|gh[pousr]_|xox[baprs]-|AKIA)/, '');
  if (/test|dummy|example|fake|placeholder|sample|fixture|secret-in-query/i.test(value)) return true;
  if (/continuation|\.\.\.|…/.test(value)) return true;
  if (distinctChars(body) <= 2) return true;
  return false;
}

function redact(value) {
  const text = String(value || '');
  if (text.length <= 8) return `${text.slice(0, 2)}…`;
  return `${text.slice(0, 6)}…(${text.length} chars)`;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

const FIXTURE_PREFIXES = ['tests/', 'plan/'];

function isFixturePath(file) {
  const normalized = String(file || '').replace(/\\/g, '/');
  return FIXTURE_PREFIXES.some((prefix) => normalized.startsWith(prefix) || normalized.includes(`/${prefix}`));
}

/** Scan one text buffer and return findings. Never returns full secret values. */
function scanText(text, file = '<memory>', { includeFixtures = false } = {}) {
  const source = String(text ?? '');
  const findings = [];
  const fixture = isFixturePath(file) && !includeFixtures;
  for (const pattern of PATTERNS) {
    if (fixture && pattern.name !== 'absolute_home_path') continue;
    const regex = new RegExp(pattern.regex.source, pattern.regex.flags.includes('g') ? pattern.regex.flags : `${pattern.regex.flags}g`);
    let match;
    while ((match = regex.exec(source)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      const candidate = pattern.pathGroup ? match[pattern.pathGroup] : match[0];
      if (isPlaceholder(match[0], pattern)) continue;
      findings.push({
        file,
        line: lineOf(source, match.index),
        pattern: pattern.name,
        preview: redact(candidate),
      });
    }
  }
  return findings;
}

function isSkippedFile(file) {
  const base = path.basename(file).toLowerCase();
  if (SKIP_FILES.has(base)) return true;
  return base.endsWith('.log');
}

function walkFiles(root, { dir = root, files = [] } = {}) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
      walkFiles(root, { dir: path.join(dir, entry.name), files });
    } else if (entry.isFile()) {
      const full = path.join(dir, entry.name);
      if (!isSkippedFile(full)) files.push(full);
    }
  }
  return files;
}

/** List tracked files (preferred in a git checkout) or fall back to a directory walk. */
function listTargetFiles(root) {
  const result = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 });
  if (result.status === 0 && result.stdout && result.stdout.length > 0) {
    return result.stdout
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map((file) => path.join(root, file))
      .filter((file) => fs.existsSync(file) && !isSkippedFile(file));
  }
  return walkFiles(root);
}

function scanFiles(files, { root = process.cwd(), readFile = fs.readFileSync, includeFixtures = false } = {}) {
  const findings = [];
  for (const file of files) {
    const relative = path.relative(root, file).replace(/\\/g, '/');
    if (relative.startsWith('..')) continue;
    let text;
    try {
      text = readFile(file, 'utf8');
    } catch {
      continue;
    }
    if (typeof text !== 'string') continue;
    findings.push(...scanText(text, relative, { includeFixtures }));
  }
  return findings;
}

function formatFinding(finding) {
  return `${finding.file}:${finding.line}  ${finding.pattern}  ${finding.preview}`;
}

function main(argv = process.argv.slice(2)) {
  const root = path.resolve(__dirname, '..');
  const ignored = new Set();
  let includeFixtures = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--include-fixtures') {
      includeFixtures = true;
    } else if (argv[i] === '--ignore' && argv[i + 1]) {
      ignored.add(path.normalize(argv[i + 1]).replace(/\\/g, '/'));
      i += 1;
    }
  }
  const files = listTargetFiles(root);
  const findings = scanFiles(files, { root, includeFixtures }).filter((finding) => !ignored.has(finding.file));
  if (findings.length === 0) {
    console.log(`secret scan: ${files.length} files OK`);
    return 0;
  }
  console.error(`secret scan: ${findings.length} finding(s) in ${files.length} files`);
  for (const finding of findings) console.error(`  ${formatFinding(finding)}`);
  console.error('Remove the value (or add it to ~/.nero/.env) before publishing.');
  return 1;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  PATTERNS,
  formatFinding,
  isPlaceholder,
  listTargetFiles,
  main,
  scanFiles,
  scanText,
  walkFiles,
};
