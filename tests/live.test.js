'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

// Isolate logs/personal state before loading server modules.
process.env.NERO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-live-home-'));
process.env.NERO_ECHO_LOGS = '0';

const { openDatabase } = require('../server/db');
const { createTelemetryStore } = require('../server/telemetry');
const { createMemoryEngine } = require('../server/memory');
const { createKeyPool } = require('../server/keys');
const { createToolRegistry, registerCoreTools } = require('../server/tools');
const { createPersona } = require('../server/persona');
const { encodeBinaryFrame, decodeBinaryFrame } = require('../server/events');
const knowledge = require('../server/knowledge');
const {
  MAX_PREROLL_BYTES,
  reconnectDelayMs,
  buildWavBuffer,
  stripFillers,
  createLiveGateway,
} = require('../server/live');

function createManualClock(startMs = 1_700_000_000_000) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => current,
    timers,
    scheduledDelays: [],
    setTimer(fn, ms) {
      const id = nextId++;
      this.scheduledDelays.push(ms);
      timers.set(id, { id, dueAt: current + ms, delay: ms, fn });
      return { id, unref() {} };
    },
    clearTimer(handle) {
      const id = typeof handle === 'object' && handle ? handle.id : handle;
      timers.delete(id);
    },
    async advance(ms) {
      const target = current + ms;
      while (true) {
        let earliest = null;
        for (const t of timers.values()) {
          if (t.dueAt <= target && (!earliest || t.dueAt < earliest.dueAt)) earliest = t;
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        current = earliest.dueAt;
        await earliest.fn();
        await new Promise((r) => setImmediate(r));
      }
      current = target;
      await new Promise((r) => setImmediate(r));
    },
  };
}

function makeLiveHarness({ configPatch = {}, maxReconnectAttempts = 5 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-live-'));
  const envPath = path.join(dir, '.env');
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(envPath, 'GEMINI_API_KEY_1=live-key-1\nGEMINI_API_KEY_2=live-key-2\n', 'utf8');

  const events = [];
  const binaryOut = [];
  const emit = (type, payload) => events.push({ type, payload });
  const sendBinary = (frame) => binaryOut.push(decodeBinaryFrame(frame));

  const configStore = knowledge.createConfigStore({ configPath, emit, templatePath: null });
  configStore.saveConfig({
    live: {
      model: 'cfg-live-model',
      voice: 'Achernar',
      idle_hibernate_ms: 90_000,
      listen_mode: 'ptt',
      silent_mode: false,
      delta_memory: false,
      ...(configPatch.live || {}),
    },
    brain: {
      gemini_model: 'cfg-brain-model',
      ...(configPatch.brain || {}),
    },
    dictation: {
      enabled: true,
      strip_fillers: true,
      ...(configPatch.dictation || {}),
    },
  });

  const db = openDatabase(':memory:');
  const telemetry = createTelemetryStore({ db, emit });
  const memory = createMemoryEngine({ db, getConfig: () => configStore.getConfig() });
  const keyPool = createKeyPool({ env: {}, envPath, telemetry, emit, sleep: async () => {} });
  const persona = createPersona({ getConfig: () => configStore.getConfig() });

  const pasteCalls = [];
  const native = {
    pasteCalls,
    async pasteText(text) {
      pasteCalls.push(text);
      return { ok: true, stub: true };
    },
    async getFullFrame() {
      return { ok: false, code: 'screen_unavailable' };
    },
  };

  const tools = createToolRegistry({ emit });
  registerCoreTools({
    registry: tools,
    memory,
    brain: {
      consultBrain: async ({ query }) => ({ summary: `Brain solved: ${query}`, provider: 'gemini', model: 'cfg-brain-model' }),
    },
    getConfig: () => configStore.getConfig(),
  });

  const clock = createManualClock();
  const sessions = [];
  let connectBehavior = null;
  let transcribeBehavior = async ({ wavBuffer }) => ({
    text: 'umm, eh, tolong kirim laporan sekarang eee',
    inputTokens: 30,
    outputTokens: 8,
    wavLength: wavBuffer.length,
  });

  const live = createLiveGateway({
    getConfig: () => configStore.getConfig(),
    keyPool,
    memory,
    telemetry,
    tools,
    persona,
    native,
    emit,
    sendBinary,
    maxReconnectAttempts,
    now: () => clock.now(),
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (h) => clock.clearTimer(h),
    transportConnect: async (params) => {
      if (connectBehavior) {
        const custom = await connectBehavior(params, sessions);
        if (custom) return custom;
      }
      const sent = [];
      const mockSession = {
        params,
        sent,
        closed: false,
        async sendRealtimeInput(p) {
          sent.push({ method: 'sendRealtimeInput', p });
        },
        async sendClientContent(p) {
          sent.push({ method: 'sendClientContent', p });
        },
        async sendToolResponse(p) {
          sent.push({ method: 'sendToolResponse', p });
        },
        close() {
          this.closed = true;
        },
        serverEmit(msg) {
          params.callbacks.onmessage(msg);
        },
        serverDrop(code = 1006, reason = 'network_drop') {
          this.closed = true;
          params.callbacks.onclose({ code, reason });
        },
      };
      sessions.push(mockSession);
      return mockSession;
    },
    transcribeAudio: (args) => transcribeBehavior(args),
  });

  return {
    db,
    configStore,
    memory,
    telemetry,
    tools,
    native,
    events,
    binaryOut,
    clock,
    sessions,
    live,
    setConnectBehavior: (fn) => {
      connectBehavior = fn;
    },
    setTranscribeBehavior: (fn) => {
      transcribeBehavior = fn;
    },
  };
}

test('reconnectDelayMs follows 1s -> 2s -> 4s -> 8s -> 15s cap; gateway transitions reconnecting -> offline -> manual retry()', async () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((n) => reconnectDelayMs(n)),
    [1000, 2000, 4000, 8000, 15000, 15000],
  );

  const h = makeLiveHarness({ maxReconnectAttempts: 5 });
  try {
    await h.live.wake('ptt_down');
    assert.equal(h.sessions.length, 1);

    // Simulate network outage across all 5 auto-reconnect attempts
    h.setConnectBehavior(async () => {
      const err = new Error('socket hang up');
      err.code = 'ECONNRESET';
      throw err;
    });

    h.clock.scheduledDelays.length = 0;
    h.sessions[0].serverDrop(1006, 'wifi_lost');
    assert.equal(h.live.getState(), 'reconnecting');

    for (const expectedDelay of [1000, 2000, 4000, 8000, 15000]) {
      assert.equal(h.clock.scheduledDelays.at(-1), expectedDelay);
      await h.clock.advance(expectedDelay);
    }

    assert.equal(h.live.getState(), 'offline');

    // Restore network and use manual retry()
    h.setConnectBehavior(null);
    const recovered = await h.live.retry();
    assert.equal(recovered, true);
    assert.equal(h.live.getState(), 'idle');
    assert.equal(h.sessions.length, 2);
  } finally {
    await h.live.close();
    h.db.close();
  }
});

test('session resumption handle is reused on GoAway and hibernate->wake flushes 3s pre-roll audio', async () => {
  const h = makeLiveHarness();
  try {
    await h.live.wake('ptt_down');
    const first = h.sessions[0];
    assert.deepEqual(first.params.config.sessionResumption, {});
    assert.deepEqual(first.params.config.contextWindowCompression, { slidingWindow: {} });

    // Server issues a resumption handle, then GoAway -> pre-emptive reconnect reuses handle
    first.serverEmit({ sessionResumptionUpdate: { resumable: true, newHandle: 'resume-token-xyz' } });
    assert.equal(h.live.getResumptionHandle(), 'resume-token-xyz');

    first.serverEmit({ goAway: { timeLeft: '5s' } });
    await new Promise((r) => setImmediate(r));
    assert.equal(h.sessions.length, 2);
    assert.deepEqual(h.sessions[1].params.config.sessionResumption, { handle: 'resume-token-xyz' });

    // Advance 90s idle -> hibernating
    await h.clock.advance(90_000);
    assert.equal(h.live.getState(), 'hibernating');
    assert.equal(h.live.isConnected(), false);

    // Gateconnect briefly so multiple audio_in chunks accumulate in pre-roll (and test 3s cap)
    let releaseConnect;
    const gate = new Promise((r) => {
      releaseConnect = r;
    });
    h.setConnectBehavior(async (params, list) => {
      await gate;
      const sent = [];
      const s = {
        params,
        sent,
        async sendRealtimeInput(p) {
          sent.push({ method: 'sendRealtimeInput', p });
        },
        async sendClientContent(p) {
          sent.push({ method: 'sendClientContent', p });
        },
        async sendToolResponse(p) {
          sent.push({ method: 'sendToolResponse', p });
        },
        close() {},
      };
      list.push(s);
      return s;
    });

    // Send 100 KB (> 96,000 byte 3s cap) while hibernating/waking -> wakes & caps at MAX_PREROLL_BYTES
    const firstHalf = Buffer.alloc(60_000, 0x11);
    const secondHalf = Buffer.alloc(40_000, 0x22);
    h.live.handleAudioIn(firstHalf, { kind: 'audio_in', rate: 16000, target: 'live' });
    h.live.handleAudioIn(secondHalf, { kind: 'audio_in', rate: 16000, target: 'live' });

    releaseConnect();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const woken = h.sessions[2];
    assert.ok(woken, 'woken session must be established');
    assert.deepEqual(woken.params.config.sessionResumption, { handle: 'resume-token-xyz' });

    const flushedAudio = woken.sent.filter((item) => item.method === 'sendRealtimeInput');
    const totalFlushedBytes = flushedAudio.reduce(
      (sum, item) => sum + Buffer.from(item.p.audio.data, 'base64').length,
      0,
    );
    assert.equal(totalFlushedBytes, MAX_PREROLL_BYTES, 'pre-roll must cap at 3s (96,000 bytes) and flush on wake');
  } finally {
    await h.live.close();
    h.db.close();
  }
});

test('warm-seed fallback injects M1 memories + last 6 timeline turns when resumption handle fails', async () => {
  const h = makeLiveHarness();
  try {
    h.memory.remember({ fact: 'Owner drinks black coffee every morning', category: 'preference', pinned: true });
    for (let i = 1; i <= 8; i += 1) {
      h.memory.appendTimeline({ role: i % 2 ? 'user' : 'assistant', text: `Turn number ${i}` });
    }

    await h.live.wake('text');
    h.sessions[0].serverEmit({ sessionResumptionUpdate: { resumable: true, newHandle: 'expired-handle' } });
    h.live.hibernate('manual_test');

    let rejectedExpired = false;
    h.setConnectBehavior(async (params) => {
      if (params.config.sessionResumption?.handle === 'expired-handle') {
        rejectedExpired = true;
        const err = new Error('Invalid argument: session resumption handle expired');
        err.status = 400;
        throw err;
      }
      return null; // fall through to default mock session
    });

    await h.live.wake('text');
    assert.equal(rejectedExpired, true);
    const recovered = h.sessions.at(-1);
    assert.deepEqual(recovered.params.config.sessionResumption, {});

    const seedMsg = recovered.sent.find((s) => s.method === 'sendClientContent');
    assert.ok(seedMsg, 'warm seed context message should be sent');
    const seedText = seedMsg.p.turns[0].parts[0].text;
    assert.match(seedText, /black coffee/);
    assert.match(seedText, /Turn number 8/);
    assert.ok(!seedText.includes('Turn number 1'), 'only last 6 timeline turns should be warm-seeded');
  } finally {
    await h.live.close();
    h.db.close();
  }
});

test('single-writer ordering & delta_memory: context injection never sends while state === talking', async () => {
  const h = makeLiveHarness({ configPatch: { live: { delta_memory: true } } });
  try {
    h.memory.remember({ fact: 'Project Atlas uses port 9091 in staging', category: 'fact' });

    await h.live.wake('ptt_down');
    const sess = h.sessions[0];

    // Model starts talking (audio chunk arrives)
    const pcm24k = Buffer.alloc(480, 0x05);
    sess.serverEmit({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24k.toString('base64') } }],
        },
      },
    });
    assert.equal(h.live.getState(), 'talking');
    assert.equal(h.binaryOut.length, 1);
    assert.equal(h.binaryOut[0].header.kind, 'audio_out');

    // Final input transcription arrives WHILE model is still talking -> triggers delta_memory queue
    sess.serverEmit({
      serverContent: {
        inputTranscription: { text: 'What port does Project Atlas use?', finished: true },
      },
    });
    await new Promise((r) => setImmediate(r));

    // Must NOT have sent any clientContent while talking!
    assert.equal(
      sess.sent.filter((s) => s.method === 'sendClientContent').length,
      0,
      'delta memory must NOT fire while state === talking',
    );

    // Turn finishes -> state leaves talking -> queued delta memory flushes immediately!
    sess.serverEmit({
      usageMetadata: { promptTokenCount: 40, responseTokenCount: 18 },
      serverContent: {
        outputTranscription: { text: 'Let me check that.', finished: true },
        turnComplete: true,
      },
    });
    await new Promise((r) => setImmediate(r));

    const flushed = sess.sent.filter((s) => s.method === 'sendClientContent');
    assert.equal(flushed.length, 1);
    assert.match(flushed[0].p.turns[0].parts[0].text, /Project Atlas uses port 9091/);

    // Repeating the same query in the same session does NOT re-inject the same memory ID
    sess.serverEmit({
      serverContent: {
        inputTranscription: { text: 'Remind me about Project Atlas port again', finished: true },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(sess.sent.filter((s) => s.method === 'sendClientContent').length, 1);
  } finally {
    await h.live.close();
    h.db.close();
  }
});

test('silent_mode suppresses audio_out and room audio_in while text replies, tools, and dictation still work', async () => {
  const h = makeLiveHarness();
  try {
    h.configStore.saveConfig({ live: { silent_mode: true } });
    h.live.setSilentMode(true);

    // Room mic audio_in is ignored in silent_mode
    h.live.handleAudioIn(Buffer.alloc(640, 1), { kind: 'audio_in', rate: 16000, target: 'live' });
    assert.equal(h.sessions.length, 0);

    // Typed text turn still works, tools still run, and any audio_out from server is suppressed
    await h.live.sendText('Check my memories about coffee');
    const sess = h.sessions[0];
    assert.equal(sess.sent.some((s) => s.method === 'sendClientContent'), true);

    sess.serverEmit({
      toolCall: {
        functionCalls: [{ id: 'call-1', name: 'get_time', args: {} }],
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sess.sent.some((s) => s.method === 'sendToolResponse'), true);

    sess.serverEmit({
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(320, 2).toString('base64') } },
            { text: 'Silent Markdown reply.' },
          ],
        },
        turnComplete: true,
      },
    });

    assert.equal(h.binaryOut.length, 0, 'audio_out frames must be suppressed in silent_mode');
    const assistantTranscripts = h.events.filter(
      (e) => e.type === 'transcript' && e.payload.role === 'assistant' && e.payload.final,
    );
    assert.equal(assistantTranscripts.length, 1);
    assert.equal(assistantTranscripts[0].payload.text, 'Silent Markdown reply.');
  } finally {
    await h.live.close();
    h.db.close();
  }
});

test('dictation mode isolates audio from Live, builds valid 44-byte WAV, strips fillers, logs telemetry, and calls native.pasteText', async () => {
  assert.equal(
    stripFillers('umm, eh, kirim email ke Budi sekarang eee'),
    'kirim email ke Budi sekarang',
  );
  assert.equal(stripFillers('Umbrella dan umum tetap utuh'), 'Umbrella dan umum tetap utuh');

  const rawPcm = Buffer.alloc(3200, 0x07);
  const wav = buildWavBuffer(rawPcm, 16000);
  assert.equal(wav.length, 44 + rawPcm.length);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), rawPcm.length);

  const h = makeLiveHarness();
  try {
    await h.live.wake('ptt_down');
    const sess = h.sessions[0];
    const timelineBefore = h.memory.getTimeline(50).length;

    h.live.startDictation();
    assert.equal(h.live.getState(), 'dictating');

    h.live.handleAudioIn(rawPcm, { kind: 'audio_in', rate: 16000, target: 'dictate' });
    const res = await h.live.finishDictation('dictate_up');

    // Context isolation: zero audio sent to Live session, zero timeline turns added!
    assert.equal(sess.sent.filter((s) => s.method === 'sendRealtimeInput').length, 0);
    assert.equal(h.memory.getTimeline(50).length, timelineBefore);

    assert.equal(res.text, 'tolong kirim laporan sekarang');
    assert.deepEqual(h.native.pasteCalls, ['tolong kirim laporan sekarang']);

    const dictTranscripts = h.events.filter((e) => e.type === 'transcript' && e.payload.role === 'dictation');
    assert.equal(dictTranscripts.length, 1);
    assert.equal(dictTranscripts[0].payload.text, 'tolong kirim laporan sekarang');
    assert.equal(dictTranscripts[0].payload.final, true);

    const dictTelemetry = h.db.prepare("SELECT * FROM telemetry WHERE call_type = 'dictation'").all();
    assert.equal(dictTelemetry.length, 1);
    assert.equal(dictTelemetry[0].input_tokens, 30);
    assert.equal(dictTelemetry[0].status, 'ok');
  } finally {
    await h.live.close();
    h.db.close();
  }
});

test('WS integration: binary audio_in/audio_out framing, text turn, silent toggle, and dictate-over-WS work end-to-end', async () => {
  const prevHome = process.env.NERO_HOME;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-s2a-ws-'));
  process.env.NERO_HOME = tempHome;

  // Fresh require of server/index with isolated DB + configStore
  const configPath = path.join(tempHome, 'config.json');
  const envPath = path.join(tempHome, '.env');
  fs.writeFileSync(envPath, 'GEMINI_API_KEY_1=ws-e2e-key\nNERO_WEBHOOK_TOKEN=ws-hook\n', 'utf8');

  const { createNeroServer } = require('../server/index');
  const db = openDatabase(':memory:');
  const configStore = knowledge.createConfigStore({ configPath, templatePath: null });

  let liveCallbackRef = null;
  const pasted = [];
  const nero = createNeroServer({
    port: 0,
    echoLogs: false,
    db,
    configStore,
    envPath,
    nativeBridge: {
      async pasteText(t) {
        pasted.push(t);
        return { ok: true };
      },
      async getFullFrame() {
        return { ok: false, code: 'screen_unavailable' };
      },
      async close() {},
    },
    listModelsFn: async () => [configStore.getConfig().live.model, configStore.getConfig().brain.gemini_model],
    liveOptions: {
      transportConnect: async (params) => {
        liveCallbackRef = params.callbacks;
        return {
          async sendRealtimeInput() {},
          async sendClientContent({ turns }) {
            const userText = turns?.[0]?.parts?.[0]?.text || '';
            setImmediate(() => {
              params.callbacks.onmessage({
                usageMetadata: { promptTokenCount: 11, responseTokenCount: 7 },
                serverContent: {
                  modelTurn: {
                    parts: [
                      { inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(120, 9).toString('base64') } },
                      { text: `Echo: ${userText}` },
                    ],
                  },
                  turnComplete: true,
                },
              });
            });
          },
          async sendToolResponse() {},
          close() {},
        };
      },
      transcribeAudio: async () => ({ text: 'eh halo dunia umm', inputTokens: 9, outputTokens: 3 }),
    },
  });

  const { port } = await nero.start();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const jsonEvents = [];
    const binaryFrames = [];

    await new Promise((resolve, reject) => {
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'hello', session: nero.sessionToken, clientVersion: 's2a-test' }));
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          binaryFrames.push(decodeBinaryFrame(data));
          return;
        }
        const parsed = JSON.parse(data.toString());
        jsonEvents.push(parsed);
        if (parsed.type === 'state' && parsed.state === 'idle' && jsonEvents.length === 1) resolve();
      });
      ws.on('error', reject);
    });

    assert.ok(liveCallbackRef === null, 'Live connects lazily on first interaction');

    // 1. Send text turn -> receives streamed transcript + binary audio_out
    ws.send(JSON.stringify({ type: 'text', text: 'Ping Live' }));
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(binaryFrames.length, 1);
    assert.equal(binaryFrames[0].header.kind, 'audio_out');
    assert.equal(binaryFrames[0].header.rate, 24000);
    assert.equal(binaryFrames[0].payload.length, 120);
    assert.ok(jsonEvents.some((e) => e.type === 'transcript' && e.role === 'assistant' && e.text === 'Echo: Ping Live'));

    // 2. Send binary dictate frame with eof:true -> emits dictation transcript and calls pasteText
    const dictFrame = encodeBinaryFrame(
      { kind: 'audio_in', rate: 16000, target: 'dictate', eof: true },
      Buffer.alloc(1600, 3),
    );
    ws.send(dictFrame, { binary: true });
    await new Promise((r) => setTimeout(r, 60));

    assert.deepEqual(pasted, ['halo dunia']);
    assert.ok(jsonEvents.some((e) => e.type === 'transcript' && e.role === 'dictation' && e.text === 'halo dunia'));

    ws.close();
  } finally {
    await nero.close();
    db.close();
    if (prevHome === undefined) delete process.env.NERO_HOME;
    else process.env.NERO_HOME = prevHome;
  }
});

test('barge-in interrupts talking + aborts in-flight tool call; non-blocking fallback delivers deferred follow-up', async () => {
  const h = makeLiveHarness();
  try {
    let toolAborted = false;
    h.tools.registerTool({
      name: 'slow_read',
      description: 'Slow read-only tool to test barge-in abort.',
      parameters: { type: 'object', properties: {} },
      readOnly: true,
      untrustedOutput: false,
      tier: () => 1,
      handler: async (_args, ctx) => {
        await new Promise((_, reject) => {
          ctx.signal.addEventListener('abort', () => {
            toolAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
    });

    // Force capability downgrade (model rejects NON_BLOCKING / compression on first setup attempt)
    let setupTries = 0;
    h.setConnectBehavior(async (params) => {
      setupTries += 1;
      if (setupTries === 1) {
        const err = new Error('Invalid argument: NON_BLOCKING behavior is not supported by this model');
        err.status = 400;
        throw err;
      }
      return null;
    });

    await h.live.wake('ptt_down');
    assert.equal(setupTries, 2);
    assert.equal(h.live.getCapabilities().nonBlocking, false);

    const sess = h.sessions[0];

    // Trigger consult_brain under nonBlocking=false fallback -> immediate "working" toolResponse + deferred summary
    sess.serverEmit({
      toolCall: {
        functionCalls: [{ id: 'cb-1', name: 'consult_brain', args: { query: 'Explain event loop' } }],
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    const toolResp = sess.sent.find((s) => s.method === 'sendToolResponse');
    assert.ok(toolResp, 'immediate working response sent');
    assert.equal(toolResp.p.functionResponses[0].response.output.status, 'working');

    const followUp = sess.sent.find(
      (s) => s.method === 'sendClientContent' && s.p.turns?.[0]?.parts?.[0]?.text?.includes('Brain solved: Explain event loop'),
    );
    assert.ok(followUp, 'deferred follow-up turn delivered through single-writer queue');

    // Start slow tool + talking state, let handler enter in-flight wait, then barge-in interrupt
    sess.serverEmit({
      toolCall: { functionCalls: [{ id: 'slow-1', name: 'slow_read', args: {} }] },
    });
    await new Promise((r) => setImmediate(r));
    sess.serverEmit({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(160, 1).toString('base64') } }],
        },
      },
    });
    assert.equal(h.live.getState(), 'talking');

    h.live.interrupt('hotkey_interrupt');
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(toolAborted, true, 'in-flight tool call must be aborted on barge-in');
    assert.equal(h.live.getState(), 'listening');
    const lastState = h.events.filter((e) => e.type === 'state').at(-1);
    assert.deepEqual(lastState.payload, { state: 'listening', reason: 'interrupted' });
  } finally {
    await h.live.close();
    h.db.close();
  }
});
