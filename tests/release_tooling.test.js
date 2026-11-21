'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  checksumEqual,
  installUiBinary,
  normalizeRepository,
  parseChecksums,
  readUiPin,
  resolveReleaseUrls,
  sha256,
} = require('../scripts/lib/ui-binary');
const { bumpVersion, checkVersions, compareVersions, parseVersion, readVersions } = require('../scripts/lib/version');
const { isPlaceholder, scanText } = require('../scripts/secret-scan');

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-release-tools-'));
  fs.mkdirSync(path.join(root, 'src-tauri'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'nero',
        version: '3.1.0',
        repository: { type: 'git', url: 'https://github.com/fragcloud/Nero-Assistant.git' },
        nero: { ui: { version: '3.1.0', repository: 'fragcloud/Nero-Assistant' } },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'src-tauri', 'tauri.conf.json'),
    `${JSON.stringify({ productName: 'NERO', version: '3.1.0' }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'src-tauri', 'Cargo.toml'),
    '[package]\nname = "nero-ui"\nversion = "3.1.0"\nedition = "2021"\n\n[dependencies]\nserde = "1"\n',
    'utf8',
  );
  return root;
}

function fakeFetch(routes) {
  return async (url) => {
    const route = routes[String(url)];
    if (!route) return { ok: false, status: 404, headers: { get: () => null } };
    if (typeof route === 'function') return route();
    const body = Buffer.isBuffer(route) ? route : Buffer.from(route);
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(body.length) : null) },
      async arrayBuffer() {
        return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      },
    };
  };
}

test('readUiPin: prefers nero.ui, normalizes repositories, rejects bad pins', () => {
  assert.deepEqual(readUiPin({ version: '3.1.0', nero: { ui: { version: '3.1.0', repository: 'o/r' } } }), {
    version: '3.1.0',
    repository: 'o/r',
  });
  assert.equal(normalizeRepository('https://github.com/o/r.git'), 'o/r');
  assert.equal(normalizeRepository('git@github.com:o/r.git'), 'o/r');
  assert.equal(normalizeRepository('o/r'), 'o/r');
  assert.equal(normalizeRepository('https://gitlab.com/o/r'), 'o/r');

  assert.throws(
    () => readUiPin({ nero: { ui: { version: 'nope', repository: 'o/r' } } }),
    (err) => err.code === 'ui_version_invalid',
  );
  assert.throws(
    () => readUiPin({ version: '1.0.0', nero: { ui: { repository: 'not a repo' } } }),
    (err) => err.code === 'ui_repository_invalid',
  );
});

test('parseChecksums handles sha256sum formats, comments and paths; checksumEqual is case-insensitive', () => {
  const hash = 'a'.repeat(64);
  const table = parseChecksums([`${hash}  nero-ui.exe`, `# comment`, `bad line`, `${'b'.repeat(64)} *dist/other.exe`].join('\n'));
  assert.equal(table.get('nero-ui.exe'), hash);
  assert.equal(table.get('other.exe'), 'b'.repeat(64));

  assert.equal(checksumEqual(hash.toUpperCase(), hash), true);
  assert.equal(checksumEqual(hash, 'c'.repeat(64)), false);
  assert.equal(checksumEqual('', ''), false);
});

test('resolveReleaseUrls builds GitHub asset URLs and rejects insecure hosts', () => {
  const urls = resolveReleaseUrls({ version: '3.1.0', repository: 'o/r' });
  assert.equal(urls.binaryUrl, 'https://github.com/o/r/releases/download/v3.1.0/nero-ui.exe');
  assert.equal(urls.checksumsUrl, 'https://github.com/o/r/releases/download/v3.1.0/SHA256SUMS');

  const local = resolveReleaseUrls({ version: '3.1.0', repository: 'o/r' }, { releaseBaseUrl: 'http://127.0.0.1:9/assets/' });
  assert.equal(local.binaryUrl, 'http://127.0.0.1:9/assets/nero-ui.exe');

  assert.throws(
    () => resolveReleaseUrls({ version: '3.1.0', repository: 'o/r' }, { releaseBaseUrl: 'http://evil.example/files' }),
    (err) => err.code === 'release_url_insecure',
  );
});

test('installer bootstraps before loading npm modules and preserves the bundled SQLite prebuild flag', () => {
  const setup = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'setup.js'), 'utf8');
  const header = setup.split('function ensureWebhookToken')[0];
  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8'));

  assert.doesNotMatch(header, /require\(['"]dotenv['"]\)/);
  assert.match(setup, /const npmOk = installNodeDeps\(\);[\s\S]*ensureWebhookToken\(\)/);
  assert.doesNotMatch(setup, /node_modules present, skipping npm install/);
  assert.equal(lock.packages['node_modules/better-sqlite3'].gypfile, false);
});

test('installUiBinary installs only verified bytes, is idempotent, and never touches a bad existing file', async () => {
  const root = makeRoot();
  const binary = Buffer.from('MZ fake nero shell');
  const checksum = sha256(binary);
  const urls = resolveReleaseUrls({ version: '3.1.0', repository: 'fragcloud/Nero-Assistant' });
  const okFetch = fakeFetch({
    [urls.checksumsUrl]: `${checksum}  nero-ui.exe\n`,
    [urls.binaryUrl]: binary,
  });

  const first = await installUiBinary({ root, packageJson: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')), fetchFn: okFetch });
  assert.equal(first.ok, true);
  assert.equal(first.reason, 'installed');
  assert.equal(sha256(fs.readFileSync(first.path)), checksum);

  const second = await installUiBinary({ root, packageJson: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')), fetchFn: okFetch });
  assert.equal(second.ok, true);
  assert.equal(second.reason, 'already_verified');

  const mismatchRoot = makeRoot();
  const target = path.join(mismatchRoot, 'bin', 'nero-ui.exe');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'existing-but-wrong', 'utf8');
  const badFetch = fakeFetch({
    [urls.checksumsUrl]: `${checksum}  nero-ui.exe\n`,
    [urls.binaryUrl]: Buffer.from('tampered payload'),
  });
  const mismatch = await installUiBinary({
    root: mismatchRoot,
    packageJson: JSON.parse(fs.readFileSync(path.join(mismatchRoot, 'package.json'), 'utf8')),
    fetchFn: badFetch,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'checksum_mismatch');
  assert.equal(fs.readFileSync(target, 'utf8'), 'existing-but-wrong', 'an unverified download must not replace a file');
  assert.equal(fs.existsSync(`${target}.part`), false);
});

test('installUiBinary uses authenticated GitHub API asset URLs for private releases', async () => {
  const root = makeRoot();
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const binary = Buffer.from('MZ private release shell');
  const checksum = sha256(binary);
  const releaseUrl = 'https://api.github.com/repos/fragcloud/Nero-Assistant/releases/tags/v3.1.0';
  const checksumsUrl = 'https://api.github.com/repos/fragcloud/Nero-Assistant/releases/assets/101';
  const binaryUrl = 'https://api.github.com/repos/fragcloud/Nero-Assistant/releases/assets/102';
  const requests = [];
  const fetchFn = async (url, options = {}) => {
    requests.push({ url: String(url), headers: options.headers || {} });
    const routes = {
      [releaseUrl]: JSON.stringify({
        assets: [
          { name: 'SHA256SUMS', url: checksumsUrl },
          { name: 'nero-ui.exe', url: binaryUrl },
        ],
      }),
      [checksumsUrl]: `${checksum}  nero-ui.exe\n`,
      [binaryUrl]: binary,
    };
    const route = routes[String(url)];
    if (route === undefined) return { ok: false, status: 404, headers: { get: () => null } };
    const body = Buffer.isBuffer(route) ? route : Buffer.from(route);
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(body.length) : null) },
      async arrayBuffer() {
        return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      },
    };
  };

  const result = await installUiBinary({ root, packageJson, fetchFn, githubToken: 'test-token' });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'installed');
  assert.deepEqual(requests.map((request) => request.url), [releaseUrl, checksumsUrl, binaryUrl]);
  assert.equal(requests[0].headers.Accept, 'application/vnd.github+json');
  assert.equal(requests[1].headers.Accept, 'application/octet-stream');
  assert.equal(requests[2].headers.Accept, 'application/octet-stream');
  assert.equal(requests.every((request) => request.headers.Authorization === 'Bearer test-token'), true);
  assert.equal(sha256(fs.readFileSync(result.path)), checksum);
});

test('installUiBinary reports offline, missing checksum and verify-only failures without throwing', async () => {
  const root = makeRoot();
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const urls = resolveReleaseUrls({ version: '3.1.0', repository: 'fragcloud/Nero-Assistant' });

  const offline = await installUiBinary({
    root,
    packageJson,
    fetchFn: async () => {
      throw Object.assign(new Error('offline'), { code: 'ENOTFOUND' });
    },
  });
  assert.deepEqual([offline.ok, offline.reason], [false, 'checksums_unavailable']);

  const missing = await installUiBinary({
    root,
    packageJson,
    fetchFn: fakeFetch({ [urls.checksumsUrl]: `${'a'.repeat(64)}  something-else.exe\n` }),
  });
  assert.deepEqual([missing.ok, missing.reason], [false, 'checksum_missing']);

  const verifyOnly = await installUiBinary({
    root,
    packageJson,
    fetchFn: fakeFetch({ [urls.checksumsUrl]: `${'a'.repeat(64)}  nero-ui.exe\n` }),
    verifyOnly: true,
  });
  assert.deepEqual([verifyOnly.ok, verifyOnly.reason], [false, 'not_installed']);
});

test('version helpers parse, compare and bump every release file', () => {
  assert.equal(parseVersion('3.1.0').major, 3);
  assert.equal(parseVersion('v3.1.0'), null);
  assert.equal(compareVersions('3.1.0', '3.2.0'), -1);
  assert.equal(compareVersions('3.1.0', '3.1.0'), 0);
  assert.equal(compareVersions('3.1.0', '3.1.0-rc.1'), 1);

  const root = makeRoot();
  assert.deepEqual(readVersions({ root }), { package: '3.1.0', uiPin: '3.1.0', tauri: '3.1.0', cargo: '3.1.0' });

  const dry = bumpVersion({ root, version: '3.2.0', dryRun: true });
  assert.deepEqual(dry.files, ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml']);
  assert.equal(readVersions({ root }).package, '3.1.0', 'dry run must not write');

  bumpVersion({ root, version: '3.2.0' });
  const versions = readVersions({ root });
  assert.deepEqual(versions, { package: '3.2.0', uiPin: '3.2.0', tauri: '3.2.0', cargo: '3.2.0' });
  assert.equal(checkVersions({ root, expected: '3.2.0' }).ok, true);
  assert.equal(checkVersions({ root, expected: '3.1.0' }).mismatches.length, 4);
  assert.match(fs.readFileSync(path.join(root, 'src-tauri', 'Cargo.toml'), 'utf8'), /serde = "1"/);

  assert.throws(() => bumpVersion({ root, version: 'banana' }), /invalid semver/);
});

test('secret scan flags live-looking keys and real home paths but allows fixtures and placeholders', () => {
  const liveGemini = 'AIza0123456789abcdefghijABCDEFGHIJKLMNO';
  const liveGeminiAuth = `AQ.${'Ab8RN6JmMNhw88QOyGOYQqWcvLIK0Gw2Cf2qTWImPVQnJVuvA'}`;
  assert.equal(scanText(`key: ${liveGemini}`, 'server/example.js').length, 1);
  assert.equal(scanText(`key: ${liveGeminiAuth}`, 'server/example.js')[0].pattern, 'gemini_auth_key');
  assert.equal(scanText(`key: AIza${'S'.repeat(35)}`, 'server/example.js').length, 0);
  assert.equal(scanText(`key: ${liveGemini}`, 'tests/example.test.js').length, 0, 'test fixtures are exempt from key patterns');
  assert.equal(scanText(`key: ${liveGemini}`, 'tests/example.test.js', { includeFixtures: true }).length, 1);

  assert.equal(scanText('token sk-proj-Ab3Kd9Lm2Np7Qr4St8Uv1Wx5', 'server/x.js').length, 1);
  assert.equal(scanText(`token sk-proj-${'a'.repeat(28)}`, 'server/x.js').length, 0, 'repeated-character bodies are fixtures');

  assert.equal(scanText('C:\\Users\\realperson\\Documents', 'server/x.js').length, 1);
  assert.equal(scanText('C:\\Users\\alice\\Documents', 'tests/x.test.js').length, 0);
  assert.equal(scanText('C:\\Users\\<you>\\Documents', 'docs/x.md').length, 0);

  assert.equal(isPlaceholder(`AIza${'S'.repeat(35)}`), true);
  assert.equal(scanText('-----BEGIN RSA PRIVATE KEY-----', 'server/x.js').length, 1);
  assert.equal(scanText('nothing secret here', 'README.md').length, 0);
});
