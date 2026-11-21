'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));

test('every static #id referenced by app.js exists in index.html', () => {
  const selectors = new Set();
  for (const match of app.matchAll(/\$\$?\(\s*['"]([^'"]+)['"]/g)) {
    const selector = match[1];
    const idMatch = /^#([A-Za-z][\w-]*)/.exec(selector);
    if (idMatch) selectors.add(idMatch[1]);
  }
  const missing = [...selectors].filter((id) => !ids.has(id));
  assert.deepEqual(missing, [], `missing DOM ids: ${missing.join(', ')}`);
  assert.ok(selectors.size > 40, 'expected the UI controller to reference many static ids');
});

test('index.html loads the ES-module UI and injects the session placeholder', () => {
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  assert.match(html, /window\.__NERO_SESSION__ = '__NERO_SESSION_TOKEN__';/);
  assert.match(html, /href="\/style\.css"/);
});

test('UI refreshes once when a server restart invalidates its session token', () => {
  assert.match(app, /event\.code === 4401/);
  assert.match(app, /message\.code === 'unauthorized'/);
  assert.match(app, /function recoverSession\(\)/);
  assert.match(app, /location\.reload\(\)/);
});

test('UI restores the persisted timeline after reload', () => {
  assert.match(app, /api\('\/api\/timeline\?limit=50'\)/);
  assert.match(app, /id: `timeline:\$\{row\.id\}`/);
  assert.match(app, /await loadTimeline\(\)/);
});

test('modal focus stays inside the dialog and settings expose tab semantics', () => {
  assert.match(app, /app\.inert = true/);
  assert.match(app, /event\.key === 'Tab' && activeModal/);
  assert.match(app, /returnFocus\?\.isConnected/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /aria-selected="true"/);
});

test('permission confirmation cards are modal and trap keyboard focus', () => {
  assert.match(app, /card\.setAttribute\('role', 'dialog'\)/);
  assert.match(app, /drawer\.inert = hasPending/);
  assert.match(app, /event\.key === 'Tab' && confirmation/);
  assert.match(app, /syncConfirmationModalState\(\)/);
  assert.match(app, /previous\.unlockTimer/);
});

test('UI renders API errors as text and bounds chat input', () => {
  assert.match(app, /note\.textContent = message/);
  assert.doesNotMatch(app, /innerHTML\s*=\s*`[^`]*\$\{error\.message\}/);
  assert.match(html, /id="text-input"[^>]+maxlength="32000"/);
  assert.match(app, /text\.length > MAX_UI_TEXT_LENGTH/);
});

test('settings save and memory search guard against overlapping requests', () => {
  assert.match(app, /if \(saveButton\.disabled\) return/);
  assert.match(app, /finally \{\s*saveButton\.disabled = false/);
  assert.match(app, /const loadId = \+\+ui\.memoryLoadId/);
  assert.match(app, /if \(loadId !== ui\.memoryLoadId\) return/);
});

test('public UI contains no hardcoded model IDs, ports or API keys', () => {
  const files = [
    'public/index.html',
    'public/app.js',
    'public/style.css',
    'public/audio-gate.mjs',
    'public/markdown.mjs',
    'public/worklets/pcm-capture.worklet.js',
  ];
  const forbidden = [
    /gemini-\d/i,
    /\bgpt-\d/i,
    /\bclaude-\d/i,
    /127\.0\.0\.1:\d{2,5}/,
    /AIza[0-9A-Za-z_-]{20,}/,
    /sk-[A-Za-z0-9]{20,}/,
  ];
  for (const file of files) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const pattern of forbidden) {
      assert.doesNotMatch(text, pattern, `${file} matches forbidden pattern ${pattern}`);
    }
  }
});

test('Tauri scaffold declares the minimal remote capability and app permissions', () => {
  const capability = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri', 'capabilities', 'default.json'), 'utf8'));
  assert.deepEqual(capability.windows, ['main']);
  assert.equal(capability.remote.urls.some((url) => url.startsWith('http://127.0.0.1:')), true);
  assert.ok(capability.permissions.includes('core:window:allow-start-dragging'));
  assert.ok(capability.permissions.includes('allow-nero-resize'));
  assert.ok(!capability.permissions.includes('shell:default'));
  assert.ok(!capability.permissions.includes('fs:default'));

  const permissions = fs.readFileSync(path.join(ROOT, 'src-tauri', 'permissions', 'nero.toml'), 'utf8');
  assert.match(permissions, /commands\.allow = \["nero_resize"\]/);
  assert.match(permissions, /commands\.allow = \["nero_quit"\]/);

  const rust = fs.readFileSync(path.join(ROOT, 'src-tauri', 'src', 'main.rs'), 'utf8');
  assert.match(rust, /runtime\.json/);
  assert.match(rust, /tray_command/);
  assert.doesNotMatch(rust, /127\.0\.0\.1:\d{2,5}/);
});

test('launcher starts the server and falls back to the browser when the shell is absent', () => {
  const start = fs.readFileSync(path.join(ROOT, 'launcher', 'start-nero.cmd'), 'utf8');
  assert.match(start, /node server\\index\.js/);
  assert.match(start, /bin\\nero-ui\.exe/);
  assert.match(start, /http:\/\/127\.0\.0\.1:%NERO_PORT%\//);
});
