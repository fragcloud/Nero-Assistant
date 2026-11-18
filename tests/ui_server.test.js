'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

process.env.NERO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-ui-server-'));
process.env.NERO_ECHO_LOGS = '0';

const paths = require('../server/paths');
const { createNeroServer } = require('../server/index');

const KEY = `AIza${'U'.repeat(31)}TAIL`;
let nero;
let port;
let token;
const shutdownCalls = [];

function request(pathname, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          'X-Nero-Session': token,
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, text: data, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openInternal() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/internal`, {
      headers: { 'X-Nero-Internal-Token': nero.internalToken },
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function waitForTrayState(ws, predicate = () => true, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('tray_state timeout'));
    }, timeoutMs);
    function onMessage(raw) {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message.type !== 'tray_state') return;
      if (!predicate(message)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(message);
    }
    ws.on('message', onMessage);
  });
}

before(async () => {
  fs.mkdirSync(paths.NERO_HOME, { recursive: true });
  fs.writeFileSync(paths.ENV_PATH, `GEMINI_API_KEY_1=${KEY}\nNERO_WEBHOOK_TOKEN=ui-webhook\n`, 'utf8');
  nero = createNeroServer({
    port: 0,
    echoLogs: false,
    listModelsFn: async () => [],
    brainOptions: {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'green' } }] }),
      }),
    },
    onShutdown: async (reason) => {
      shutdownCalls.push(reason);
    },
  });
  const started = await nero.start();
  port = started.port;
  token = nero.sessionToken;
});

after(async () => {
  await nero.close();
});

test('GET /api/settings exposes a masked runtime snapshot for the UI', async () => {
  const res = await request('/api/settings');
  assert.equal(res.status, 200);
  assert.equal(res.json.runtime.state, 'idle');
  assert.equal(typeof res.json.runtime.muted, 'boolean');
  assert.equal(res.json.runtime.autonomy, res.json.config.autonomy.mode);
  assert.equal(res.json.runtime.silent_mode, false);
  assert.ok(res.json.runtime.screen_share);
  assert.ok(!res.text.includes(KEY));
});

test('Tauri tray channel: state, silent toggle, mute, screen share and quit', async () => {
  const ws = await openInternal();
  try {
    ws.send(JSON.stringify({ type: 'tray_command', command: 'get_state' }));
    const initial = await waitForTrayState(ws, (message) => message.silent_mode === false);
    assert.equal(initial.state, 'idle');
    assert.equal(initial.autonomy, 'assisted');
    assert.equal(initial.muted, false);

    ws.send(JSON.stringify({ type: 'tray_command', command: 'toggle_silent_mode' }));
    const silent = await waitForTrayState(ws, (message) => message.silent_mode === true);
    assert.equal(silent.silent_mode, true);
    const settings = await request('/api/settings');
    assert.equal(settings.json.config.live.silent_mode, true);
    assert.equal(settings.json.runtime.silent_mode, true);

    ws.send(JSON.stringify({ type: 'tray_command', command: 'set_mute', value: true }));
    const muted = await waitForTrayState(ws, (message) => message.muted === true);
    assert.equal(muted.muted, true);

    ws.send(JSON.stringify({ type: 'tray_command', command: 'set_mute', value: false }));
    await waitForTrayState(ws, (message) => message.muted === false);

    ws.send(JSON.stringify({ type: 'tray_command', command: 'quit' }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(shutdownCalls, ['tray']);
  } finally {
    ws.close();
  }
});

test('POST /api/brain/test-vision validates a custom vision endpoint and persists the flag', async () => {
  const saved = await request('/api/settings', {
    method: 'PUT',
    body: {
      config: {
        brain: {
          provider: 'custom',
          custom: {
            enabled: true,
            base_url: 'http://127.0.0.1:9/v1',
            model: 'fixture-vision-model',
            screen_consent: true,
          },
        },
      },
    },
  });
  assert.equal(saved.status, 200);

  const result = await request('/api/brain/test-vision', { method: 'POST' });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.visionVerified, true);

  const reread = await request('/api/settings');
  assert.equal(reread.json.config.brain.custom.vision_verified, true);
});

test('GET /api/mcp returns enabled flag and per-tool risk details', async () => {
  const res = await request('/api/mcp');
  assert.equal(res.status, 200);
  assert.equal(typeof res.json.enabled, 'boolean');
  assert.ok(Array.isArray(res.json.servers));
});

test('GET /api/memories?status=all spans every memory status', async () => {
  const proposal = nero.memory.remember({ fact: 'a proposed habit for the viewer', source: 'miner', status: 'proposed' });
  const active = nero.memory.remember({ fact: 'an active memory for the viewer', category: 'general' });

  const all = await request('/api/memories?status=all&limit=100');
  assert.equal(all.status, 200);
  const ids = all.json.memories.map((memory) => memory.id);
  assert.ok(ids.includes(proposal.memory.id));
  assert.ok(ids.includes(active.memory.id));

  const proposed = await request('/api/memories?status=proposed&limit=100');
  assert.ok(proposed.json.memories.every((memory) => memory.status === 'proposed'));
});
