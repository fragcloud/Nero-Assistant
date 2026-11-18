'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');

process.env.NERO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-ui-serve-'));
process.env.NERO_ECHO_LOGS = '0';

const paths = require('../server/paths');
const { createNeroServer } = require('../server/index');

let nero;
let base;

before(async () => {
  fs.mkdirSync(paths.NERO_HOME, { recursive: true });
  fs.writeFileSync(paths.ENV_PATH, 'NERO_WEBHOOK_TOKEN=serve-test\n', 'utf8');
  nero = createNeroServer({ port: 0, echoLogs: false, listModelsFn: async () => [] });
  const started = await nero.start();
  base = `http://127.0.0.1:${started.port}`;
});

after(async () => {
  await nero.close();
});

test('serves the floating UI with the real session token injected', async () => {
  const response = await fetch(`${base}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const html = await response.text();
  assert.ok(!html.includes("'__NERO_SESSION_TOKEN__'"), 'placeholder must be replaced');
  assert.ok(html.includes(`window.__NERO_SESSION__ = '${nero.sessionToken}'`), 'variable name preserved and token injected');
  assert.ok(html.includes(nero.sessionToken), 'session token injected');
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  assert.match(html, /id="confirm-layer"/);
  assert.match(html, /id="onboarding"/);
});

test('serves the ES-module UI, markdown and audio worklet with JavaScript MIME types', async () => {
  for (const file of ['/app.js', '/markdown.mjs', '/audio-gate.mjs', '/worklets/pcm-capture.worklet.js']) {
    const response = await fetch(`${base}${file}`);
    assert.equal(response.status, 200, file);
    assert.match(response.headers.get('content-type'), /javascript/, file);
    const text = await response.text();
    assert.ok(text.length > 100, file);
  }
});

test('onboarding mode with zero keys is advertised to the UI', async () => {
  const response = await fetch(`${base}/api/settings`, { headers: { 'X-Nero-Session': nero.sessionToken } });
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.mode, 'onboarding');
  assert.equal(json.runtime.state, 'idle');
  assert.equal(json.config.screen_share.enabled, false);
  assert.equal(json.config.privacy.store_window_titles, false);
  assert.equal(json.config.privacy.redact_sensitive_context, true);
});
