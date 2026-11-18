'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { openDatabase, migrate, migrations } = require('../server/db');

test('a fresh database reaches user_version 3 and has every v1 + v2 + v3 table', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-db-'));
  const db = openDatabase(path.join(dir, 'nero.db'));
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 3);
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name")
      .all()
      .map((row) => row.name);
    for (const expected of [
      'memories',
      'memories_fts',
      'timeline',
      'telemetry',
      'meta',
      'allow_rules',
      'mcp_servers',
      'activity_log',
      'app_sequences',
      'habit_suggestions',
      'persona_history',
      'routing_hints',
      'triggers',
      'miner_runs',
    ]) {
      assert.ok(tables.includes(expected), `missing table ${expected}`);
    }
  } finally {
    db.close();
  }
});

test('migrations are idempotent (running twice is a no-op)', () => {
  const db = openDatabase(':memory:');
  try {
    const second = migrate(db);
    assert.deepEqual(second.applied, []);
    assert.equal(second.to, 3);

    const third = migrate(db);
    assert.deepEqual(third.applied, []);
    assert.equal(third.to, migrations.at(-1).version);
  } finally {
    db.close();
  }
});

test('a raw v0 database is migrated cleanly through v1, v2 and v3', () => {
  const db = new Database(':memory:');
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 0);
    const result = migrate(db);
    assert.deepEqual(result.applied, [1, 2, 3]);
    assert.equal(result.to, 3);
  } finally {
    db.close();
  }
});

test('FTS triggers index inserts, updates and deletes', () => {
  const db = openDatabase(':memory:');
  try {
    const info = db
      .prepare(
        `INSERT INTO memories (fact, normalized, category, tags, source, confidence, pinned, status, created_at)
         VALUES (?, ?, 'fact', '[]', 'user', 0.7, 0, 'active', ?)`,
      )
      .run('kubernetes cluster runs in staging', 'kubernetes cluster runs in staging', new Date().toISOString());

    const hits = db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH '\"kuber\"*'").all();
    assert.deepEqual(hits.map((h) => h.rowid), [Number(info.lastInsertRowid)]);

    db.prepare('UPDATE memories SET fact = ?, normalized = ? WHERE id = ?').run(
      'postgres cluster runs in staging',
      'postgres cluster runs in staging',
      info.lastInsertRowid,
    );
    assert.equal(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'kuber'").all().length, 0);
    assert.equal(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'postgres'").all().length, 1);

    db.prepare('DELETE FROM memories WHERE id = ?').run(info.lastInsertRowid);
    assert.equal(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'postgres'").all().length, 0);
  } finally {
    db.close();
  }
});