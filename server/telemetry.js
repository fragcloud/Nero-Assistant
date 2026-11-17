'use strict';

/**
 * Telemetry store: one row per model call (key slot, model, tokens, latency, status).
 * Feeds the Quota & Latency dashboard (S4) and per-key health in keys.js.
 */

const { getDb } = require('./db');

function dayStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dayStringOffset(base, offsetDays) {
  const d = new Date(base.getTime());
  d.setDate(d.getDate() + offsetDays);
  return dayStamp(d);
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const index = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1));
  return sortedValues[index];
}

function isRateLimited(row) {
  const code = String(row.error_code || '').toUpperCase();
  return code === '429' || code === 'RESOURCE_EXHAUSTED' || code === 'RATE_LIMIT';
}

const PROVIDER_OF_MODEL = (row) => row.provider || 'unknown';

/**
 * @param {object} opts
 * @param {import('better-sqlite3').Database} opts.db
 * @param {(type: string, payload: object) => void} [opts.emit]
 * @param {() => Date} [opts.now]
 */
function createTelemetryStore({ db = getDb(), emit = () => {}, now = () => new Date() } = {}) {
  const insert = db.prepare(`
    INSERT INTO telemetry
      (at, day, provider, model, key_slot, call_type, complexity, input_tokens, output_tokens, latency_ms, status, error_code)
    VALUES
      (@at, @day, @provider, @model, @key_slot, @call_type, @complexity, @input_tokens, @output_tokens, @latency_ms, @status, @error_code)
  `);

  function recordCall(entry = {}) {
    const at = entry.at ? new Date(entry.at) : now();
    const record = {
      at: at.toISOString(),
      day: dayStamp(at),
      provider: entry.provider ?? null,
      model: entry.model ?? null,
      key_slot: entry.keySlot === undefined || entry.keySlot === null ? null : Number(entry.keySlot),
      call_type: entry.callType ?? null,
      complexity: entry.complexity ?? null,
      input_tokens: Number(entry.inputTokens) || 0,
      output_tokens: Number(entry.outputTokens) || 0,
      latency_ms: entry.latencyMs === undefined || entry.latencyMs === null ? null : Math.round(Number(entry.latencyMs)),
      status: entry.status ?? 'ok',
      error_code: entry.errorCode ?? null,
    };
    const info = insert.run(record);
    emit('telemetry_update', {
      keySlot: record.key_slot,
      provider: record.provider || 'unknown',
      model: record.model || 'unknown',
      inputTokens: record.input_tokens,
      outputTokens: record.output_tokens,
      latencyMs: record.latency_ms || 0,
      status: record.status,
    });
    return { id: Number(info.lastInsertRowid), ...record };
  }

  function windowRows(days) {
    const today = now();
    const from = dayStringOffset(today, -(Math.max(1, days) - 1));
    return db.prepare('SELECT * FROM telemetry WHERE day >= ? ORDER BY day ASC, id ASC').all(from);
  }

  function emptyBucket(key, extra = {}) {
    return {
      ...extra,
      key,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      errors: 0,
      rateLimitHits: 0,
      latencies: [],
    };
  }

  function finalizeBucket(bucket) {
    const sorted = bucket.latencies.filter((n) => typeof n === 'number').sort((a, b) => a - b);
    const { latencies, key, ...rest } = bucket;
    return {
      ...rest,
      key,
      totalTokens: rest.inputTokens + rest.outputTokens,
      avgLatencyMs: sorted.length === 0 ? 0 : Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
      p95LatencyMs: percentile(sorted, 95),
    };
  }

  /** Per-slot / per-model / per-day aggregates for the dashboard. */
  function getSummary({ days = 7 } = {}) {
    const span = Math.max(1, Number(days) || 7);
    const rows = windowRows(span);
    const totals = emptyBucket('total');
    const byKey = new Map();
    const byModel = new Map();
    const daily = new Map();

    for (const row of rows) {
      const tokensIn = row.input_tokens || 0;
      const tokensOut = row.output_tokens || 0;
      const rateLimited = isRateLimited(row);
      const failed = row.status && row.status !== 'ok';

      const slotKey = row.key_slot === null ? 'unassigned' : String(row.key_slot);
      if (!byKey.has(slotKey)) {
        byKey.set(slotKey, emptyBucket(slotKey, { keySlot: row.key_slot, provider: PROVIDER_OF_MODEL(row) }));
      }
      const modelKey = row.model || 'unknown';
      if (!byModel.has(modelKey)) byModel.set(modelKey, emptyBucket(modelKey, { model: modelKey, provider: PROVIDER_OF_MODEL(row) }));
      if (!daily.has(row.day)) daily.set(row.day, emptyBucket(row.day, { day: row.day }));

      for (const bucket of [totals, byKey.get(slotKey), byModel.get(modelKey), daily.get(row.day)]) {
        bucket.requests += 1;
        bucket.inputTokens += tokensIn;
        bucket.outputTokens += tokensOut;
        if (failed) bucket.errors += 1;
        if (rateLimited) bucket.rateLimitHits += 1;
        if (typeof row.latency_ms === 'number') bucket.latencies.push(row.latency_ms);
      }
    }

    return {
      days: span,
      from: dayStringOffset(now(), -(span - 1)),
      to: dayStamp(now()),
      totals: finalizeBucket(totals),
      byKey: [...byKey.values()].map(finalizeBucket).sort((a, b) => a.key.localeCompare(b.key)),
      byModel: [...byModel.values()].map(finalizeBucket).sort((a, b) => b.requests - a.requests),
      daily: [...daily.values()].map(finalizeBucket).sort((a, b) => a.key.localeCompare(b.key)),
    };
  }

  /** Calls + tokens for one key slot today (used by keys.getKeyStatusSummary). */
  function getSlotUsageToday(slot) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS calls,
                COALESCE(SUM(input_tokens), 0) AS inputTokens,
                COALESCE(SUM(output_tokens), 0) AS outputTokens,
                COALESCE(SUM(CASE WHEN error_code = '429' THEN 1 ELSE 0 END), 0) AS rateLimitHits
           FROM telemetry WHERE day = ? AND key_slot = ?`,
      )
      .get(dayStamp(now()), Number(slot));
    return {
      calls: Number(row.calls) || 0,
      inputTokens: Number(row.inputTokens) || 0,
      outputTokens: Number(row.outputTokens) || 0,
      rateLimitHits: Number(row.rateLimitHits) || 0,
    };
  }

  /** Delete telemetry older than N days. Returns the number of removed rows. */
  function pruneTelemetry(days = 30) {
    const cutoff = dayStringOffset(now(), -(Math.max(1, Number(days) || 30) - 1));
    const info = db.prepare('DELETE FROM telemetry WHERE day < ?').run(cutoff);
    return info.changes;
  }

  return { recordCall, getSummary, getSlotUsageToday, pruneTelemetry };
}

let defaultStore = null;
function getTelemetryStore() {
  if (!defaultStore) defaultStore = createTelemetryStore({ emit: () => {} });
  return defaultStore;
}

module.exports = { createTelemetryStore, getTelemetryStore, dayStamp, percentile, isRateLimited };