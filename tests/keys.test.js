'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { classifyError, createKeyPool, parseSlotKeys, nextQuotaResetMs } = require('../server/keys');

function makePool(keys = {}, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-keys-'));
  const envPath = path.join(dir, '.env');
  const pool = createKeyPool({
    env: {},
    envPath,
    log: () => {},
    emit: () => {},
    sleep: async () => {},
    ...extra,
  });
  if (Object.keys(keys).length > 0) pool.reloadKeys(keys);
  return { pool, envPath, dir };
}

test('classifyError: 429 per-minute rate limit', () => {
  const verdict = classifyError({ status: 429, message: 'Resource has been exhausted: rate limit' });
  assert.equal(verdict.kind, 'rate_limit');
  assert.equal(verdict.rotate, true);
  assert.equal(verdict.cooldownMs, 60_000);
  assert.equal(verdict.disableKey, false);

  const retryAfter = classifyError({ status: 429, headers: { 'retry-after': '120' } });
  assert.equal(retryAfter.cooldownMs, 120_000);
});

test('classifyError: daily quota exhausts until the next reset', () => {
  const now = () => new Date('2026-11-17T09:00:00.000Z');
  const verdict = classifyError({ status: 429, message: 'Quota exceeded: limit per day' }, { now });
  assert.equal(verdict.kind, 'quota_exhausted');
  assert.equal(verdict.rotate, true);
  assert.ok(verdict.cooldownMs > 60_000, `cooldown should outlast the reset window, got ${verdict.cooldownMs}`);
  assert.ok(nextQuotaResetMs(now()) > now().getTime());
});

test('classifyError: 401/403 disable the key, 400 does not rotate, 5xx retries', () => {
  const invalid = classifyError({ status: 401, message: 'API_KEY_INVALID' });
  assert.equal(invalid.kind, 'invalid_key');
  assert.equal(invalid.disableKey, true);
  assert.equal(invalid.rotate, false);

  const forbidden = classifyError({ status: 403, message: 'permission denied' });
  assert.equal(forbidden.disableKey, true);

  const bad = classifyError({ status: 400, message: 'invalid payload' });
  assert.equal(bad.kind, 'bad_request');
  assert.equal(bad.rotate, false);
  assert.equal(bad.retry, false);

  const transient = classifyError({ status: 503, message: 'backend unavailable' });
  assert.equal(transient.kind, 'transient');
  assert.equal(transient.retry, true);

  const network = classifyError(Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }));
  assert.equal(network.kind, 'transient');

  const unknown = classifyError(new Error('???'));
  assert.equal(unknown.rotate, false);
});

test('parseSlotKeys dedupes and reads GEMINI_API_KEYS', () => {
  const slots = parseSlotKeys({
    GEMINI_API_KEY_1: 'a',
    GEMINI_API_KEY_2: '',
    GEMINI_API_KEY_3: 'a',
    GEMINI_API_KEYS: 'b, c ,,',
  });
  assert.deepEqual(
    slots.map((entry) => [entry.slot, entry.key]),
    [
      [1, 'a'],
      [6, 'b'],
      [7, 'c'],
    ],
  );
});

test('rotation moves to the next healthy key on 429', async () => {
  const { pool } = makePool({ GEMINI_API_KEY_1: 'key-one', GEMINI_API_KEY_2: 'key-two', GEMINI_API_KEY_3: 'key-three' });
  const seen = [];
  const result = await pool.runWithRotation(async ({ slot }) => {
    seen.push(slot);
    if (slot === 1) {
      const err = new Error('rate limited');
      err.status = 429;
      throw err;
    }
    return `ok-${slot}`;
  });
  assert.equal(seen[0], 1);
  assert.notEqual(result.slot, 1);
  assert.match(result.result, /^ok-/);
  assert.equal(pool.getSlot(1).status, 'cooldown');
  assert.equal(pool.getKeyStatusSummary()[0].status, 'cooldown');
  assert.ok(pool.getKeyStatusSummary()[0].cooldownRemainingMs > 0);
});

test('an invalid key is disabled and nothing is retried', async () => {
  const { pool } = makePool({ GEMINI_API_KEY_1: 'bad-key', GEMINI_API_KEY_2: 'good-key' });
  await assert.rejects(
    pool.runWithRotation(async ({ slot }) => {
      if (slot === 1) {
        const err = new Error('API_KEY_INVALID');
        err.status = 401;
        throw err;
      }
      return 'unexpected';
    }),
    /API_KEY_INVALID|api key/i,
  );
  assert.equal(pool.getSlot(1).status, 'disabled');
  assert.equal(pool.getKeyStatusSummary()[0].status, 'disabled');
});

test('a 400 returns the error without rotating', async () => {
  const { pool } = makePool({ GEMINI_API_KEY_1: 'k1', GEMINI_API_KEY_2: 'k2' });
  let calls = 0;
  await assert.rejects(
    pool.runWithRotation(async () => {
      calls += 1;
      const err = new Error('invalid payload');
      err.status = 400;
      throw err;
    }),
    /invalid payload/,
  );
  assert.equal(calls, 1);
  assert.equal(pool.getKeyStatusSummary()[0].status, 'healthy');
});

test('transient failures retry a bounded number of times', async () => {
  const { pool } = makePool({ GEMINI_API_KEY_1: 'k1' });
  let calls = 0;
  await assert.rejects(
    pool.runWithRotation(async () => {
      calls += 1;
      const err = new Error('backend down');
      err.status = 503;
      throw err;
    }),
    /backend down/,
  );
  assert.equal(calls, 3);
  assert.equal(pool.getKeyStatusSummary()[0].status, 'healthy');
});

test('hot reload applies keys immediately and resets rotated slots', async () => {
  const { pool } = makePool({ GEMINI_API_KEY_1: 'old-key' });
  const bad = await pool.runWithRotation(async ({ slot }) => {
    const err = new Error('API_KEY_INVALID');
    err.status = 401;
    throw err;
  }).catch((err) => err);
  assert.ok(bad instanceof Error);
  assert.equal(pool.getSlot(1).status, 'disabled');

  pool.reloadKeys({ GEMINI_API_KEY_1: 'brand-new-key' });
  const summary = pool.getKeyStatusSummary();
  assert.equal(summary[0].status, 'healthy');
  assert.equal(summary[0].masked, '****-key');
  assert.equal(summary[1].configured, false);
});

test('saveEnvKeys writes .env atomically and applies without restart', () => {
  const { pool, envPath } = makePool({});
  const result = pool.saveEnvKeys({ GEMINI_API_KEY_1: 'AIza-from-settings', GEMINI_API_KEY_9: 'ignored' });
  assert.deepEqual(result.updated, ['GEMINI_API_KEY_1']);
  assert.match(fs.readFileSync(envPath, 'utf8'), /^GEMINI_API_KEY_1=AIza-from-settings$/m);
  assert.equal(pool.getKeyStatusSummary()[0].configured, true);
  assert.equal(pool.hasKeys(), true);
});

test('zero keys means onboarding mode', async () => {
  const { pool } = makePool({});
  assert.equal(pool.hasKeys(), false);
  await assert.rejects(pool.runWithRotation(async () => 'nope'), /no_api_key/);
});

test('validateKey reports validity without leaking the key', async () => {
  const { pool } = makePool(
    { GEMINI_API_KEY_1: 'k1' },
    {
      validateFn: async (key) => {
        if (key === 'good-key') return { valid: true };
        throw Object.assign(new Error('API_KEY_INVALID'), { status: 401 });
      },
    },
  );
  assert.deepEqual(await pool.validateKey('good-key'), { valid: true });
  assert.deepEqual(await pool.validateKey('bad-key'), { valid: false, error: 'invalid_api_key' });
  assert.deepEqual(await pool.validateKey(''), { valid: false, error: 'empty_key' });
});