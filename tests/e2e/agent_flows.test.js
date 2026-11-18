'use strict';

/**
 * Session 5 §1 — scripted end-to-end flows.
 *
 * One real server, real HTTP + WebSocket clients, fake native bridge, fake
 * Live transport and fake model providers. This is the seam no single unit
 * test covers: UI frame -> live gateway -> tool registry -> gate -> brain ->
 * telemetry -> UI frame.
 *
 * Cloud voice, a real microphone, the Rust shell and a real provider key are
 * covered by docs/MANUAL_TESTS.md instead.
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

process.env.NERO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-e2e-home-'));
process.env.NERO_ECHO_LOGS = '0';

const paths = require('../../server/paths');
const { createNeroServer } = require('../../server/index');
const { openDatabase } = require('../../server/db');
const knowledge = require('../../server/knowledge');
const { getDb } = require('../../server/db');
const { encodeBinaryFrame, decodeBinaryFrame } = require('../../server/events');

const FULL_KEY = `AIza${'E'.repeat(35)}`;
const CUSTOM_KEY = 'sk-e2e-custom-provider-key-123456';
const WEBHOOK_TOKEN = 'e2e-webhook-token';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-e2e-files-'));
const fakeHome = path.join(tmpRoot, 'home');
fs.mkdirSync(fakeHome, { recursive: true });

let nero;
let port;
let token;
let closed = false;

const state = {
  sessions: [],
  frames: [],
  pasted: [],
  screenFrame: { ok: false, code: 'screen_unavailable' },
  screenShare: false,
  purges: 0,
  geminiCalls: [],
  customCalls: [],
  minerOutput: '{"habits":[],"routing_hints":[]}',
  customSse: 'data: {"choices":[{"delta":{"content":"Custom answer"}}]}\n\ndata: [DONE]\n\n',
};

function makeFakeNative() {
  return {
    on: () => () => {},
    isScreenShareEnabled: () => state.screenShare,
    async setScreenShare(value) {
      state.screenShare = Boolean(value);
      return { ok: true };
    },
    getScreenShareState: () => ({ enabled: state.screenShare, streaming: false }),
    async getFullFrame() {
      return state.screenFrame;
    },
    getActiveWindow: () => ({ app: 'code', process: 'Code.exe', title: 'e2e', idle_sec: 0 }),
    purge() {
      state.purges += 1;
    },
    async emergencyReset() {
      state.purges += 1;
      state.screenShare = false;
    },
    async pasteText(text) {
      state.pasted.push(text);
      return { ok: true };
    },
    async close() {},
  };
}

function makeGeminiClient() {
  return {
    models: {
      async generateContentStream({ model, contents, config }) {
        state.geminiCalls.push({ model, contents, config });
        return (async function* stream() {
          yield { candidates: [{ content: { parts: [{ text: 'SQL joins ' }] } }] };
          await new Promise((resolve) => setImmediate(resolve));
          yield { candidates: [{ content: { parts: [{ text: 'combine rows from two tables.' }] } }] };
          yield { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7 } };
        })();
      },
    },
  };
}

function fakeFetch(url, options) {
  state.customCalls.push({ url: String(url), options });
  return Promise.resolve(
    new Response(state.customSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  );
}

function fakeTransport(params) {
  const session = {
    params,
    sent: [],
    closed: false,
    async sendRealtimeInput(payload) {
      this.sent.push({ method: 'sendRealtimeInput', payload });
    },
    async sendClientContent(payload) {
      this.sent.push({ method: 'sendClientContent', payload });
    },
    async sendToolResponse(payload) {
      this.sent.push({ method: 'sendToolResponse', payload });
    },
    close() {
      this.closed = true;
    },
    emit(message) {
      params.callbacks.onmessage(message);
    },
  };
  state.sessions.push(session);
  return session;
}

function request(pathname, { method = 'GET', body = null, headers = {}, session = true } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const merged = {
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      ...(session ? { 'X-Nero-Session': token } : {}),
      ...headers,
    };
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: merged }, (res) => {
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
        resolve({ status: res.statusCode, text: data, headers: res.headers, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openUiSocket() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages = [];
    const binary = [];
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('ws timeout'));
    }, 3000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', session: token, clientVersion: 'e2e' })));
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        binary.push(decodeBinaryFrame(data));
        return;
      }
      messages.push(JSON.parse(data.toString()));
      if (messages.length === 1) {
        clearTimeout(timer);
        resolve({ ws, messages, binary });
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20, label = '' } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (err) {
        reject(err);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        let detail = '';
        if (label) detail = `: ${typeof label === 'function' ? label() : label}`;
        reject(new Error(`waitFor timed out${detail}`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function findEvent(socket, type, predicate = () => true) {
  return socket.messages.find((message) => message.type === type && predicate(message));
}

async function nextEvent(socket, type, predicate = () => true) {
  await waitFor(() => findEvent(socket, type, predicate), { label: `${type} event` });
  return findEvent(socket, type, predicate);
}

/**
 * Wait for an event that arrives only after `since` frames have been seen.
 * The handshake sends an initial snapshot, so a plain `nextEvent` can match a
 * stale frame and resolve before the server has handled the new request.
 */
async function nextEventAfter(socket, since, type, predicate = () => true) {
  const find = () => {
    for (let i = since; i < socket.messages.length; i += 1) {
      const message = socket.messages[i];
      if (message.type === type && predicate(message)) return message;
    }
    return null;
  };
  await waitFor(find, { label: `${type} event after frame ${since}` });
  return find();
}

function speak(reply) {
  return { serverContent: { modelTurn: { parts: [{ text: reply }] }, turnComplete: true } };
}

before(async () => {
  fs.mkdirSync(paths.NERO_HOME, { recursive: true });
  fs.writeFileSync(
    paths.ENV_PATH,
    `GEMINI_API_KEY_1=${FULL_KEY}\nCUSTOM_LLM_API_KEY=${CUSTOM_KEY}\nNERO_WEBHOOK_TOKEN=${WEBHOOK_TOKEN}\n`,
    'utf8',
  );

  nero = createNeroServer({
    port: 0,
    echoLogs: false,
    spawnNative: false,
    nativeBridge: makeFakeNative(),
    userHome: fakeHome,
    startBackgroundJobs: false,
    listModelsFn: async () => ['gemini-3.8-live', 'gemini-4-hydrogen'],
    brainOptions: { geminiClientFactory: makeGeminiClient, fetchFn: fakeFetch },
    liveOptions: {
      transportConnect: fakeTransport,
      maxReconnectAttempts: 2,
      transcribeAudio: async ({ wavBuffer }) => ({
        text: 'um, eh, tulis laporan besok ya',
        inputTokens: 5,
        outputTokens: 6,
        wavLength: wavBuffer.length,
      }),
    },
    minerOptions: { generateFn: async () => ({ text: state.minerOutput }) },
  });
  const started = await nero.start();
  port = started.port;
  token = nero.sessionToken;
});

after(async () => {
  if (!closed) await nero.close();
});

test('scenario 1: fresh home serves the UI; a keyless home boots in onboarding mode', async () => {
  const page = await request('/', { session: false });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.ok(page.text.includes(token), 'the served UI must carry the injected session token');

  const health = await request('/api/health', { session: false });
  assert.equal(health.status, 200);
  assert.equal(health.json.mode, 'ready');

  // A second, keyless instance (isolated in-memory db/config) is onboarding.
  const onboardingHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-e2e-onboarding-'));
  const emptyEnv = path.join(onboardingHome, '.env');
  fs.writeFileSync(emptyEnv, 'NERO_WEBHOOK_TOKEN=onboarding-token\n', 'utf8');
  const db = openDatabase(':memory:');
  const configStore = knowledge.createConfigStore({
    configPath: path.join(onboardingHome, 'config.json'),
    emit: () => {},
    templatePath: null,
  });
  const savedKeys = {
    GEMINI_API_KEY_1: process.env.GEMINI_API_KEY_1,
    GEMINI_API_KEYS: process.env.GEMINI_API_KEYS,
  };
  delete process.env.GEMINI_API_KEY_1;
  delete process.env.GEMINI_API_KEYS;
  const onboarding = createNeroServer({
    port: 0,
    echoLogs: false,
    envPath: emptyEnv,
    db,
    configStore,
    userHome: fakeHome,
    spawnNative: false,
    nativeBridge: makeFakeNative(),
    startBackgroundJobs: false,
  });
  try {
    const started = await onboarding.start();
    const res = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: started.port, path: '/api/health' }, (response) => {
          let data = '';
          response.on('data', (chunk) => {
            data += chunk;
          });
          response.on('end', () => resolve({ status: response.statusCode, json: JSON.parse(data) }));
        })
        .on('error', reject);
    });
    assert.equal(res.json.mode, 'onboarding');
  } finally {
    await onboarding.close();
    db.close();
    if (savedKeys.GEMINI_API_KEY_1 !== undefined) process.env.GEMINI_API_KEY_1 = savedKeys.GEMINI_API_KEY_1;
    if (savedKeys.GEMINI_API_KEYS !== undefined) process.env.GEMINI_API_KEYS = savedKeys.GEMINI_API_KEYS;
    nero.keyPool.reloadKeys();
  }
});

test('scenario 2: a text turn triggers consult_brain, streams Markdown, answers, and logs telemetry', async (t) => {
  const socket = await openUiSocket();
  t.after(() => socket.ws.close());

  socket.ws.send(JSON.stringify({ type: 'text', text: 'How do SQL joins work?' }));
  await nextEvent(socket, 'transcript', (message) => message.role === 'user');

  const session = await waitFor(() => state.sessions[state.sessions.length - 1]);
  session.emit({
    toolCall: {
      functionCalls: [
        { id: 'e2e-brain-1', name: 'consult_brain', args: { query: 'How do SQL joins work?', include_screen: false } },
      ],
    },
  });

  const streamed = await waitFor(() => {
    const chunks = socket.messages.filter(
      (message) => message.type === 'stream_chunk' && message.text && message.text !== '',
    );
    return chunks.length >= 2 ? chunks : null;
  });
  assert.match(streamed.map((chunk) => chunk.text).join(''), /SQL joins combine rows/);

  const toolEnd = await nextEvent(socket, 'tool_end', (message) => message.callId === 'e2e-brain-1');
  assert.equal(toolEnd.status, 'ok');
  const toolStart = findEvent(socket, 'tool_start', (message) => message.callId === 'e2e-brain-1');
  assert.equal(toolStart.tier, 1);
  assert.equal(toolStart.origin, 'user');

  // Non-blocking tool response goes back to Live with WHEN_IDLE scheduling.
  const toolResponse = await waitFor(() => session.sent.find((entry) => entry.method === 'sendToolResponse'));
  const responseCall = toolResponse.payload.functionResponses?.[0] || toolResponse.payload;
  assert.ok(JSON.stringify(responseCall).includes('e2e-brain-1'));

  session.emit(speak('SQL joins combine rows from two tables.'));
  const assistant = await nextEvent(socket, 'transcript', (message) => message.role === 'assistant' && message.final);
  assert.match(assistant.text, /SQL joins combine rows/);

  const telemetry = getDb()
    .prepare("SELECT provider, model, call_type, status, input_tokens FROM telemetry WHERE call_type = 'brain' ORDER BY id DESC LIMIT 1")
    .get();
  assert.equal(telemetry.provider, 'gemini');
  assert.equal(telemetry.status, 'ok');
  assert.equal(telemetry.input_tokens, 12);
});

test('scenario 3: auto routing sends a simple query to the custom endpoint and a complex one to Gemini', async () => {
  nero.configStore.saveConfig({
    brain: {
      provider: 'gemini',
      routing: 'auto',
      custom: {
        enabled: true,
        base_url: 'https://custom.example/v1',
        model: 'custom-fast-model',
        vision_verified: false,
        screen_consent: false,
      },
    },
  });

  try {
    const low = await nero.brain.consultBrain({ query: 'what time is it in Tokyo' });
    assert.equal(low.provider, 'custom');
    assert.equal(low.complexity, 'low');
    assert.equal(state.customCalls.length, 1);
    assert.match(state.customCalls[0].url, /custom\.example\/v1\/chat\/completions$/);
    const customBody = String(state.customCalls[0].options?.body ?? '');
    assert.ok(!customBody.includes(CUSTOM_KEY), 'the key must travel in headers only');
    assert.match(String(state.customCalls[0].options?.headers?.Authorization ?? ''), /^Bearer /);

    const high = await nero.brain.consultBrain({ query: 'Refactor this TypeScript function to fix the bug in the parser' });
    assert.equal(high.provider, 'gemini');
    assert.equal(high.complexity, 'high');
  } finally {
    nero.configStore.saveConfig({ brain: { routing: 'manual', provider: 'gemini', custom: { enabled: false } } });
  }
});

test('scenario 4: Silent Mode suppresses audio, and hand-held dictation pastes cleaned text', async (t) => {
  const socket = await openUiSocket();
  t.after(() => socket.ws.close());
  const audio = Buffer.from([0, 1, 0, 2, 0, 3, 0, 4]);

  let mark = socket.messages.length;
  socket.ws.send(JSON.stringify({ type: 'set_silent_mode', value: true }));
  await nextEventAfter(socket, mark, 'silent_mode', (message) => message.enabled === true);

  socket.ws.send(JSON.stringify({ type: 'text', text: 'answer silently' }));
  const session = await waitFor(() => state.sessions[state.sessions.length - 1]);
  session.emit({
    serverContent: {
      modelTurn: {
        parts: [
          { inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio.toString('base64') } },
          { text: 'Silent text answer.' },
        ],
      },
      turnComplete: true,
    },
  });
  await nextEvent(socket, 'transcript', (message) => message.role === 'assistant' && message.final);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(socket.binary.length, 0, 'Silent Mode must not emit audio_out');

  mark = socket.messages.length;
  socket.ws.send(JSON.stringify({ type: 'set_silent_mode', value: false }));
  await nextEventAfter(socket, mark, 'silent_mode', (message) => message.enabled === false);

  socket.ws.send(JSON.stringify({ type: 'text', text: 'now speak' }));
  const session2 = await waitFor(() => state.sessions[state.sessions.length - 1]);
  assert.equal(nero.configStore.loadConfig().live.silent_mode, false, 'silent_mode must be off before speaking');
  session2.emit({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio.toString('base64') } }] },
      turnComplete: true,
    },
  });
  const audioFrame = await waitFor(
    () => {
      const frame = socket.binary.find((entry) => entry.header.kind === 'audio_out');
      if (frame) return frame;
      return null;
    },
    {
      label: () =>
        JSON.stringify({
          state: nero.live.getState(),
          silent: nero.configStore.loadConfig().live.silent_mode,
          sessions: state.sessions.length,
          binary: socket.binary.length,
          messages: socket.messages.map((message) => message.type),
        }),
    },
  );
  assert.equal(audioFrame.header.rate, 24000);

  // Dictation: binary frames -> fake transcription -> native.pasteText.
  const dictateHeader = { kind: 'audio_in', rate: 16000, target: 'dictate' };
  socket.ws.send(encodeBinaryFrame(dictateHeader, Buffer.alloc(320, 1)));
  socket.ws.send(encodeBinaryFrame(dictateHeader, Buffer.alloc(320, 2)));
  socket.ws.send(encodeBinaryFrame({ ...dictateHeader, eof: true }, Buffer.alloc(320, 3)));

  const dictation = await nextEvent(socket, 'transcript', (message) => message.role === 'dictation');
  assert.equal(dictation.final, true);
  assert.equal(dictation.text, 'tulis laporan besok ya');
  const pasted = await waitFor(() => (state.pasted.length > 0 ? state.pasted : null), { label: 'native.pasteText' });
  assert.deepEqual(pasted, ['tulis laporan besok ya']);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM timeline WHERE role = 'dictation'").get().n, 0, 'dictation must not pollute the timeline');
});

test('scenario 5: include_screen attaches a full-res frame, and privacy blocks it fail-closed', async () => {
  state.screenFrame = { ok: true, data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), mimeType: 'image/jpeg' };
  state.geminiCalls.length = 0;

  const withScreen = await nero.brain.consultBrain({ query: 'what error is on screen?', include_screen: true });
  assert.equal(withScreen.screenStatus, 'attached');
  const parts = state.geminiCalls[0].contents[0].parts;
  const imagePart = parts.find((part) => part.inlineData);
  assert.ok(imagePart, 'the JPEG frame must be attached to the provider request');
  assert.equal(imagePart.inlineData.mimeType, 'image/jpeg');

  state.screenFrame = { ok: false, code: 'privacy_blocked' };
  state.geminiCalls.length = 0;
  const blocked = await nero.brain.consultBrain({ query: 'what error is on screen?', include_screen: true });
  assert.equal(blocked.screenStatus, 'privacy_blocked');
  const blockedParts = state.geminiCalls[0].contents[0].parts;
  assert.equal(blockedParts.some((part) => part.inlineData), false);

  // Screen share toggles through the WS API and reaches the native bridge.
  const socket = await openUiSocket();
  try {
    socket.ws.send(JSON.stringify({ type: 'toggle_screen_share', value: true }));
    await waitFor(() => state.screenShare === true);
    assert.equal(nero.configStore.loadConfig().screen_share.enabled, true);
    socket.ws.send(JSON.stringify({ type: 'toggle_screen_share', value: false }));
    await waitFor(() => state.screenShare === false);
  } finally {
    socket.ws.close();
  }
});

test('scenario 8: a trigger runs R1 silently, but R2/R3 show a confirmation card', async (t) => {
  const socket = await openUiSocket();
  t.after(() => socket.ws.close());
  nero.gate.resetTurnTaint();
  nero.gate.abortPendingConfirmations();
  nero.configStore.saveConfig({ autonomy: { mode: 'assisted' } });

  const created = [];
  for (const [tool, args] of [
    ['get_time', {}],
    ['file_ops', { action: 'write', path: path.join(fakeHome, 'trigger-write.txt'), content: 'trigger' }],
    ['system_exec', { command: 'format D:' }],
  ]) {
    const res = await request('/api/triggers', {
      method: 'POST',
      body: { type: 'webhook', spec: { contains: '', action: { kind: 'tool', tool, args } }, cooldown_sec: 0 },
    });
    assert.equal(res.status, 201, `trigger for ${tool} should be created`);
    created.push(res.json.trigger);
  }

  const r1 = await nero.triggers.fire(created[0].id);
  assert.equal(r1.ok, true);
  assert.equal(r1.delivered, 'tool');

  const r2 = nero.triggers.fire(created[1].id);
  const card2 = await nextEvent(socket, 'confirm_request', (message) => message.tool === 'file_ops');
  assert.equal(card2.tier, 2);
  assert.equal(card2.origin, 'trigger');
  socket.ws.send(JSON.stringify({ type: 'confirm_response', id: card2.id, nonce: card2.nonce, decision: 'reject' }));
  const r2Outcome = await r2;
  assert.equal(r2Outcome.ok, false);
  assert.equal(fs.existsSync(path.join(fakeHome, 'trigger-write.txt')), false);

  const r3 = nero.triggers.fire(created[2].id);
  const card3 = await nextEvent(socket, 'confirm_request', (message) => message.tool === 'system_exec');
  assert.equal(card3.tier, 3);
  socket.ws.send(JSON.stringify({ type: 'confirm_response', id: card3.id, nonce: card3.nonce, decision: 'reject' }));
  const r3Outcome = await r3;
  assert.equal(r3Outcome.ok, false);

  const starts = socket.messages.filter((message) => message.type === 'tool_start' && message.origin === 'trigger');
  assert.ok(starts.length >= 3, 'trigger-origin tool calls must be visible in the audit stream');
});

test('scenario 9: miner proposals appear, a habit can be accepted, and a persona can be reverted', async (t) => {
  const socket = await openUiSocket();
  t.after(() => socket.ws.close());

  state.minerOutput = JSON.stringify({
    habits: [{ text: 'Open the dashboard before stand-up' }],
    persona: {
      base_tone: 'direct',
      humor_level: 0.2,
      verbosity: 'concise',
      focus_mode_rules: ['coding'],
      casual_mode_rules: ['media'],
    },
    routing_hints: [{ pattern: 'dashboard_metrics', preferred_target: 'consult_brain', reason: 'needs analysis' }],
  });
  const firstRun = await nero.miner.run({ manual: true });
  assert.equal(firstRun.ok, true, JSON.stringify(firstRun));
  assert.equal(firstRun.created.habits.length, 1);
  assert.ok(firstRun.created.persona);
  assert.equal(firstRun.created.routing.length, 1);

  const pending = await request('/api/proposals?status=pending');
  assert.equal(pending.status, 200);
  const habit = pending.json.proposals.habit.find((item) => item.fact.includes('dashboard before stand-up'));
  assert.ok(habit);
  const routing = pending.json.proposals.routing.find((item) => item.pattern === 'dashboard_metrics');
  assert.ok(routing);

  socket.ws.send(JSON.stringify({ type: 'suggestion_response', id: `habit:${habit.id}`, kind: 'habit', decision: 'accept' }));
  await waitFor(() => getDb().prepare('SELECT status FROM memories WHERE id = ?').get(habit.id).status === 'active');

  const routingDecision = await request(`/api/proposals/routing/${routing.id}/decision`, {
    method: 'POST',
    body: { decision: 'accept' },
  });
  assert.equal(routingDecision.status, 200);
  assert.equal(getDb().prepare('SELECT active FROM routing_hints WHERE id = ?').get(routing.id).active, 1);

  // Accept persona #1, then a second persona and revert to #1.
  const firstPersonaId = firstRun.created.persona.id;
  const accepted = await request(`/api/proposals/persona/${firstPersonaId}/decision`, {
    method: 'POST',
    body: { decision: 'accept' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.persona.base_tone, 'direct');

  state.minerOutput = JSON.stringify({
    persona: {
      base_tone: 'warm',
      humor_level: 0.4,
      verbosity: 'balanced',
      focus_mode_rules: ['coding'],
      casual_mode_rules: ['media'],
    },
  });
  const secondRun = await nero.miner.run({ manual: true });
  assert.equal(secondRun.ok, true, JSON.stringify(secondRun));
  const secondPersonaId = secondRun.created.persona?.id;
  assert.ok(secondPersonaId);
  const acceptedSecond = await request(`/api/proposals/persona/${secondPersonaId}/decision`, {
    method: 'POST',
    body: { decision: 'accept' },
  });
  assert.equal(acceptedSecond.status, 200);
  assert.equal(acceptedSecond.json.persona.base_tone, 'warm');

  const reverted = await request('/api/persona/revert', { method: 'POST', body: { historyId: firstPersonaId } });
  assert.equal(reverted.status, 200);
  assert.equal(reverted.json.persona.base_tone, 'direct');
});

test('scenario 12: quitting leaves no tracked children or pending confirmations', async () => {
  assert.equal(nero.gate.trackedCount(), 0);
  assert.equal(nero.gate.hasPendingConfirmations(), false);

  await nero.close();
  closed = true;

  assert.equal(nero.gate.trackedCount(), 0);
  assert.equal(nero.gate.hasPendingConfirmations(), false);
});