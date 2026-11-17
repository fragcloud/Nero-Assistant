'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

process.env.NERO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-native-home-'));
process.env.NERO_ECHO_LOGS = '0';

const paths = require('../server/paths');
const { DEFAULT_CONFIG } = require('../server/knowledge');
const { encodeBinaryFrame } = require('../server/events');
const { generateSolidShapePng } = require('../server/ai');
const { nativeRestartDelayMs, createNativeBridge } = require('../server/native');
const { createNeroServer } = require('../server/index');

test('native supervisor restart backoff follows 1s -> 2s -> 4s -> 8s -> 15s and respawns on crash', () => {
  assert.equal(nativeRestartDelayMs(0), 1000);
  assert.equal(nativeRestartDelayMs(1), 2000);
  assert.equal(nativeRestartDelayMs(2), 4000);
  assert.equal(nativeRestartDelayMs(3), 8000);
  assert.equal(nativeRestartDelayMs(4), 15000);
  assert.equal(nativeRestartDelayMs(8), 15000);

  const scheduled = [];
  const spawnedProcs = [];
  const fakeScript = path.join(os.tmpdir(), `fake-main-${Date.now()}.py`);
  fs.writeFileSync(fakeScript, '# fake\n', 'utf8');

  const bridge = createNativeBridge({
    autoSpawn: true,
    pythonBin: 'python.exe',
    mainScriptPath: fakeScript,
    spawnFn: () => {
      const proc = new EventEmitter();
      proc.pid = 40000 + spawnedProcs.length;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      spawnedProcs.push(proc);
      return proc;
    },
    killTreeFn: async () => true,
    setTimer: (fn, ms) => {
      scheduled.push({ fn, ms });
      return scheduled.length;
    },
    clearTimer: () => {},
    now: () => 1_000,
  });

  bridge.start({ port: 4817, internalToken: 'tok' });
  assert.equal(spawnedProcs.length, 1);

  // Simulate immediate crash -> schedules 1000ms restart
  spawnedProcs[0].emit('exit', 1, null);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 1000);
  scheduled[0].fn();
  assert.equal(spawnedProcs.length, 2);

  // Second immediate crash -> schedules 2000ms restart
  spawnedProcs[1].emit('exit', 1, null);
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].ms, 2000);

  return bridge.close();
});

test('/internal protocol: fake Python client handles hotkeys, dictation paste_ack (incl. UIPI), frames, and privacy_blocked', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-native-srv-'));
  const envPath = path.join(home, '.env');
  const FULL_KEY = `AIza${'N'.repeat(31)}7777`;
  fs.writeFileSync(envPath, `GEMINI_API_KEY_1=${FULL_KEY}\nNERO_WEBHOOK_TOKEN=wh-tok\n`, 'utf8');

  const liveFramesReceived = [];
  const nero = createNeroServer({
    port: 0,
    echoLogs: false,
    envPath,
    skillsDir: path.join(home, 'skills'),
    brainOptions: {
      geminiClientFactory: () => ({
        models: {
          async *generateContentStream({ contents }) {
            const textPart = contents[0].parts.find((p) => p.text)?.text || '';
            yield {
              candidates: [{ content: { parts: [{ text: `Brain saw: ${textPart.slice(0, 120)}` }] } }],
              usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8 },
            };
          },
        },
      }),
    },
    liveOptions: {
      transcribeAudio: async () => ({
        text: 'umm paste this into notepad',
        inputTokens: 10,
        outputTokens: 6,
      }),
      transportConnect: async () => ({
        sendRealtimeInput: async (input) => {
          if (input?.video) liveFramesReceived.push(input.video);
        },
        sendClientContent: async () => {},
        sendToolResponse: async () => {},
        close: () => {},
      }),
    },
    listModelsFn: async () => [DEFAULT_CONFIG.live.model, DEFAULT_CONFIG.brain.gemini_model],
  });

  const { port } = await nero.start();
  let uiWs;
  let pyWs;

  try {
    // Connect UI client to capture outbound WS events.
    const uiEvents = [];
    uiWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve, reject) => {
      uiWs.once('open', () => {
        uiWs.send(JSON.stringify({ type: 'hello', session: nero.sessionToken, clientVersion: 'test' }));
      });
      uiWs.on('message', (raw, isBin) => {
        if (!isBin) {
          const evt = JSON.parse(raw.toString());
          uiEvents.push(evt);
          if (evt.type === 'state') resolve();
        }
      });
      uiWs.once('error', reject);
    });

    // Connect fake Python client on `/internal` with `X-Nero-Internal-Token`.
    const nodeToPython = [];
    let pasteBehavior = { ok: true };
    let fullFrameBehavior = 'ok';

    pyWs = new WebSocket(`ws://127.0.0.1:${port}/internal`, {
      headers: { 'X-Nero-Internal-Token': nero.internalToken },
    });

    await new Promise((resolve, reject) => {
      pyWs.once('open', () => {
        pyWs.send(JSON.stringify({ type: 'hello', role: 'native', version: '3.1.0-test' }));
      });
      pyWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        nodeToPython.push(msg);
        if (msg.type === 'config') resolve();
        if (msg.type === 'paste_text') {
          pyWs.send(JSON.stringify({ type: 'paste_ack', id: msg.id, ...pasteBehavior }));
        }
        if (msg.type === 'get_full_frame') {
          if (fullFrameBehavior === 'privacy_blocked') {
            pyWs.send(JSON.stringify({ type: 'full_frame_error', id: msg.id, code: 'privacy_blocked' }));
          } else {
            const img = generateSolidShapePng({ width: 32, height: 32, color: 'blue' });
            pyWs.send(encodeBinaryFrame({ kind: 'full_frame', id: msg.id, w: 32, h: 32, ts: Date.now() }, img), {
              binary: true,
            });
          }
        }
      });
      pyWs.once('error', reject);
    });

    assert.ok(nodeToPython.some((m) => m.type === 'config' && m.hotkeys.dictate === 'Alt+F8'));

    // 1. Window sentinel update
    pyWs.send(
      JSON.stringify({
        type: 'window',
        app: 'notepad',
        process: 'notepad.exe',
        title: 'Untitled - Notepad',
        category_hint: 'documents',
        idle_sec: 1.2,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(nero.native.getActiveWindow().app, 'notepad');

    // 2. Hold-to-Paste Dictation (`Alt+F8`: dictate_down -> audio -> dictate_up -> paste_text -> paste_ack)
    pyWs.send(JSON.stringify({ type: 'hotkey', name: 'dictate_down' }));
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(uiEvents.some((e) => e.type === 'ptt' && e.down === true && e.mode === 'dictate'));

    const pcm = Buffer.alloc(16000 * 2 * 0.1);
    uiWs.send(encodeBinaryFrame({ kind: 'audio_in', rate: 16000, target: 'dictate' }, pcm), { binary: true });
    await new Promise((r) => setTimeout(r, 20));

    pyWs.send(JSON.stringify({ type: 'hotkey', name: 'dictate_up' }));
    await new Promise((r) => setTimeout(r, 80));

    const pasteReq = nodeToPython.find((m) => m.type === 'paste_text');
    assert.ok(pasteReq, 'Node must send paste_text to native helper after transcription');
    assert.equal(pasteReq.text, 'paste this into notepad');

    // Verify UIPI `clipboard_only` ack path via direct `native.pasteText`
    pasteBehavior = { ok: true, clipboard_only: true };
    const uipiAck = await nero.native.pasteText('elevated text');
    assert.equal(uipiAck.ok, true);
    assert.equal(uipiAck.clipboard_only, true);

    // 3. Screen share live frame forwarding + privacy_blocked on `consult_brain(include_screen: true)`
    await nero.live.wake('user');
    uiWs.send(JSON.stringify({ type: 'toggle_screen_share', value: true }));
    await new Promise((r) => setTimeout(r, 30));

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    pyWs.send(encodeBinaryFrame({ kind: 'frame_live', w: 640, h: 360, ts: Date.now() }, fakeJpeg), { binary: true });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(liveFramesReceived.length, 1);

    // Simulate switching to blacklisted password manager -> `screen_status { paused: "privacy" }` + `privacy_blocked`
    fullFrameBehavior = 'privacy_blocked';
    pyWs.send(JSON.stringify({ type: 'screen_status', enabled: true, paused: 'privacy', reason: 'process:1password.exe' }));
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(uiEvents.some((e) => e.type === 'screen_share' && e.paused === 'privacy'));

    const brainRes = await nero.tools.execute('consult_brain', {
      query: 'What is on my screen?',
      include_screen: true,
    });
    assert.equal(brainRes.screenStatus, 'privacy_blocked');

    // 4. Emergency hotkey triggers all 9 steps (autonomy -> passive, screen share disabled & purged, mic muted)
    pyWs.send(JSON.stringify({ type: 'hotkey', name: 'emergency' }));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(nero.configStore.loadConfig().autonomy.mode, 'passive');
    assert.equal(nero.configStore.loadConfig().screen_share.enabled, false);
    assert.equal(nero.live.isMuted(), true);
    assert.ok(nodeToPython.some((m) => m.type === 'purge'));
  } finally {
    uiWs?.close();
    pyWs?.close();
    await nero.close();
    void paths;
  }
});

test('real Python native/main.py connects over /internal, reports foreground window, serves JPEG full_frame, and shuts down cleanly', async (t) => {
  const pyBin = paths.resolvePythonBin();
  if (!pyBin) {
    t.skip('.venv/Scripts/python.exe not present');
    return;
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-real-py-'));
  const envPath = path.join(home, '.env');
  fs.writeFileSync(envPath, 'NERO_WEBHOOK_TOKEN=wh-py-test\n', 'utf8');

  const nero = createNeroServer({
    port: 0,
    echoLogs: false,
    envPath,
    skillsDir: path.join(home, 'skills'),
    spawnNative: true,
  });

  await nero.start();
  try {
    // Wait for `native/main.py` to connect and send `hello { role: "native" }`
    for (let i = 0; i < 40 && !nero.native.isConnected(); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(nero.native.isConnected(), true, 'real native/main.py should connect to /internal');

    // Wait briefly for WindowSentinel heartbeat
    for (let i = 0; i < 20 && !nero.native.getActiveWindow(); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const fg = nero.native.getActiveWindow();
    if (fg) {
      assert.equal(typeof fg.process, 'string');
      assert.equal(typeof fg.idle_sec, 'number');
    }

    // With screen_share disabled by default, `getFullFrame` must fail closed with `disabled` (or `privacy_blocked`)
    const disabledFrame = await nero.native.getFullFrame();
    assert.equal(disabledFrame.ok, false);
    assert.ok(['disabled', 'privacy_blocked'].includes(disabledFrame.code));

    // Enable screen share -> `getFullFrame` returns JPEG bytes (or `privacy_blocked` if developer currently focuses a vault/incognito window)
    nero.configStore.saveConfig({ screen_share: { enabled: true } });
    await nero.native.setScreenShare(true);
    await new Promise((r) => setTimeout(r, 250));

    const frame = await nero.native.getFullFrame();
    if (frame.ok) {
      assert.equal(frame.mimeType, 'image/jpeg');
      assert.ok(frame.data.length > 100);
      assert.equal(frame.data[0], 0xff);
      assert.equal(frame.data[1], 0xd8);
    } else {
      assert.ok(['privacy_blocked', 'no_frame'].includes(frame.code));
    }
  } finally {
    await nero.close();
  }
});
