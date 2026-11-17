'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

// Isolate personal state before loading server modules.
process.env.NERO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-ai-home-'));
process.env.NERO_ECHO_LOGS = '0';

const { openDatabase } = require('../server/db');
const { createTelemetryStore } = require('../server/telemetry');
const { createMemoryEngine } = require('../server/memory');
const { createKeyPool } = require('../server/keys');
const knowledge = require('../server/knowledge');
const {
  classifyQueryComplexity,
  generateSolidShapePng,
  testCustomBrainConnection,
  checkConfiguredModels,
  createBrain,
} = require('../server/ai');

const SECRET_IN_QUERY = `AIza${'Q'.repeat(31)}7777`;

function makeSseResponse(chunks, status = 200) {
  let index = 0;
  const encoder = new TextEncoder();
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            const value = encoder.encode(chunks[index]);
            index += 1;
            return { done: false, value };
          },
          releaseLock() {},
        };
      },
    },
    async text() {
      return chunks.join('');
    },
  };
}

function makeBrainHarness({ configPatch = {}, customKey = 'sk-custom-local-test-key-12345678' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-ai-'));
  const envPath = path.join(dir, '.env');
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    envPath,
    `GEMINI_API_KEY_1=key-slot-one\nGEMINI_API_KEY_2=key-slot-two\nCUSTOM_LLM_API_KEY=${customKey}\n`,
    'utf8',
  );

  const events = [];
  const emit = (type, payload) => events.push({ type, payload });
  const configStore = knowledge.createConfigStore({ configPath, emit, templatePath: null });
  configStore.saveConfig({
    live: { model: 'cfg-live-model', ...(configPatch.live || {}) },
    brain: {
      gemini_model: 'cfg-deep-model',
      ...configPatch.brain,
    },
    ...(configPatch.privacy ? { privacy: configPatch.privacy } : {}),
  });

  const db = openDatabase(':memory:');
  const telemetry = createTelemetryStore({ db, emit });
  const memory = createMemoryEngine({ db, getConfig: () => configStore.getConfig() });
  const keyPool = createKeyPool({
    env: {},
    envPath,
    telemetry,
    emit,
    sleep: async () => {},
  });

  return { dir, envPath, configStore, db, telemetry, memory, keyPool, events, emit };
}

test('classifyQueryComplexity scores low vs high accurately and honors active routingHints', () => {
  assert.equal(classifyQueryComplexity('Translate "selamat pagi" to English'), 'low');
  assert.equal(classifyQueryComplexity('Summarize my afternoon schedule in two bullets.'), 'low');
  assert.equal(classifyQueryComplexity('What is the capital of East Java?'), 'low');

  assert.equal(classifyQueryComplexity('What is on my screen right now?', true), 'high');
  assert.equal(classifyQueryComplexity('x'.repeat(420), false), 'high');
  assert.equal(classifyQueryComplexity('Explain why `const fn = (a) => { return a.map(x => x); }` fails'), 'high');
  assert.equal(classifyQueryComplexity('TypeError: Cannot read properties of undefined\n    at run (app.js:14:9)'), 'high');
  assert.equal(classifyQueryComplexity('Compute the eigenvalue of this 3x3 matrix and prove that it converges'), 'high');
  assert.equal(classifyQueryComplexity('Help me debug this race condition in our architecture'), 'high');

  const hints = [
    { pattern: 'quickweather', preferred_target: 'custom', active: 1 },
    { pattern: 'legalcontract', preferred_target: 'gemini', active: 1 },
    { pattern: 'ignoredhint', preferred_target: 'gemini', active: 0 },
  ];
  assert.equal(classifyQueryComplexity('debug quickweather now', false, hints), 'low');
  assert.equal(classifyQueryComplexity('short legalcontract question', false, hints), 'high');
  assert.equal(classifyQueryComplexity('short ignoredhint question', false, hints), 'low');
});

test('auto complexity routing sends low queries to custom SSE, high queries to gemini, and falls back when custom is unreachable', async () => {
  const h = makeBrainHarness({
    configPatch: {
      brain: {
        provider: 'gemini',
        routing: 'auto',
        gemini_model: 'cfg-deep-model',
        custom: {
          enabled: true,
          base_url: 'http://127.0.0.1:11434/v1',
          model: 'local-fast-7b',
          vision_verified: false,
          screen_consent: false,
        },
      },
    },
  });

  try {
    const geminiCalls = [];
    const customCalls = [];
    let customShouldFail = false;

    const brain = createBrain({
      getConfig: () => h.configStore.getConfig(),
      keyPool: h.keyPool,
      memory: h.memory,
      telemetry: h.telemetry,
      db: h.db,
      emit: h.emit,
      envPath: h.envPath,
      env: {},
      geminiClientFactory: ({ apiKey }) => ({
        models: {
          async generateContentStream(params) {
            geminiCalls.push({ apiKey, params });
            return (async function* () {
              yield { text: 'Deep ', usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 5 } };
              yield { text: 'analysis complete.', usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 12 } };
            })();
          },
        },
      }),
      fetchFn: async (url, init) => {
        customCalls.push({ url, body: JSON.parse(init.body), headers: init.headers });
        if (customShouldFail) {
          const err = new Error('fetch failed: connect ECONNREFUSED');
          err.code = 'ECONNREFUSED';
          throw err;
        }
        // Deliberately split an SSE frame mid-line across chunks.
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Fast "}}]}\n\ndata: {"choi',
          'ces":[{"delta":{"content":"local reply."}}],"usage":{"prompt_tokens":14,"completion_tokens":6}}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
    });

    // 1. Low complexity -> routed to custom SSE
    const lowRes = await brain.consultBrain({ query: `Say hello and scrub ${SECRET_IN_QUERY}` });
    assert.equal(lowRes.provider, 'custom');
    assert.equal(lowRes.complexity, 'low');
    assert.equal(lowRes.summary, 'Fast local reply.');
    assert.equal(customCalls.length, 1);
    assert.equal(geminiCalls.length, 0);
    assert.ok(!JSON.stringify(customCalls[0].body).includes(SECRET_IN_QUERY), 'query secret must be redacted');
    assert.match(JSON.stringify(customCalls[0].body), /\[REDACTED:GEMINI_KEY\]/);

    // 2. High complexity -> escalated to gemini
    const highRes = await brain.consultBrain({
      query: 'Please debug this deadlock and refactor the architecture:\n```js\nfunction run() {}\n```',
    });
    assert.equal(highRes.provider, 'gemini');
    assert.equal(highRes.complexity, 'high');
    assert.match(highRes.summary, /Deep analysis complete/);
    assert.equal(geminiCalls.length, 1);

    // 3. Low complexity when custom is unreachable -> automatic fallback to gemini
    customShouldFail = true;
    const fallbackRes = await brain.consultBrain({ query: 'Translate "terima kasih" to English' });
    assert.equal(fallbackRes.provider, 'gemini');
    assert.equal(geminiCalls.length, 2);

    // Verify stream_chunk and telemetry_update events
    const chunks = h.events.filter((e) => e.type === 'stream_chunk');
    assert.ok(chunks.some((c) => c.payload.provider === 'custom' && c.payload.done === true));
    assert.ok(chunks.some((c) => c.payload.provider === 'gemini' && c.payload.done === true));

    const summary = h.telemetry.getSummary({ days: 7 });
    assert.ok(summary.totals.requests >= 3);
    assert.ok(summary.totals.inputTokens >= 14 + 25);
  } finally {
    h.db.close();
  }
});

test('Gemini 400 error does NOT rotate keys, whereas 429 rotates to slot 2; abort cancels in-flight call', async () => {
  const h = makeBrainHarness({
    configPatch: { brain: { routing: 'manual', provider: 'gemini', gemini_model: 'cfg-deep-model' } },
  });

  try {
    const usedKeys = [];
    let mode = 'bad_request';

    const brain = createBrain({
      getConfig: () => h.configStore.getConfig(),
      keyPool: h.keyPool,
      memory: h.memory,
      telemetry: h.telemetry,
      emit: h.emit,
      envPath: h.envPath,
      env: {},
      geminiClientFactory: ({ apiKey }) => ({
        models: {
          async generateContentStream({ config }) {
            usedKeys.push(apiKey);
            if (mode === 'bad_request') {
              const err = new Error('Invalid request payload');
              err.status = 400;
              throw err;
            }
            if (mode === 'rate_limit_first' && usedKeys.length === 1) {
              const err = new Error('Too Many Requests');
              err.status = 429;
              throw err;
            }
            if (mode === 'hang') {
              return (async function* () {
                await new Promise((_, reject) => {
                  config.abortSignal.addEventListener('abort', () => {
                    const e = new Error('aborted');
                    e.name = 'AbortError';
                    reject(e);
                  });
                });
                yield { text: 'unreachable' };
              })();
            }
            return (async function* () {
              yield { text: 'Recovered on slot 2', usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4 } };
            })();
          },
        },
      }),
    });

    // 400 -> must NOT rotate to key-slot-two
    await assert.rejects(() => brain.consultBrain({ query: 'test 400' }), /Invalid request payload/);
    assert.deepEqual(usedKeys, ['key-slot-one']);

    // 429 -> rotates to key-slot-two and succeeds
    usedKeys.length = 0;
    mode = 'rate_limit_first';
    const ok = await brain.consultBrain({ query: 'test 429 rotation' });
    assert.equal(ok.summary, 'Recovered on slot 2');
    assert.equal(usedKeys.length, 2);

    // AbortSignal -> cancels cleanly and logs aborted status
    mode = 'hang';
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 15);
    await assert.rejects(
      () => brain.consultBrain({ query: 'cancel me' }, { signal: controller.signal }),
      (err) => err.name === 'AbortError' || /abort/i.test(err.message),
    );
    const rows = h.db.prepare("SELECT status FROM telemetry WHERE status = 'aborted'").all();
    assert.equal(rows.length, 1);
  } finally {
    h.db.close();
  }
});

test('screen attachment enforces custom screen_consent, handles privacy_blocked, and formats inlineData vs image_url', async () => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let frameReply = { ok: true, mimeType: 'image/jpeg', data: fakeJpeg };
  let capturedGeminiParts = null;
  let capturedCustomMessages = null;

  const h = makeBrainHarness({
    configPatch: {
      brain: {
        routing: 'manual',
        provider: 'gemini',
        gemini_model: 'cfg-deep-model',
        custom: {
          enabled: true,
          base_url: 'http://127.0.0.1:11434/v1',
          model: 'local-vl',
          vision_verified: true,
          screen_consent: false,
        },
      },
    },
  });

  try {
    const brain = createBrain({
      getConfig: () => h.configStore.getConfig(),
      keyPool: h.keyPool,
      memory: h.memory,
      telemetry: h.telemetry,
      native: { getFullFrame: async () => frameReply },
      emit: h.emit,
      envPath: h.envPath,
      env: {},
      geminiClientFactory: () => ({
        models: {
          async generateContentStream({ contents }) {
            capturedGeminiParts = contents[0].parts;
            return (async function* () {
              yield { text: 'Saw screen' };
            })();
          },
        },
      }),
      fetchFn: async (_url, init) => {
        capturedCustomMessages = JSON.parse(init.body).messages;
        return makeSseResponse(['data: {"choices":[{"delta":{"content":"Custom reply"}}]}\n\n', 'data: [DONE]\n\n']);
      },
    });

    // 1. Gemini receives inlineData
    const gemRes = await brain.consultBrain({ query: 'Describe window', include_screen: true });
    assert.equal(gemRes.screenStatus, 'attached');
    assert.equal(capturedGeminiParts.length, 2);
    assert.deepEqual(capturedGeminiParts[1], {
      inlineData: { mimeType: 'image/jpeg', data: fakeJpeg.toString('base64') },
    });

    // 2. Custom with screen_consent = false -> image is withheld
    h.configStore.saveConfig({ brain: { provider: 'custom', custom: { screen_consent: false } } });
    const noConsent = await brain.consultBrain({ query: 'Describe window', include_screen: true });
    assert.equal(noConsent.screenStatus, 'consent_required');
    assert.equal(typeof capturedCustomMessages[1].content, 'string');
    assert.match(capturedCustomMessages[1].content, /screen_consent is false/);

    // 3. Custom with screen_consent = true -> receives OpenAI image_url data URI
    h.configStore.saveConfig({ brain: { provider: 'custom', custom: { screen_consent: true } } });
    const withConsent = await brain.consultBrain({ query: 'Describe window', include_screen: true });
    assert.equal(withConsent.screenStatus, 'attached');
    assert.equal(Array.isArray(capturedCustomMessages[1].content), true);
    assert.equal(capturedCustomMessages[1].content[1].type, 'image_url');
    assert.match(capturedCustomMessages[1].content[1].image_url.url, /^data:image\/jpeg;base64,/);

    // 4. Privacy blocked -> no image attached, privacy note injected
    frameReply = { ok: false, code: 'privacy_blocked' };
    const blocked = await brain.consultBrain({ query: 'Describe window', include_screen: true });
    assert.equal(blocked.screenStatus, 'privacy_blocked');
    assert.equal(typeof capturedCustomMessages[1].content, 'string');
    assert.match(capturedCustomMessages[1].content, /privacy filter/);
  } finally {
    h.db.close();
  }
});

test('testCustomBrainConnection generates a 64x64 shape PNG, rejects text-only endpoints, and persists vision_verified', async () => {
  const png = generateSolidShapePng({ width: 64, height: 64, color: 'green' });
  // Verify PNG magic signature + 64x64 IHDR dimensions (not a 1x1 pixel!)
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(png.readUInt32BE(16), 64);
  assert.equal(png.readUInt32BE(20), 64);

  const h = makeBrainHarness({
    configPatch: {
      brain: {
        custom: { enabled: true, base_url: 'http://127.0.0.1:11434/v1', model: 'probe-model', vision_verified: false },
      },
    },
  });

  try {
    // 1. Text-only endpoint that guesses wrong or admits it cannot see images -> rejected
    const failed = await testCustomBrainConnection(h.configStore.getConfig(), {
      configStore: h.configStore,
      envPath: h.envPath,
      env: {},
      color: 'green',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'I am a text-only model and cannot see images, maybe red?' } }] }),
      }),
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.visionVerified, false);
    assert.equal(h.configStore.getConfig().brain.custom.vision_verified, false);

    // 2. Real vision endpoint identifying the solid green square -> verified
    const passed = await testCustomBrainConnection(h.configStore.getConfig(), {
      configStore: h.configStore,
      envPath: h.envPath,
      env: {},
      color: 'green',
      fetchFn: async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.match(body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: 'The centered square shape is green.' } }] }),
        };
      },
    });
    assert.equal(passed.ok, true);
    assert.equal(passed.visionVerified, true);
    assert.equal(h.configStore.getConfig().brain.custom.vision_verified, true);
  } finally {
    h.db.close();
  }
});

test('checkConfiguredModels emits model_unavailable without crashing when an ID is missing from ListModels', async () => {
  const h = makeBrainHarness({
    configPatch: {
      live: { model: 'missing-live-id' },
      brain: { gemini_model: 'present-brain-id' },
    },
  });

  try {
    const res = await checkConfiguredModels({
      config: h.configStore.getConfig(),
      keyPool: h.keyPool,
      emit: h.emit,
      listModelsFn: async () => ['models/present-brain-id', 'models/other-model'],
    });

    assert.equal(res.checked, true);
    assert.equal(res.missing.length, 1);
    assert.equal(res.missing[0].field, 'live.model');
    const errEvents = h.events.filter((e) => e.type === 'error' && e.payload.code === 'model_unavailable');
    assert.equal(errEvents.length, 1);
    assert.match(errEvents[0].payload.message, /missing-live-id/);
  } finally {
    h.db.close();
  }
});
