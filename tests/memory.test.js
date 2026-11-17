'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { openDatabase } = require('../server/db');
const { createMemoryEngine, normalize, jaccard, toFtsQuery } = require('../server/memory');

function makeEngine() {
  const db = openDatabase(':memory:');
  const engine = createMemoryEngine({
    db,
    getConfig: () => ({ privacy: { redact_sensitive_context: true }, owner: { nickname: 'Nero Owner', timezone: 'Asia/Jakarta' }, assistant: { name: 'Nero' } }),
    now: () => new Date('2026-11-17T09:00:00.000Z'),
  });
  return { db, engine };
}

function count(db) {
  return db.prepare('SELECT COUNT(*) AS c FROM memories').get().c;
}

test('normalize/jaccard helpers behave', () => {
  assert.equal(normalize('  Hello,   WORLD!! '), 'hello world');
  assert.ok(jaccard('deploy backend service', 'deploy backend service') === 1);
  assert.ok(jaccard('a b c', 'x y z') === 0);
  assert.equal(toFtsQuery('  '), null);
  assert.match(toFtsQuery('kuber cluster'), /"kuber"\* OR "cluster"\*/);
});

test('100 upserts stay incremental: stable row ids, no wipe', () => {
  const { db, engine } = makeEngine();
  try {
    const ids = [];
    for (let i = 0; i < 100; i += 1) {
      const token = (i * 7919 + 104729).toString(36) + 'z';
      const result = engine.remember({ fact: `ledger entry ${i} ${token}` });
      assert.equal(result.created, true, `entry ${i} should be new`);
      ids.push(result.memory.id);
    }
    assert.equal(count(db), 100);
    assert.equal(new Set(ids).size, 100);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'row ids are monotonically increasing');

    const firstId = ids[0];
    engine.remember({ fact: 'something completely unrelated here' });
    assert.deepEqual(engine.listMemories({ limit: 500 }).map((m) => m.id).includes(firstId), true);
    assert.equal(count(db), 101);
  } finally {
    db.close();
  }
});

test('FTS finds prefix matches', () => {
  const { db, engine } = makeEngine();
  try {
    engine.remember({ fact: 'kubernetes cluster runs on port 6443' });
    const hits = engine.search('kuber');
    assert.equal(hits.length, 1);
    assert.match(hits[0].fact, /kubernetes/);
  } finally {
    db.close();
  }
});

test('exact duplicates bump confidence instead of inserting', () => {
  const { db, engine } = makeEngine();
  try {
    const first = engine.remember({ fact: 'The deploy server is alpha', confidence: 0.6 });
    const second = engine.remember({ fact: '  the   DEPLOY server is alpha!  ' });
    assert.equal(second.created, false);
    assert.equal(second.merged, 'exact');
    assert.equal(second.memory.id, first.memory.id);
    assert.ok(second.memory.confidence > first.memory.confidence);
    assert.equal(count(db), 1);
  } finally {
    db.close();
  }
});

test('near-duplicates (Jaccard >= 0.8) merge into one row', () => {
  const { db, engine } = makeEngine();
  try {
    const first = engine.remember({ fact: 'deploy the backend service to staging cluster using helm charts nightly' });
    const second = engine.remember({ fact: 'deploy the backend service to staging cluster using helm charts weekly' });
    assert.equal(second.created, false);
    assert.equal(second.merged, 'near_duplicate');
    assert.equal(second.memory.id, first.memory.id);
    assert.equal(count(db), 1);
  } finally {
    db.close();
  }
});

test('M1 core memories select pinned + preference/rule/alias only', () => {
  const { db, engine } = makeEngine();
  try {
    engine.remember({ fact: 'prefers dark mode', category: 'preference' });
    engine.remember({ fact: 'always answer in Indonesian', category: 'rule', pinned: true });
    engine.remember({ fact: 'the office coffee machine is on floor 3', category: 'fact' });
    const core = engine.coreMemories();
    assert.equal(core.length, 2);
    assert.ok(core.every((m) => m.pinned || ['preference', 'rule', 'alias'].includes(m.category)));
  } finally {
    db.close();
  }
});

test('delta memories skip already injected ids', () => {
  const { db, engine } = makeEngine();
  try {
    engine.remember({ fact: 'postgres backups land in the nas share' });
    engine.remember({ fact: 'postgres migrations run through npm scripts' });
    const injected = new Set([engine.search('postgres')[0].id]);
    const delta = engine.getDeltaMemories('postgres', injected, { k: 5 });
    assert.equal(delta.length, 1);
    assert.ok(!injected.has(delta[0].id));
  } finally {
    db.close();
  }
});

test('rewindTimeline truncates from the target id', () => {
  const { db, engine } = makeEngine();
  try {
    const first = engine.appendTimeline({ role: 'user', text: 'one' });
    const second = engine.appendTimeline({ role: 'assistant', text: 'two' });
    engine.appendTimeline({ role: 'user', text: 'three' });
    assert.equal(engine.getTimeline(10).length, 3);
    const removed = engine.rewindTimeline(second);
    assert.equal(removed, 2);
    const left = engine.getTimeline(10);
    assert.equal(left.length, 1);
    assert.equal(left[0].id, first);
  } finally {
    db.close();
  }
});

test('redactSensitive runs before the DB write', () => {
  const { db, engine } = makeEngine();
  try {
    const key = `AIza${'B'.repeat(35)}`;
    const result = engine.remember({ fact: `my gemini key is ${key}` });
    assert.ok(!result.memory.fact.includes(key));
    assert.match(result.memory.fact, /\[REDACTED:GEMINI_KEY\]/);
    const stored = db.prepare('SELECT fact FROM memories WHERE id = ?').get(result.memory.id).fact;
    assert.ok(!stored.includes(key));

    engine.appendTimeline({ role: 'user', text: `here: OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz` });
    const turn = engine.getTimeline(1)[0];
    assert.ok(!turn.text.includes('sk-abcdefghijklmnopqrstuvwxyz'));
    assert.match(turn.text, /\[REDACTED:/);
  } finally {
    db.close();
  }
});

test('update, supersede, forget and wipe work', () => {
  const { db, engine } = makeEngine();
  try {
    const oldMemory = engine.remember({ fact: 'deploy target is heroku' });
    const newMemory = engine.remember({ fact: 'deploy target moved to fly.io' });

    const updated = engine.updateMemory(oldMemory.memory.id, { pinned: true, tags: ['deploy'] });
    assert.equal(updated.pinned, true);
    assert.deepEqual(updated.tags, ['deploy']);

    const superseded = engine.supersede(oldMemory.memory.id, newMemory.memory.id);
    assert.equal(superseded.status, 'archived');
    assert.equal(superseded.supersededBy, newMemory.memory.id);

    assert.equal(engine.forget(oldMemory.memory.id), true);
    assert.equal(engine.forget(oldMemory.memory.id), false);
    assert.equal(count(db), 1);

    engine.remember({ fact: 'another memory to wipe' });
    const wiped = engine.wipeMemories();
    assert.equal(wiped.memories, 2);
    assert.equal(count(db), 0);
  } finally {
    db.close();
  }
});

test('buildContextPacket includes identity, M1 memories and recent timeline', () => {
  const { db, engine } = makeEngine();
  try {
    engine.remember({ fact: 'prefers concise answers', category: 'preference' });
    engine.appendTimeline({ role: 'user', text: 'hello' });
    engine.appendTimeline({ role: 'assistant', text: 'hi' });
    const packet = engine.buildContextPacket({ query: 'concise' });
    assert.equal(packet.assistant.name, 'Nero');
    assert.equal(packet.owner.nickname, 'Nero Owner');
    assert.equal(packet.owner.timezone, 'Asia/Jakarta');
    assert.ok(packet.coreMemories.length >= 1);
    assert.equal(packet.timeline.length, 2);
    assert.ok(packet.localTime);
  } finally {
    db.close();
  }
});

test('exportBackupJson returns memories and timeline', () => {
  const { db, engine } = makeEngine();
  try {
    engine.remember({ fact: 'backup me' });
    engine.appendTimeline({ role: 'user', text: 'hello' });
    const backup = engine.exportBackupJson();
    assert.equal(backup.memories.length, 1);
    assert.equal(backup.timeline.length, 1);
  } finally {
    db.close();
  }
});