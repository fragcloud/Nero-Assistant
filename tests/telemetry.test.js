'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { openDatabase } = require('../server/db');
const { createTelemetryStore } = require('../server/telemetry');

function makeStore() {
  const db = openDatabase(':memory:');
  const events = [];
  const fixedNow = new Date('2026-11-17T09:00:00.000Z');
  const store = createTelemetryStore({
    db,
    emit: (type, payload) => events.push({ type, payload }),
    now: () => fixedNow,
  });
  return { db, store, events, fixedNow };
}

test('recordCall stores a row and emits telemetry_update', () => {
  const { db, store, events } = makeStore();
  try {
    const row = store.recordCall({
      provider: 'gemini',
      model: 'gemini-live',
      keySlot: 2,
      callType: 'live',
      complexity: 'simple',
      inputTokens: 120,
      outputTokens: 40,
      latencyMs: 850,
      status: 'ok',
    });
    assert.ok(row.id > 0);
    assert.equal(row.day, '2026-11-17');
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'telemetry_update');
    assert.deepEqual(events[0].payload, {
      keySlot: 2,
      provider: 'gemini',
      model: 'gemini-live',
      inputTokens: 120,
      outputTokens: 40,
      latencyMs: 850,
      status: 'ok',
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM telemetry').get().c, 1);
  } finally {
    db.close();
  }
});

test('getSummary aggregates per key slot and per model accurately', () => {
  const { db, store } = makeStore();
  try {
    const calls = [
      { provider: 'gemini', model: 'a', keySlot: 1, inputTokens: 100, outputTokens: 50, latencyMs: 100, status: 'ok' },
      { provider: 'gemini', model: 'a', keySlot: 1, inputTokens: 200, outputTokens: 70, latencyMs: 300, status: 'ok' },
      { provider: 'gemini', model: 'b', keySlot: 2, inputTokens: 50, outputTokens: 10, latencyMs: 500, status: 'ok' },
      {
        provider: 'gemini',
        model: 'b',
        keySlot: 2,
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: 900,
        status: 'error',
        errorCode: '429',
      },
    ];
    for (const call of calls) store.recordCall(call);

    const summary = store.getSummary({ days: 7 });
    assert.equal(summary.totals.requests, 4);
    assert.equal(summary.totals.inputTokens, 350);
    assert.equal(summary.totals.outputTokens, 130);
    assert.equal(summary.totals.rateLimitHits, 1);
    assert.equal(summary.totals.errors, 1);

    const slot1 = summary.byKey.find((entry) => entry.key === '1');
    assert.equal(slot1.requests, 2);
    assert.equal(slot1.inputTokens, 300);
    assert.equal(slot1.totalTokens, 420);
    assert.equal(slot1.avgLatencyMs, 200);

    const slot2 = summary.byKey.find((entry) => entry.key === '2');
    assert.equal(slot2.requests, 2);
    assert.equal(slot2.rateLimitHits, 1);

    const modelA = summary.byModel.find((entry) => entry.key === 'a');
    assert.equal(modelA.requests, 2);
    assert.equal(modelA.totalTokens, 420);

    const p95 = modelA.p95LatencyMs;
    assert.ok(p95 >= 100 && p95 <= 300, `p95 out of range: ${p95}`);
    assert.equal(summary.daily.length, 1);
    assert.equal(summary.daily[0].requests, 4);
  } finally {
    db.close();
  }
});

test('getSummary only counts the requested day window', () => {
  const { db, store } = makeStore();
  try {
    store.recordCall({ model: 'old', keySlot: 1, at: '2026-10-01T10:00:00.000Z', status: 'ok' });
    store.recordCall({ model: 'new', keySlot: 1, status: 'ok' });
    const summary = store.getSummary({ days: 7 });
    assert.equal(summary.totals.requests, 1);
    assert.equal(summary.byModel[0].model, 'new');
  } finally {
    db.close();
  }
});

test('getSlotUsageToday and pruneTelemetry work', () => {
  const { db, store } = makeStore();
  try {
    store.recordCall({ model: 'm', keySlot: 3, inputTokens: 10, outputTokens: 5, status: 'ok' });
    store.recordCall({ model: 'm', keySlot: 3, status: 'error', errorCode: '429' });
    assert.deepEqual(store.getSlotUsageToday(3), { calls: 2, inputTokens: 10, outputTokens: 5, rateLimitHits: 1 });

    store.recordCall({ model: 'old', keySlot: 1, at: '2026-01-01T00:00:00.000Z', status: 'ok' });
    assert.equal(store.getSlotUsageToday(1).calls, 0);
    assert.equal(store.pruneTelemetry(30), 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM telemetry').get().c, 2);
  } finally {
    db.close();
  }
});