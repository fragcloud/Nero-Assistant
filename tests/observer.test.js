'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NERO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-observer-'));
process.env.NERO_ECHO_LOGS = '0';

const { openDatabase } = require('../server/db');
const {
  createObserver,
  classifyCategory,
  sanitizeTitle,
  normalizeProcessName,
} = require('../server/observer');

function makeConfig(overrides = {}) {
  return {
    privacy: { observer_enabled: true, store_window_titles: false, ...(overrides.privacy || {}) },
    screen_share: {
      privacy: {
        process_blacklist: ['1password.exe', 'bitwarden.exe'],
        title_patterns: ['InPrivate', 'Incognito'],
      },
    },
    apps: overrides.apps || {},
  };
}

function setup(overrides = {}) {
  const db = openDatabase(':memory:');
  let clock = 1_700_000_000_000;
  const config = makeConfig(overrides);
  const observer = createObserver({
    db,
    getConfig: () => config,
    now: () => clock,
    heartbeatMs: 2_000,
  });
  const advance = (ms) => {
    clock += ms;
  };
  return { db, observer, config, advance, clock: () => clock };
}

test('coalesces consecutive samples of the same app into one redacted block', () => {
  const { db, observer, advance } = setup();
  try {
    assert.equal(observer.observe({ app: 'Code', process: 'code.exe', title: 'secret.ts', idle_sec: 0 }).logged, true);
    advance(2_000);
    const second = observer.observe({ app: 'Code', process: 'code.exe', title: 'secret.ts', idle_sec: 0 });
    assert.equal(second.coalesced, true);
    advance(2_000);
    observer.observe({ app: 'Code', process: 'code.exe', idle_sec: 0 });
    advance(2_000);
    observer.observe({ app: 'Chrome', process: 'chrome.exe', idle_sec: 0 });

    const rows = db.prepare('SELECT * FROM activity_log ORDER BY id').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].app_name, 'Code');
    assert.equal(rows[0].category, 'coding');
    assert.equal(rows[0].window_title, null, 'titles are not stored by default');
    assert.equal(rows[0].duration_sec, 6, 'three 2s samples + heartbeat');
    assert.equal(rows[0].hour_of_day >= 0 && rows[0].hour_of_day <= 23, true);
    assert.equal(rows[0].day_of_week >= 0 && rows[0].day_of_week <= 6, true);
  } finally {
    db.close();
  }
});

test('idle over 300s is away and logs nothing', () => {
  const { db, observer, advance } = setup();
  try {
    observer.observe({ app: 'Code', process: 'code.exe', idle_sec: 0 });
    advance(2_000);
    const away = observer.observe({ app: 'Code', process: 'code.exe', idle_sec: 301 });
    assert.equal(away.reason, 'away');
    observer.flush();
    const apps = db.prepare('SELECT app_name, duration_sec FROM activity_log').all();
    assert.deepEqual(apps, [{ app_name: 'Code', duration_sec: 2 }]);
  } finally {
    db.close();
  }
});

test('privacy blacklist skips the window entirely (no app name, no title)', () => {
  const { db, observer } = setup();
  try {
    const blockedProcess = observer.observe({ app: '1Password', process: '1Password.exe', idle_sec: 0 });
    assert.equal(blockedProcess.reason, 'privacy_blacklist');
    const blockedTitle = observer.observe({ app: 'Chrome', process: 'chrome.exe', title: 'Search - InPrivate', idle_sec: 0 });
    assert.equal(blockedTitle.reason, 'privacy_blacklist');
    const blockedVault = observer.observe({ app: 'KeePass', process: 'keepass.exe', idle_sec: 0 });
    // keepass is not in this test's blacklist (only screen_share.privacy config counts)
    assert.equal(blockedVault.reason, undefined);
    observer.flush();
    const rows = db.prepare('SELECT app_name FROM activity_log').all();
    assert.deepEqual(rows, [{ app_name: 'KeePass' }]);
    assert.equal(observer.recentActivity().some((row) => /1Password|InPrivate/.test(row.app_name)), false);
  } finally {
    db.close();
  }
});

test('titles are redacted when store_window_titles is enabled', () => {
  const { db, observer, advance } = setup({ privacy: { store_window_titles: true } });
  try {
    const title =
      'Inbox - user@example.com - order 1234567890123 https://example.com/x?token=abcdef key AIzaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    observer.observe({ app: 'Chrome', process: 'chrome.exe', title, idle_sec: 0 });
    advance(2_000);
    observer.flush();
    const row = db.prepare('SELECT window_title FROM activity_log').get();
    assert.ok(row.window_title.length <= 200);
    assert.ok(!row.window_title.includes('user@example.com'));
    assert.ok(!row.window_title.includes('1234567890123'));
    assert.ok(!row.window_title.includes('token=abcdef'));
    assert.ok(!row.window_title.includes('AIzaAAAAAAAA'));
    assert.match(row.window_title, /\[REDACTED/);
  } finally {
    db.close();
  }
});

test('sanitizeTitle strips query strings, emails, long digit runs and control chars', () => {
  const clean = sanitizeTitle('Doc https://x.test/a?secret=1\u0007 user@mail.com 9876543210');
  assert.ok(!clean.includes('secret=1'));
  assert.ok(!clean.includes('user@mail.com'));
  assert.ok(!clean.includes('9876543210'));
  assert.ok(!/\u0007/.test(clean));
});

test('toggling observer_enabled off stops logging immediately', () => {
  const { db, observer, config, advance } = setup();
  try {
    observer.observe({ app: 'Code', process: 'code.exe', idle_sec: 0 });
    advance(2_000);
    config.privacy.observer_enabled = false;
    const off = observer.observe({ app: 'Code', process: 'code.exe', idle_sec: 0 });
    assert.equal(off.reason, 'observer_disabled');
    advance(2_000);
    observer.observe({ app: 'Chrome', process: 'chrome.exe', idle_sec: 0 });
    observer.flush();
    const rows = db.prepare('SELECT app_name FROM activity_log').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].app_name, 'Code', 'the block before disabling was flushed, nothing after');
  } finally {
    db.close();
  }
});

test('retention purge removes old activity and sequences but keeps recent rows', () => {
  const { db, observer, clock } = setup();
  try {
    const base = clock();
    const old = new Date(base - 90 * 86_400_000).toISOString();
    const recent = new Date(base - 1_000).toISOString();
    db.prepare(
      `INSERT INTO activity_log (at, hour_of_day, day_of_week, app_name, window_title, category, duration_sec)
       VALUES (?, 10, 1, 'Old', NULL, 'other', 5)`,
    ).run(old);
    db.prepare(
      `INSERT INTO activity_log (at, hour_of_day, day_of_week, app_name, window_title, category, duration_sec)
       VALUES (?, 10, 1, 'New', NULL, 'coding', 5)`,
    ).run(recent);
    db.prepare('INSERT INTO app_sequences (at, sequence_key, apps_json) VALUES (?, ?, ?)').run(old, 'Old+Thing', '["Old","Thing"]');
    db.prepare('INSERT INTO app_sequences (at, sequence_key, apps_json) VALUES (?, ?, ?)').run(recent, 'New+Thing', '["New","Thing"]');

    const deleted = observer.pruneActivity(60);
    assert.equal(deleted, 2);
    assert.deepEqual(
      db.prepare('SELECT app_name FROM activity_log').all().map((row) => row.app_name),
      ['New'],
    );
    assert.deepEqual(
      db.prepare('SELECT sequence_key FROM app_sequences').all().map((row) => row.sequence_key),
      ['New+Thing'],
    );
  } finally {
    db.close();
  }
});

test('wipeActivity empties activity, sequences and habit suggestions', () => {
  const { db, observer } = setup();
  try {
    observer.observe({ app: 'Code', process: 'code.exe', idle_sec: 0 });
    observer.observe({ app: 'Chrome', process: 'chrome.exe', idle_sec: 0 });
    observer.flush();
    db.prepare("INSERT INTO habit_suggestions (sequence_key, state, created_at) VALUES ('a+b', 'pending', ?)").run(
      new Date().toISOString(),
    );
    const result = observer.wipeActivity();
    assert.ok(result.activity >= 1);
    assert.ok(result.sequences >= 1);
    assert.equal(result.suggestions, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activity_log').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM app_sequences').get().n, 0);
  } finally {
    db.close();
  }
});

test('workflow co-occurrence records canonical sorted sequences once per window', () => {
  const { db, observer, advance } = setup();
  try {
    observer.observe({ app: 'Code', process: 'code.exe', idle_sec: 0 });
    advance(2_000);
    observer.observe({ app: 'Chrome', process: 'chrome.exe', idle_sec: 0 });
    advance(2_000);
    observer.observe({ app: 'Terminal', process: 'wt.exe', idle_sec: 0 });
    advance(2_000);
    // Re-open Chrome in the same 5-minute bucket -> same canonical key, not duplicated.
    observer.observe({ app: 'Chrome', process: 'chrome.exe', idle_sec: 0 });

    const rows = db.prepare('SELECT sequence_key, apps_json FROM app_sequences ORDER BY id').all();
    assert.equal(rows.length, 2, 'Code+Chrome, then Chrome+Code+Terminal');
    assert.equal(rows[0].sequence_key, 'Chrome+Code');
    assert.deepEqual(JSON.parse(rows[0].apps_json), ['Chrome', 'Code']);
    assert.equal(rows[1].sequence_key, 'Chrome+Code+Terminal');
  } finally {
    db.close();
  }
});

test('classifyCategory maps process names and honors config.apps overrides', () => {
  assert.equal(classifyCategory('code.exe'), 'coding');
  assert.equal(classifyCategory('C:\\Program Files\\Brave\\brave.exe'), 'browser');
  assert.equal(classifyCategory('unknown.exe'), 'other');
  assert.equal(classifyCategory('foo.exe', 'Foo', { 'foo.exe': 'gaming' }), 'gaming');
  assert.equal(classifyCategory('foo.exe', 'Foo', { 'foo.exe': 'nonsense' }), 'other');
  assert.equal(normalizeProcessName('C:\\Windows\\System32\\cmd.EXE'), 'cmd.exe');
});