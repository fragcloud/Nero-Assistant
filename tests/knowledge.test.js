'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const knowledge = require('../server/knowledge');

function tempConfigPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-config-'));
  return path.join(dir, 'config.json');
}

test('deepMerge keeps user values and preserves unknown keys', () => {
  const merged = knowledge.deepMerge(
    { server: { port: 4817 }, live: { voice: 'Achernar' } },
    { server: { port: 5000 }, myPlugin: { flag: true } },
  );
  assert.equal(merged.server.port, 5000);
  assert.equal(merged.live.voice, 'Achernar');
  assert.deepEqual(merged.myPlugin, { flag: true });
});

test('loadConfig seeds defaults, writes the file and keeps unknown keys on reload', () => {
  const configPath = tempConfigPath();
  fs.writeFileSync(configPath, JSON.stringify({ config_version: 1, server: { port: 5001 }, extraSection: { keep: 'me' } }));

  const store = knowledge.createConfigStore({ configPath, templatePath: null });
  const config = store.loadConfig();

  assert.equal(config.server.port, 5001);
  assert.equal(config.live.listen_mode, 'ptt');
  assert.deepEqual(config.extraSection, { keep: 'me' });

  const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(onDisk.live.idle_hibernate_ms, 90000);
  assert.deepEqual(onDisk.extraSection, { keep: 'me' });
});

test('loadConfig repairs invalid known values and removes secret-looking unknown keys', () => {
  const configPath = tempConfigPath();
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      config_version: 1,
      server: { port: 'oops' },
      autonomy: { mode: 'anything' },
      GEMINI_API_KEY_1: 'fake-secret',
      integration: { githubTokenBackup: 'fake-token', keep: 'safe' },
    }),
  );

  const store = knowledge.createConfigStore({ configPath, templatePath: null });
  const config = store.loadConfig();

  assert.equal(config.server.port, 4817);
  assert.equal(config.autonomy.mode, 'assisted');
  assert.equal(config.GEMINI_API_KEY_1, undefined);
  assert.deepEqual(config.integration, { keep: 'safe' });
  assert.deepEqual(store.validateConfig(config), []);
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).GEMINI_API_KEY_1, undefined);
});

test('saveConfig validates ranges and enums', () => {
  const configPath = tempConfigPath();
  const store = knowledge.createConfigStore({ configPath, templatePath: null });
  store.loadConfig();

  const invalidPatches = [
    { screen_share: { local_fps: 0 } },
    { screen_share: { local_fps: 16 } },
    { screen_share: { live_max_fps: 3 } },
    { audio: { mic_sensitivity: 0.5 } },
    { server: { port: 80 } },
    { brain: { routing: 'smart' } },
    { live: { listen_mode: 'always' } },
    { autonomy: { mode: 'god' } },
    { live: { silent_mode: 'yes' } },
  ];

  for (const patch of invalidPatches) {
    assert.throws(() => store.saveConfig(patch), /invalid config/, JSON.stringify(patch));
  }

  const saved = store.saveConfig({ screen_share: { local_fps: 8 }, brain: { routing: 'auto' } });
  assert.equal(saved.screen_share.local_fps, 8);
  assert.equal(saved.brain.routing, 'auto');
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).screen_share.local_fps, 8);
});

test('saveConfig rejects secrets and emits config_changed', () => {
  const configPath = tempConfigPath();
  const events = [];
  const store = knowledge.createConfigStore({ configPath, templatePath: null, emit: (type, payload) => events.push([type, payload]) });
  store.loadConfig();

  assert.throws(() => store.saveConfig({ server: { api_key: 'oops' } }), /secrets are not allowed/);
  assert.throws(() => store.saveConfig({ GEMINI_API_KEY_1: 'oops' }), /secrets are not allowed/);
  assert.throws(() => store.saveConfig({ integration: { githubTokenBackup: 'oops' } }), /secrets are not allowed/);

  store.saveConfig({ live: { voice: 'Puck' } });
  assert.deepEqual(events.at(-1), ['config_changed', { keys: ['live'] }]);
});

test('timezone auto resolves through Intl', () => {
  const configPath = tempConfigPath();
  const store = knowledge.createConfigStore({ configPath, templatePath: null });
  const config = store.loadConfig();
  const resolved = knowledge.resolveTimezone(config);
  assert.ok(resolved);
  assert.notEqual(resolved, 'auto');
  assert.equal(knowledge.resolveTimezone({ owner: { timezone: 'Asia/Jakarta' } }), 'Asia/Jakarta');
});

test('config migrations bump an old config_version without losing data', () => {
  const migrated = knowledge.migrateConfig({ config_version: 0, custom: 1 });
  assert.equal(migrated.config_version, knowledge.CURRENT_CONFIG_VERSION);
  assert.equal(migrated.custom, 1);
});
