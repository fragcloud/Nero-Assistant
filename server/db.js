'use strict';

/**
 * SQLite SSOT: WAL, `PRAGMA user_version` migration runner.
 * Migration v1 comes from INTERFACES.md §5. Later sessions append v2/v3 and never
 * edit a released migration.
 */

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const paths = require('./paths');

const migrations = [
  {
    version: 1,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          fact          TEXT NOT NULL,
          normalized    TEXT NOT NULL,
          category      TEXT NOT NULL DEFAULT 'fact',
          tags          TEXT NOT NULL DEFAULT '[]',
          source        TEXT NOT NULL DEFAULT 'user',
          confidence    REAL NOT NULL DEFAULT 0.7,
          pinned        INTEGER NOT NULL DEFAULT 0,
          status        TEXT NOT NULL DEFAULT 'active',
          superseded_by INTEGER REFERENCES memories(id) ON DELETE SET NULL,
          use_count     INTEGER NOT NULL DEFAULT 0,
          created_at    TEXT NOT NULL,
          last_used_at  TEXT
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_normalized ON memories(normalized);
        CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status, pinned, category);

        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          fact, tags, category,
          content='memories',
          content_rowid='id',
          tokenize='unicode61 remove_diacritics 2'
        );

        CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, fact, tags, category)
          VALUES (new.id, new.fact, new.tags, new.category);
        END;

        CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, fact, tags, category)
          VALUES ('delete', old.id, old.fact, old.tags, old.category);
        END;

        CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, fact, tags, category)
          VALUES ('delete', old.id, old.fact, old.tags, old.category);
          INSERT INTO memories_fts(rowid, fact, tags, category)
          VALUES (new.id, new.fact, new.tags, new.category);
        END;

        CREATE TABLE IF NOT EXISTS timeline (
          id   INTEGER PRIMARY KEY AUTOINCREMENT,
          at   TEXT NOT NULL,
          role TEXT NOT NULL,
          text TEXT NOT NULL,
          meta TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_timeline_at ON timeline(at);

        CREATE TABLE IF NOT EXISTS telemetry (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          at            TEXT NOT NULL,
          day           TEXT NOT NULL,
          provider      TEXT,
          model         TEXT,
          key_slot      INTEGER,
          call_type     TEXT,
          complexity    TEXT,
          input_tokens  INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          latency_ms    INTEGER,
          status        TEXT,
          error_code    TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_telemetry_day ON telemetry(day);
        CREATE INDEX IF NOT EXISTS idx_telemetry_slot ON telemetry(key_slot, day);
        CREATE INDEX IF NOT EXISTS idx_telemetry_model ON telemetry(model, day);

        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT
        );
      `);
    },
  },
  {
    version: 2,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS allow_rules (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          tool        TEXT NOT NULL,
          arg_pattern TEXT NOT NULL DEFAULT '*',
          created_at  TEXT NOT NULL,
          revoked_at  TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_allow_rules_tool ON allow_rules(tool, revoked_at);

        CREATE TABLE IF NOT EXISTS mcp_servers (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          name              TEXT NOT NULL UNIQUE,
          transport         TEXT NOT NULL,
          command_or_url    TEXT NOT NULL,
          args_json         TEXT NOT NULL DEFAULT '[]',
          env_keys_json     TEXT NOT NULL DEFAULT '[]',
          enabled           INTEGER NOT NULL DEFAULT 0,
          sha256_or_version TEXT,
          created_at        TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_mcp_servers_enabled ON mcp_servers(enabled);
      `);
    },
  },
  {
    version: 3,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS activity_log (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          at           TEXT NOT NULL,
          hour_of_day  INTEGER NOT NULL,
          day_of_week  INTEGER NOT NULL,
          app_name     TEXT NOT NULL,
          window_title TEXT,
          category     TEXT NOT NULL DEFAULT 'other',
          duration_sec INTEGER NOT NULL DEFAULT 0
        );

        CREATE INDEX IF NOT EXISTS idx_activity_at ON activity_log(at);
        CREATE INDEX IF NOT EXISTS idx_activity_category ON activity_log(category, hour_of_day);
        CREATE INDEX IF NOT EXISTS idx_activity_app ON activity_log(app_name);

        CREATE TABLE IF NOT EXISTS app_sequences (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          at           TEXT NOT NULL,
          sequence_key TEXT NOT NULL,
          apps_json    TEXT NOT NULL DEFAULT '[]'
        );

        CREATE INDEX IF NOT EXISTS idx_app_sequences_key ON app_sequences(sequence_key, at);

        CREATE TABLE IF NOT EXISTS habit_suggestions (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          sequence_key TEXT NOT NULL UNIQUE,
          state        TEXT NOT NULL DEFAULT 'pending',
          created_at   TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_habit_suggestions_state ON habit_suggestions(state);

        CREATE TABLE IF NOT EXISTS persona_history (
          id     INTEGER PRIMARY KEY AUTOINCREMENT,
          at     TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'miner',
          json   TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending'
        );

        CREATE INDEX IF NOT EXISTS idx_persona_history_active ON persona_history(active, status);

        CREATE TABLE IF NOT EXISTS routing_hints (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          at               TEXT NOT NULL,
          pattern          TEXT NOT NULL,
          preferred_target TEXT NOT NULL,
          reason           TEXT NOT NULL DEFAULT '',
          status           TEXT NOT NULL DEFAULT 'proposed',
          active           INTEGER NOT NULL DEFAULT 0
        );

        CREATE INDEX IF NOT EXISTS idx_routing_hints_active ON routing_hints(active, status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_routing_hints_dedupe ON routing_hints(pattern, preferred_target);

        CREATE TABLE IF NOT EXISTS triggers (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          type         TEXT NOT NULL,
          spec_json    TEXT NOT NULL,
          enabled      INTEGER NOT NULL DEFAULT 1,
          created_by   TEXT NOT NULL DEFAULT 'user',
          cooldown_sec INTEGER NOT NULL DEFAULT 300,
          last_run_at  TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_triggers_enabled ON triggers(enabled, type);

        CREATE TABLE IF NOT EXISTS miner_runs (
          id      INTEGER PRIMARY KEY AUTOINCREMENT,
          at      TEXT NOT NULL,
          status  TEXT NOT NULL,
          summary TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_miner_runs_at ON miner_runs(at);
      `);
    },
  },
];

/**
 * Open a database, apply pragmas and run pending migrations.
 * @param {string} [file] defaults to ~/.nero/data/nero.db (":memory:" is supported by tests)
 */
function openDatabase(file = paths.DB_PATH) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

/** Apply all migrations newer than `PRAGMA user_version`. Idempotent. */
function migrate(db) {
  const current = db.pragma('user_version', { simple: true });
  const applied = [];
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    const run = db.transaction(() => {
      migration.up(db);
      db.pragma(`user_version = ${migration.version}`);
    });
    run();
    applied.push(migration.version);
  }
  return { from: current, to: db.pragma('user_version', { simple: true }), applied };
}

let singleton = null;

function getDb() {
  if (!singleton) singleton = openDatabase(paths.DB_PATH);
  return singleton;
}

function closeDb() {
  if (singleton) {
    try {
      singleton.close();
    } catch {
      /* already closed */
    }
    singleton = null;
  }
}

module.exports = { migrations, openDatabase, migrate, getDb, closeDb };