'use strict';

/**
 * Memory engine (M1/M2/M3) over the SQLite SSOT.
 *
 * Every write and every context packet passes through security.redactSensitive()
 * first (INTERFACES.md §1). FTS5 stays in sync through DB triggers; we never
 * rewrite whole tables.
 *
 * All public functions accept an injected db/config so tests stay isolated.
 */

const { getDb } = require('./db');
const { redactSensitive } = require('./security');
const { resolveTimezone } = require('./knowledge');

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'it', 'on', 'for', 'with', 'that', 'this', 'i', 'my',
  'yang', 'dan', 'di', 'ke', 'dari', 'itu', 'untuk', 'saya', 'aku', 'adalah', 'ada', 'dengan', 'ini',
]);

/** Lowercase, NFKC, strip punctuation, collapse whitespace. */
function normalize(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text) {
  return normalize(text).split(' ').filter((token) => token.length > 0);
}

function keywordSet(text, { dropStopwords = false } = {}) {
  const tokens = tokenize(text);
  const filtered = dropStopwords ? tokens.filter((t) => !STOPWORDS.has(t)) : tokens;
  return new Set(filtered.length > 0 ? filtered : tokens);
}

/** Jaccard similarity of two token sets. */
function jaccard(a, b) {
  const setA = a instanceof Set ? a : keywordSet(a, { dropStopwords: true });
  const setB = b instanceof Set ? b : keywordSet(b, { dropStopwords: true });
  if (setA.size === 0 && setB.size === 0) return 1;
  let intersection = 0;
  for (const token of setA) if (setB.has(token)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Turn free text into a safe FTS5 prefix query. Empty input yields null. */
function toFtsQuery(text) {
  const tokens = tokenize(text).filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(' OR ');
}

function recencyDecay(isoDate, now) {
  const ts = Date.parse(isoDate || '') || 0;
  if (!ts) return 0;
  const ageDays = Math.max(0, (now.getTime() - ts) / 86_400_000);
  return Math.exp(-ageDays / 30);
}

function useCountBoost(useCount) {
  const n = Math.max(0, Number(useCount) || 0);
  return Math.min(1, Math.log1p(n) / Math.log1p(20));
}

/**
 * Default M2 scorer. Pure and swappable so embeddings can plug in later
 * (`search(query, { scoreFn })` or `engine.search(query, { scoreFn })`).
 * @param {object} row memory row
 * @param {{queryTokens: Set<string>, maxBm25: number, now: Date}} ctx
 */
function defaultScoreFn(row, ctx) {
  const bm25 = Math.abs(Number(row.rank) || 0);
  const bm25Norm = ctx.maxBm25 > 0 ? Math.min(1, bm25 / ctx.maxBm25) : 0;
  const overlap = jaccard(ctx.queryTokens, keywordSet(row.fact, { dropStopwords: true }));
  const recency = recencyDecay(row.created_at, ctx.now);
  const useBoost = useCountBoost(row.use_count);
  return 0.5 * bm25Norm + 0.25 * overlap + 0.15 * recency + 0.1 * useBoost;
}

function parseTags(value) {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function shapeRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    fact: row.fact,
    normalized: row.normalized,
    category: row.category,
    tags: parseTags(row.tags),
    source: row.source,
    confidence: row.confidence,
    pinned: row.pinned === 1 || row.pinned === true,
    status: row.status,
    supersededBy: row.superseded_by,
    useCount: row.use_count,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    ...(row.score !== undefined ? { score: row.score } : {}),
  };
}

const DEFAULT_CONFIG = { privacy: { redact_sensitive_context: true } };

/**
 * @param {object} opts
 * @param {import('better-sqlite3').Database} [opts.db]
 * @param {() => object} [opts.getConfig]
 * @param {() => Date} [opts.now]
 */
function createMemoryEngine({ db = getDb(), getConfig = () => DEFAULT_CONFIG, now = () => new Date() } = {}) {
  const stmt = {
    insert: db.prepare(`
      INSERT INTO memories (fact, normalized, category, tags, source, confidence, pinned, status, created_at, last_used_at)
      VALUES (@fact, @normalized, @category, @tags, @source, @confidence, @pinned, @status, @created_at, @last_used_at)
    `),
    byNormalized: db.prepare('SELECT * FROM memories WHERE normalized = ?'),
    byId: db.prepare('SELECT * FROM memories WHERE id = ?'),
    bump: db.prepare(
      'UPDATE memories SET confidence = MIN(1, confidence + 0.05), use_count = use_count + 1, last_used_at = ? WHERE id = ?',
    ),
    hardDelete: db.prepare('DELETE FROM memories WHERE id = ?'),
    meta: db.prepare('SELECT * FROM memories WHERE status = \'active\' AND (pinned = 1 OR category IN (\'preference\',\'rule\',\'alias\')) ORDER BY pinned DESC, confidence DESC, use_count DESC'),
    recentActive: db.prepare('SELECT * FROM memories WHERE status = ? ORDER BY created_at DESC LIMIT ?'),
    allActive: db.prepare('SELECT * FROM memories WHERE status = ? ORDER BY pinned DESC, created_at DESC LIMIT ? OFFSET ?'),
    timelineInsert: db.prepare('INSERT INTO timeline (at, role, text, meta) VALUES (?, ?, ?, ?)'),
    timelineRecent: db.prepare('SELECT * FROM timeline ORDER BY id DESC LIMIT ?'),
    timelineRewind: db.prepare('DELETE FROM timeline WHERE id >= ?'),
    timelinePrune: db.prepare('DELETE FROM timeline WHERE at < ?'),
  };

  function shouldRedact() {
    const cfg = getConfig() || DEFAULT_CONFIG;
    return !cfg.privacy || cfg.privacy.redact_sensitive_context !== false;
  }

  function scrub(text) {
    const value = String(text ?? '');
    return shouldRedact() ? redactSensitive(value) : value;
  }

  function nowIso() {
    return now().toISOString();
  }

  function ftsCandidates(query, limit, includeArchived) {
    const match = toFtsQuery(query);
    if (!match) return [];
    const sql = `
      SELECT m.*, bm25(memories_fts) AS rank
        FROM memories_fts
        JOIN memories m ON m.id = memories_fts.rowid
       WHERE memories_fts MATCH ?
         ${includeArchived ? '' : "AND m.status = 'active'"}
       ORDER BY rank
       LIMIT ?`;
    try {
      return db.prepare(sql).all(match, limit);
    } catch {
      return [];
    }
  }

  function scoreRows(rows, query, scoreFn) {
    const ctx = {
      queryTokens: keywordSet(query, { dropStopwords: true }),
      maxBm25: rows.reduce((max, row) => Math.max(max, Math.abs(Number(row.rank) || 0)), 0),
      now: now(),
    };
    return rows
      .map((row) => ({ ...row, score: scoreFn(row, ctx) }))
      .sort((a, b) => b.score - a.score);
  }

  /**
   * M2: ranked relevant memories.
   * @param {string} query
   * @param {{k?: number, includeArchived?: boolean, scoreFn?: Function}} [opts]
   */
  function relevant(query, { k = 5, includeArchived = false, scoreFn = defaultScoreFn } = {}) {
    if (!query || String(query).trim() === '') return [];
    const rows = ftsCandidates(query, Math.max(k * 4, 20), includeArchived);
    return scoreRows(rows, query, scoreFn).slice(0, k).map((row) => ({ ...shapeRow(row), score: Number(row.score.toFixed(4)) }));
  }

  /** search() is the generic FTS entry point (M2 with configurable scoring). */
  function search(query, opts = {}) {
    return relevant(query, opts);
  }

  /** M2 delta for Live sessions: skip memories already injected this session. */
  function getDeltaMemories(query, injectedIdsSet = new Set(), { k = 5 } = {}) {
    const rows = relevant(query, { k: k + injectedIdsSet.size + 5 });
    return rows.filter((row) => !injectedIdsSet.has(row.id)).slice(0, k);
  }

  /** M1: pinned + preference/rule/alias memories. */
  function coreMemories(limit = 50) {
    return stmt.meta.all().slice(0, limit).map(shapeRow);
  }

  function findSimilar(text, k = 3) {
    return relevant(text, { k }).filter((row) => row.score > 0);
  }

  /**
   * Store a memory. Exact duplicate -> bump confidence; near-duplicate (Jaccard >= 0.8)
   * -> merge into the existing row; otherwise insert. Returns the top 3 similar
   * memories so the model can update/forget contradictions.
   */
  function remember({ fact, category = 'fact', tags = [], source = 'user', pinned = false, confidence = 0.7, status = 'active' } = {}) {
    const raw = String(fact ?? '').trim();
    if (!raw) {
      const err = new Error('fact is required');
      err.code = 'INVALID_FACT';
      throw err;
    }
    const memoryStatus = ['active', 'proposed', 'archived'].includes(status) ? status : 'active';
    const text = scrub(raw);
    const normalized = normalize(text);
    if (!normalized) {
      const err = new Error('fact has no usable content');
      err.code = 'INVALID_FACT';
      throw err;
    }
    const tagList = Array.isArray(tags) ? tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()) : [];
    const ts = nowIso();

    const exact = stmt.byNormalized.get(normalized);
    if (exact) {
      stmt.bump.run(ts, exact.id);
      const row = stmt.byId.get(exact.id);
      return { memory: shapeRow(row), created: false, merged: 'exact', similar: findSimilar(text, 3).filter((m) => m.id !== exact.id) };
    }

    const top = relevant(text, { k: 1 })[0];
    if (top && jaccard(keywordSet(top.fact, { dropStopwords: true }), keywordSet(text, { dropStopwords: true })) >= 0.8) {
      const mergedTags = [...new Set([...top.tags, ...tagList])];
      const longerFact = text.length > top.fact.length ? text : top.fact;
      const nextNormalized = normalize(longerFact);
      const conflict = nextNormalized !== top.normalized ? stmt.byNormalized.get(nextNormalized) : null;
      const row = conflict
        ? top
        : db
            .prepare(
              `UPDATE memories
                  SET fact = ?, normalized = ?, tags = ?, confidence = MIN(1, confidence + 0.05),
                      use_count = use_count + 1, last_used_at = ?
                WHERE id = ?
                RETURNING *`,
            )
            .get(longerFact, nextNormalized, JSON.stringify(mergedTags), ts, top.id);
      return {
        memory: shapeRow(row || top),
        created: false,
        merged: 'near_duplicate',
        similar: findSimilar(text, 3).filter((m) => m.id !== top.id),
      };
    }

    const info = stmt.insert.run({
      fact: text,
      normalized,
      category,
      tags: JSON.stringify(tagList),
      source,
      confidence,
      pinned: pinned ? 1 : 0,
      status: memoryStatus,
      created_at: ts,
      last_used_at: ts,
    });
    return {
      memory: shapeRow(stmt.byId.get(info.lastInsertRowid)),
      created: true,
      merged: null,
      similar: findSimilar(text, 3),
    };
  }

  const PATCHABLE = new Set(['fact', 'category', 'tags', 'source', 'confidence', 'pinned', 'status', 'supersededBy']);

  function updateMemory(id, patch = {}) {
    const existing = stmt.byId.get(Number(id));
    if (!existing) {
      const err = new Error(`memory ${id} not found`);
      err.code = 'NOT_FOUND';
      throw err;
    }
    const sets = [];
    const params = {};
    for (const [key, value] of Object.entries(patch)) {
      if (!PATCHABLE.has(key) || value === undefined) continue;
      if (key === 'fact') {
        const text = scrub(value);
        const normalized = normalize(text);
        const conflict = stmt.byNormalized.get(normalized);
        if (conflict && conflict.id !== existing.id) {
          const err = new Error('another memory already has this fact');
          err.code = 'DUPLICATE';
          throw err;
        }
        sets.push('fact = @fact', 'normalized = @normalized');
        params.fact = text;
        params.normalized = normalized;
      } else if (key === 'tags') {
        sets.push('tags = @tags');
        params.tags = JSON.stringify(Array.isArray(value) ? value : []);
      } else if (key === 'pinned') {
        sets.push('pinned = @pinned');
        params.pinned = value ? 1 : 0;
      } else if (key === 'supersededBy') {
        sets.push('superseded_by = @superseded_by');
        params.superseded_by = value;
      } else {
        sets.push(`${key} = @${key}`);
        params[key] = value;
      }
    }
    if (sets.length === 0) return shapeRow(existing);
    params.id = existing.id;
    const row = db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = @id RETURNING *`).get(params);
    return shapeRow(row);
  }

  /** Mark `olderId` as superseded by `newerId` and archive it. */
  function supersede(olderId, newerId) {
    return updateMemory(olderId, { status: 'archived', supersededBy: newerId });
  }

  function forget(id) {
    const info = stmt.hardDelete.run(Number(id));
    return info.changes > 0;
  }

  /** List with optional filters; `query` routes through FTS search. */
  function listMemories({ query, category, status = 'active', pinned, limit = 50, offset = 0 } = {}) {
    if (query && String(query).trim()) {
      return relevant(query, { k: Math.max(1, Number(limit) || 50) });
    }
    if (category || pinned !== undefined || status !== 'active') {
      const clauses = [];
      const params = [];
      if (status) {
        clauses.push('status = ?');
        params.push(status);
      }
      if (category) {
        clauses.push('category = ?');
        params.push(category);
      }
      if (pinned !== undefined) {
        clauses.push('pinned = ?');
        params.push(pinned ? 1 : 0);
      }
      params.push(Math.max(1, Number(limit) || 50), Math.max(0, Number(offset) || 0));
      const rows = db
        .prepare(
          `SELECT * FROM memories ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
            ORDER BY pinned DESC, created_at DESC LIMIT ? OFFSET ?`,
        )
        .all(...params);
      return rows.map(shapeRow);
    }
    return stmt.allActive.all('active', Math.max(1, Number(limit) || 50), Math.max(0, Number(offset) || 0)).map(shapeRow);
  }

  function appendTimeline({ role, text, meta = null } = {}) {
    const info = stmt.timelineInsert.run(nowIso(), role, scrub(text), meta ? scrub(JSON.stringify(meta)) : null);
    return Number(info.lastInsertRowid);
  }

  function getTimeline(limit = 14) {
    return stmt.timelineRecent
      .all(Math.max(1, Number(limit) || 14))
      .reverse()
      .map((row) => {
        let meta = null;
        if (row.meta) {
          try {
            meta = JSON.parse(row.meta);
          } catch {
            meta = row.meta;
          }
        }
        return { id: row.id, at: row.at, role: row.role, text: row.text, meta };
      });
  }

  /** Delete timeline turns from `fromId` onward (inclusive). */
  function rewindTimeline(fromId) {
    const info = stmt.timelineRewind.run(Number(fromId));
    return info.changes;
  }

  function pruneTimeline(days = 90) {
    const cutoff = new Date(now().getTime() - Math.max(1, Number(days) || 90) * 86_400_000).toISOString();
    const info = stmt.timelinePrune.run(cutoff);
    return info.changes;
  }

  /** M3: context packet handed to Live/brain. Everything is pre-redacted. */
  function buildContextPacket({ query = '', timelineLimit = 12, memoryLimit = 5 } = {}) {
    const cfg = getConfig() || DEFAULT_CONFIG;
    const timezone = resolveTimezone(cfg);
    let localTime;
    try {
      localTime = new Intl.DateTimeFormat('sv-SE', {
        timeZone: timezone,
        dateStyle: 'short',
        timeStyle: 'medium',
      }).format(now());
    } catch {
      localTime = now().toISOString();
    }
    return {
      assistant: { name: cfg.assistant?.name || 'Nero', language: cfg.assistant?.language || 'auto' },
      owner: { nickname: cfg.owner?.nickname || 'User', timezone },
      localTime,
      coreMemories: coreMemories(memoryLimit),
      relevantMemories: query ? relevant(query, { k: memoryLimit }) : [],
      timeline: getTimeline(timelineLimit),
    };
  }

  function exportBackupJson() {
    return {
      exportedAt: nowIso(),
      memories: db.prepare('SELECT * FROM memories ORDER BY id').all().map(shapeRow),
      timeline: getTimeline(10_000),
      meta: Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value])),
    };
  }

  /** Delete every memory row (data/wipe scope "memories"). */
  function wipeMemories() {
    const result = db.transaction(() => {
      const memories = db.prepare('DELETE FROM memories').run().changes;
      db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
      return { memories };
    })();
    return result;
  }

  /** Wipe memories + timeline + telemetry (S3 extends this to activity data). */
  function wipeAll() {
    const result = db.transaction(() => {
      const memories = db.prepare('DELETE FROM memories').run().changes;
      const timeline = db.prepare('DELETE FROM timeline').run().changes;
      const telemetry = db.prepare('DELETE FROM telemetry').run().changes;
      db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
      return { memories, timeline, telemetry };
    })();
    return result;
  }

  return {
    remember,
    updateMemory,
    supersede,
    forget,
    listMemories,
    search,
    relevant,
    getDeltaMemories,
    coreMemories,
    buildContextPacket,
    appendTimeline,
    getTimeline,
    rewindTimeline,
    pruneTimeline,
    exportBackupJson,
    wipeMemories,
    wipeAll,
  };
}

let defaultEngine = null;
function getMemoryEngine() {
  if (!defaultEngine) defaultEngine = createMemoryEngine();
  return defaultEngine;
}

module.exports = {
  createMemoryEngine,
  getMemoryEngine,
  defaultScoreFn,
  normalize,
  tokenize,
  jaccard,
  toFtsQuery,
};