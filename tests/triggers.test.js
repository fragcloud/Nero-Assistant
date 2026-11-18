'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NERO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-triggers-'));
process.env.NERO_ECHO_LOGS = '0';

const { openDatabase } = require('../server/db');
const { createGate } = require('../server/gate');
const { createToolRegistry } = require('../server/tools');
const { createTriggers, normalizeSpec } = require('../server/triggers');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  appendAction() {},
  child() {
    return silentLogger;
  },
};

function waitFor(predicate, { timeoutMs = 2000, intervalMs = 10 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = predicate();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function setup({ autonomy = 'assisted', now = new Date(2026, 0, 5, 10, 0, 0).getTime() } = {}) {
  const db = openDatabase(':memory:');
  const events = [];
  const cfg = {
    autonomy: { mode: autonomy },
    live: { silent_mode: false },
    triggers: {},
    screen_share: { enabled: false },
  };
  const emit = (type, payload) => events.push({ type, payload });

  let clock = now;
  const gate = createGate({
    db,
    getConfig: () => cfg,
    emit,
    hasUiClient: () => true,
    logger: silentLogger,
    r3MinDelayMs: 0,
  });
  const tools = createToolRegistry({ emit, logger: silentLogger, gate });
  const handlers = [];
  for (const tier of [1, 2, 3]) {
    tools.registerTool({
      name: `tier${tier}_tool`,
      description: `tier ${tier} test tool`,
      parameters: { type: 'object', properties: {} },
      readOnly: tier === 1,
      untrustedOutput: false,
      tier: () => tier,
      handler: async () => {
        handlers.push(tier);
        return { tier };
      },
    });
  }

  let mode = 'casual';
  const liveCalls = [];
  const live = {
    wake: (source) => {
      liveCalls.push(['wake', source]);
      return Promise.resolve(true);
    },
    enqueueContext: (text) => {
      liveCalls.push(['context', text]);
    },
    sendText: async (text, options) => {
      liveCalls.push(['sendText', text, options]);
      return true;
    },
  };

  const triggers = createTriggers({
    db,
    getConfig: () => cfg,
    emit,
    gate,
    tools,
    live,
    getMode: () => mode,
    logger: silentLogger,
    now: () => clock,
    proactivePerHour: 4,
    quietHours: { enabled: true, start: 22, end: 7 },
  });

  return {
    db,
    cfg,
    gate,
    tools,
    triggers,
    events,
    handlers,
    liveCalls,
    setMode: (value) => {
      mode = value;
    },
    advance: (ms) => {
      clock += ms;
    },
    setClock: (value) => {
      clock = value;
    },
  };
}

function toolTrigger(triggers, tool = 'tier1_tool', options = {}) {
  return triggers.createTrigger({
    type: 'routine',
    spec: { sequence_key: `seq_${Math.random()}`, action: { kind: 'tool', tool, args: {} } },
    cooldown_sec: 0,
    ...options,
  });
}

test('validate spec rejects unknown tools and malformed actions', () => {
  const bad = normalizeSpec('routine', { sequence_key: 'a+b', action: { kind: 'tool', tool: 'nope' } }, {
    tools: { hasTool: () => false },
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /unknown tool/);
  assert.equal(normalizeSpec('routine', { sequence_key: 'a+b', action: { kind: 'notify', text: '' } }).ok, false);
  assert.equal(normalizeSpec('nope', { action: { kind: 'notify', text: 'x' } }).ok, false);
  assert.equal(normalizeSpec('system', { metric: 'disk', threshold: 5, action: { kind: 'notify', text: 'x' } }).ok, false);
});

test('passive autonomy turns trigger tool calls into suggestions only', async () => {
  const { triggers, handlers, events } = setup({ autonomy: 'passive' });
  const trigger = toolTrigger(triggers);
  const result = await triggers.fire(trigger.id, 'test');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'GATE_DENIED');
  assert.equal(handlers.length, 0);
  assert.ok(events.some((event) => event.type === 'suggestion'));
});

test('assisted autonomy runs R1 silently and confirms R2 through gate.js', async () => {
  const { triggers, gate, handlers, events } = setup({ autonomy: 'assisted' });

  const r1 = toolTrigger(triggers, 'tier1_tool');
  const first = await triggers.fire(r1.id, 'test');
  assert.equal(first.ok, true);
  assert.deepEqual(handlers, [1]);

  const r2 = toolTrigger(triggers, 'tier2_tool');
  const pending = triggers.fire(r2.id, 'test');
  const request = await waitFor(() => events.find((event) => event.type === 'confirm_request'));
  assert.equal(request.payload.tool, 'tier2_tool');
  assert.equal(request.payload.origin, 'trigger');
  assert.equal(request.payload.tier, 2);
  assert.deepEqual(handlers, [1], 'R2 must not run before approval');

  const resolved = gate.resolveConfirmation({
    id: request.payload.id,
    nonce: request.payload.nonce,
    decision: 'approve',
  });
  assert.equal(resolved.ok, true);
  const second = await pending;
  assert.equal(second.ok, true);
  assert.deepEqual(handlers, [1, 2]);
});

test('autonomous autonomy auto-runs R2 only with a scoped allow rule; R3 still confirms', async () => {
  const { triggers, gate, handlers, events, cfg } = setup({ autonomy: 'autonomous' });
  cfg.autonomy.mode = 'autonomous';
  gate.addAllowRule({ tool: 'tier2_tool', argPattern: '*' });

  const r2 = toolTrigger(triggers, 'tier2_tool');
  const auto = await triggers.fire(r2.id, 'test');
  assert.equal(auto.ok, true);
  assert.deepEqual(handlers, [2]);

  const r3 = toolTrigger(triggers, 'tier3_tool');
  const pending = triggers.fire(r3.id, 'test');
  const request = await waitFor(() => events.find((event) => event.type === 'confirm_request' && event.payload.tier === 3));
  assert.equal(request.payload.tool, 'tier3_tool');
  const rejected = gate.resolveConfirmation({
    id: request.payload.id,
    nonce: request.payload.nonce,
    decision: 'reject',
  });
  assert.equal(rejected.ok, true);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.deepEqual(handlers, [2], 'rejected R3 never runs');
});

test('per-trigger cooldown blocks immediate repeat runs', async () => {
  const { triggers } = setup();
  const trigger = triggers.createTrigger({
    type: 'routine',
    spec: { sequence_key: 'cooldown_seq', action: { kind: 'notify', text: 'Cooldown notice' } },
    cooldown_sec: 600,
  });
  const first = await triggers.fire(trigger.id, 'test');
  assert.equal(first.ok, true);
  const second = await triggers.fire(trigger.id, 'test');
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'cooldown');
});

test('global proactive cap limits messages per rolling hour', async () => {
  const { triggers } = setup();
  const results = [];
  for (let i = 0; i < 5; i += 1) {
    const trigger = triggers.createTrigger({
      type: 'routine',
      spec: { sequence_key: `cap_${i}`, action: { kind: 'notify', text: `Notice number ${i}` } },
      cooldown_sec: 0,
    });
    results.push(await triggers.fire(trigger.id, 'test'));
  }
  assert.equal(results.filter((result) => result.ok).length, 4);
  assert.equal(results[4].reason, 'hourly_cap');
});

test('Focus Mode and Silent Companion Mode suppress speech but keep suggestion events', async () => {
  const { triggers, cfg, liveCalls, setMode, events } = setup();
  cfg.live.silent_mode = true;
  const silent = triggers.createTrigger({
    type: 'routine',
    spec: { sequence_key: 'silent_seq', action: { kind: 'prompt', text: 'Silent prompt' } },
    cooldown_sec: 0,
  });
  const silentResult = await triggers.fire(silent.id, 'test');
  assert.equal(silentResult.delivered, 'suggestion');
  assert.equal(liveCalls.length, 0);
  assert.ok(events.some((event) => event.type === 'suggestion'));

  cfg.live.silent_mode = false;
  setMode('focus');
  const focus = triggers.createTrigger({
    type: 'routine',
    spec: { sequence_key: 'focus_seq', action: { kind: 'notify', text: 'Focus notice' } },
    cooldown_sec: 0,
  });
  const focusResult = await triggers.fire(focus.id, 'test');
  assert.equal(focusResult.delivered, 'suggestion');
  assert.equal(liveCalls.length, 0);

  setMode('casual');
  const spoken = triggers.createTrigger({
    type: 'routine',
    spec: { sequence_key: 'casual_seq', action: { kind: 'notify', text: 'Casual notice' } },
    cooldown_sec: 0,
  });
  const spokenResult = await triggers.fire(spoken.id, 'test');
  assert.equal(spokenResult.delivered, 'spoken');
  assert.ok(liveCalls.some(([kind, source]) => kind === 'wake' && source === 'trigger'));
});

test('prompt actions speak only when allowed and always use trigger origin', async () => {
  const { triggers, liveCalls } = setup();
  const trigger = triggers.createTrigger({
    type: 'routine',
    spec: { sequence_key: 'prompt_seq', action: { kind: 'prompt', text: 'Summarize my morning' } },
    cooldown_sec: 0,
  });
  const result = await triggers.fire(trigger.id, 'test');
  assert.equal(result.delivered, 'prompt');
  const send = liveCalls.find(([kind]) => kind === 'sendText');
  assert.ok(send);
  assert.deepEqual(send[2], { origin: 'trigger' });
});

test('quiet hours downgrade proactive items to silent suggestions', async () => {
  const { triggers, setClock, liveCalls } = setup({ now: new Date(2026, 0, 5, 23, 30, 0).getTime() });
  const trigger = triggers.createTrigger({
    type: 'routine',
    spec: { sequence_key: 'quiet_seq', action: { kind: 'notify', text: 'Quiet hours notice' } },
    cooldown_sec: 0,
  });
  const result = await triggers.fire(trigger.id, 'test');
  assert.equal(result.delivered, 'suggestion');
  assert.equal(liveCalls.length, 0);

  setClock(new Date(2026, 0, 6, 8, 0, 0).getTime());
  const morning = triggers.createTrigger({
    type: 'routine',
    spec: { sequence_key: 'morning_seq', action: { kind: 'notify', text: 'Morning notice' } },
    cooldown_sec: 0,
  });
  assert.equal((await triggers.fire(morning.id, 'test')).delivered, 'spoken');
});

test('emergency stop pauses all triggers persistently until resumed', async () => {
  const { db, triggers, cfg } = setup();
  const trigger = toolTrigger(triggers);
  assert.equal((await triggers.fire(trigger.id, 'test')).ok, true);

  triggers.pauseAll('emergency_stop');
  assert.equal(triggers.isPaused(), true);
  const blocked = await triggers.fire(trigger.id, 'test');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'paused');

  // A fresh instance reads the persisted pause flag.
  const restarted = createTriggers({
    db,
    getConfig: () => cfg,
    gate: null,
    tools: null,
    logger: silentLogger,
    now: () => Date.now(),
  });
  assert.equal(restarted.isPaused(), true);
  restarted.resumeAll('test');
  assert.equal(restarted.isPaused(), false);
});

test('routine suggestion fires once at threshold and never again after reject', () => {
  const { db, triggers, events } = setup();
  const key = 'Chrome+Code';
  const insert = db.prepare('INSERT INTO app_sequences (at, sequence_key, apps_json) VALUES (?, ?, ?)');
  insert.run('2026-01-01T09:00:00.000Z', key, '["Chrome","Code"]');
  insert.run('2026-01-01T10:00:00.000Z', key, '["Chrome","Code"]');
  insert.run('2026-01-02T09:00:00.000Z', key, '["Chrome","Code"]');

  const first = triggers.checkRoutineSuggestions();
  assert.equal(first.length, 1);
  assert.ok(events.some((event) => event.type === 'suggestion' && event.payload.kind === 'routine'));
  assert.equal(triggers.checkRoutineSuggestions().length, 0, 'never offer twice');

  const suggestionId = `routine:${first[0].id}`;
  const rejected = triggers.suggestionResponse({ id: suggestionId, kind: 'routine', decision: 'reject' });
  assert.equal(rejected.ok, true);
  assert.equal(triggers.checkRoutineSuggestions().length, 0, 'rejected habits are never offered again');
  assert.equal(triggers.listTriggers().filter((row) => row.type === 'routine').length, 0);

  // A new sequence threshold can still be accepted and becomes a routine trigger.
  insert.run('2026-01-03T09:00:00.000Z', 'Slack+Teams', '["Slack","Teams"]');
  insert.run('2026-01-03T10:00:00.000Z', 'Slack+Teams', '["Slack","Teams"]');
  insert.run('2026-01-04T09:00:00.000Z', 'Slack+Teams', '["Slack","Teams"]');
  const created = triggers.checkRoutineSuggestions();
  assert.equal(created.length, 1);
  const accepted = triggers.suggestionResponse({ id: `routine:${created[0].id}`, kind: 'routine', decision: 'accept' });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.trigger.type, 'routine');
  assert.equal(accepted.trigger.created_by, 'miner');
});

test('webhook triggers match only their configured substring', () => {
  const { triggers } = setup();
  const match = triggers.createTrigger({
    type: 'webhook',
    spec: { contains: 'build', action: { kind: 'notify', text: 'Build finished' } },
    cooldown_sec: 0,
  });
  const other = triggers.createTrigger({
    type: 'webhook',
    spec: { contains: 'deploy', action: { kind: 'notify', text: 'Deploy finished' } },
    cooldown_sec: 0,
  });
  const hits = triggers.notifyWebhook({ content: 'build succeeded on CI' });
  assert.deepEqual(hits, [match.id]);
  assert.ok(!hits.includes(other.id));
});

test('file triggers debounce and fire only above the clutter threshold', async () => {
  const { db, tools, handlers } = setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-clutter-'));
  const watchers = [];
  const local = createTriggers({
    db,
    getConfig: () => ({ autonomy: { mode: 'assisted' }, live: { silent_mode: false }, triggers: {} }),
    emit: () => {},
    gate: null,
    tools,
    logger: silentLogger,
    watchFn: (target) => {
      const handlersByEvent = {};
      watchers.push({ target, handlersByEvent });
      return { on: (event, fn) => { handlersByEvent[event] = fn; }, close() {} };
    },
  });
  local.start();
  local.createTrigger({
    type: 'file',
    spec: { path: dir, max_files: 2, debounce_ms: 200, action: { kind: 'tool', tool: 'tier1_tool' } },
    cooldown_sec: 0,
  });
  const watcher = watchers[watchers.length - 1];
  assert.ok(watcher, 'watcher registered');

  // Below threshold: no fire.
  watcher.handlersByEvent.add();
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.deepEqual(handlers, []);

  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  fs.writeFileSync(path.join(dir, 'c.txt'), 'c');
  watcher.handlersByEvent.add();
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.deepEqual(handlers, [1]);
  local.stop();
});

test('system triggers poll CPU/RAM/battery through systeminformation', async () => {
  const { db, tools } = setup();
  const emitted = [];
  const triggers = createTriggers({
    db,
    getConfig: () => ({ autonomy: { mode: 'assisted' }, live: { silent_mode: false }, triggers: {} }),
    emit: (type, payload) => emitted.push({ type, payload }),
    gate: null,
    tools,
    logger: silentLogger,
    si: {
      currentLoad: async () => ({ currentLoad: 91 }),
      mem: async () => ({ total: 1000, active: 500 }),
      battery: async () => ({ hasBattery: false, percent: 0 }),
    },
    now: () => Date.now(),
  });
  triggers.start();
  triggers.createTrigger({
    type: 'system',
    spec: { metric: 'cpu', threshold: 80, comparator: '>=', action: { kind: 'notify', text: 'CPU is high' } },
    cooldown_sec: 0,
  });
  triggers.createTrigger({
    type: 'system',
    spec: { metric: 'battery', threshold: 20, comparator: '<=', action: { kind: 'notify', text: 'Battery low' } },
    cooldown_sec: 0,
  });
  await triggers.pollSystem();
  assert.ok(emitted.some((event) => event.type === 'suggestion' && /CPU is high/.test(event.payload.text)));
  assert.ok(!emitted.some((event) => event.type === 'suggestion' && /Battery low/.test(event.payload.text)));
  triggers.stop();
});