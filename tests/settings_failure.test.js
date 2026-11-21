'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NERO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-settings-failure-'));
process.env.NERO_ECHO_LOGS = '0';

const knowledge = require('../server/knowledge');
const { openDatabase } = require('../server/db');
const { createNeroServer } = require('../server/index');

function request({ port, token, body }) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/settings',
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'X-Nero-Session': token,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data) }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

test('settings rolls config back when a native side effect fails', async () => {
  const configPath = path.join(process.env.NERO_HOME, 'config.json');
  const store = knowledge.createConfigStore({ configPath, templatePath: null });
  const db = openDatabase(':memory:');
  const nativeBridge = {
    on: () => () => {},
    start: () => false,
    close: async () => {},
    syncConfig: () => {},
    isScreenShareEnabled: () => false,
    getScreenShareState: () => ({ enabled: false, streaming: false, paused: null }),
    getActiveWindow: () => null,
    purge: () => {},
    emergencyReset: async () => {},
    async setScreenShare(enabled) {
      if (enabled) throw new Error('native unavailable');
      return { ok: true, enabled: false };
    },
  };
  const nero = createNeroServer({
    port: 0,
    db,
    configStore: store,
    nativeBridge,
    startBackgroundJobs: false,
    echoLogs: false,
  });

  try {
    const started = await nero.start();
    const response = await request({
      port: started.port,
      token: nero.sessionToken,
      body: { config: { screen_share: { enabled: true } } },
    });

    assert.equal(response.status, 500);
    assert.equal(response.json.error, 'native unavailable');
    assert.equal(store.loadConfig().screen_share.enabled, false);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).screen_share.enabled, false);
  } finally {
    await nero.close();
  }
});
