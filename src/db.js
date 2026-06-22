'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');

/**
 * SQLite is the source of truth for query counts. Two design notes worth
 * explaining in the viva:
 *
 *  1. Prefix matching is a RANGE SCAN on the primary key, not a trie. Because
 *     the `query` column is the primary key it is already sorted, so every
 *     string that starts with prefix `p` lives in the half-open range
 *     [p, p + '￿'). One indexed range scan gives us all matches, and the
 *     data survives restarts.
 *
 *  2. We keep a `trend_score` and `last_updated` on each row so trending can be
 *     computed without a second table.
 *
 * We also count every read and write so the performance report can show how
 * much load the cache and the batch writer take off the database.
 */

// '￿' is the largest UTF-16 code unit, so it sits after any normal text in
// sort order. Appending it to a prefix gives the exclusive upper bound of the
// range that contains every string starting with that prefix.
const PREFIX_UPPER = '￿';

let db;
const stmts = {};
const counters = { reads: 0, writes: 0 };

function init() {
  if (db) return db;
  fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });
  db = new Database(config.DB_PATH);

  // WAL lets reads continue while a batch commits; NORMAL sync is fast and good
  // enough for a popularity counter that can tolerate losing a few writes.
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS queries (
      query        TEXT    PRIMARY KEY,
      count        INTEGER NOT NULL DEFAULT 0,
      trend_score  REAL    NOT NULL DEFAULT 0,
      last_updated INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_count        ON queries(count DESC);
    CREATE INDEX IF NOT EXISTS idx_last_updated ON queries(last_updated DESC);
  `);

  prepareStatements();
  return db;
}

function prepareStatements() {
  // Basic mode: top matches for a prefix, ordered by all-time count.
  stmts.byPrefixCount = db.prepare(
    `SELECT query, count FROM queries
     WHERE query >= @lo AND query < @hi
     ORDER BY count DESC LIMIT @limit`
  );

  // Candidate pool for trending. We pull the prefix's top rows both by count and
  // by recency, so a query that is surging right now still shows up even if its
  // all-time count is not yet in the top 10.
  stmts.byPrefixTopRecent = db.prepare(
    `SELECT query, count, trend_score, last_updated FROM queries
     WHERE query >= @lo AND query < @hi
     ORDER BY last_updated DESC LIMIT @limit`
  );

  // Pools for the global trending panel.
  stmts.topRecentGlobal = db.prepare(
    `SELECT query, count, trend_score, last_updated FROM queries
     ORDER BY last_updated DESC LIMIT @limit`
  );
  stmts.topCountGlobal = db.prepare(
    `SELECT query, count FROM queries ORDER BY count DESC LIMIT @limit`
  );

  stmts.getOne = db.prepare(`SELECT * FROM queries WHERE query = ?`);
  stmts.count = db.prepare(`SELECT COUNT(*) AS n FROM queries`);

  // Apply one query's coalesced delta plus its freshly decayed trend score.
  stmts.upsert = db.prepare(
    `INSERT INTO queries (query, count, trend_score, last_updated)
     VALUES (@query, @delta, @trend, @ts)
     ON CONFLICT(query) DO UPDATE SET
       count = count + @delta,
       trend_score = @trend,
       last_updated = @ts`
  );

  // Bulk dataset load.
  stmts.load = db.prepare(
    `INSERT INTO queries (query, count, trend_score, last_updated)
     VALUES (@query, @count, 0, 0)
     ON CONFLICT(query) DO UPDATE SET count = excluded.count`
  );
}

function bounds(prefix) {
  return { lo: prefix, hi: prefix + PREFIX_UPPER };
}

// ---- Reads ----

function suggestByCount(prefix, limit = config.MAX_SUGGESTIONS) {
  counters.reads++;
  return stmts.byPrefixCount.all({ ...bounds(prefix), limit });
}

// Top rows for a prefix by count, unioned with the most recently touched rows
// for that prefix. trending.js re-ranks this pool.
function candidatePool(prefix, poolSize = config.CANDIDATE_POOL) {
  counters.reads += 2;
  const b = bounds(prefix);
  const byCount = stmts.byPrefixCount.all({ ...b, limit: poolSize });
  const byRecent = stmts.byPrefixTopRecent.all({ ...b, limit: poolSize });
  const merged = new Map();
  // byCount rows only carry query/count -> fill trend fields with safe defaults.
  for (const row of byCount) merged.set(row.query, { trend_score: 0, last_updated: 0, ...row });
  // byRecent rows carry the real trend fields and take precedence.
  for (const row of byRecent) merged.set(row.query, row);
  return [...merged.values()];
}

function globalRecentPool(limit) {
  counters.reads++;
  return stmts.topRecentGlobal.all({ limit });
}

function topGlobal(limit = config.MAX_SUGGESTIONS) {
  counters.reads++;
  return stmts.topCountGlobal.all({ limit });
}

function getOne(query) {
  return stmts.getOne.get(query);
}

function rowCount() {
  return stmts.count.get().n;
}

// ---- Writes ----

/**
 * Apply a whole batch inside ONE transaction. `entries` is [[query, delta], ...]
 * For each query we first decay its stored trend score forward to `flushTs`,
 * then add this batch's delta. Doing the decay lazily on write means we never
 * need a background timer ticking over every row.
 */
function flushBatch(entries, flushTs, halfLifeMs) {
  counters.writes += entries.length;
  const txn = db.transaction((items) => {
    let upserts = 0;
    for (const [query, delta] of items) {
      const row = stmts.getOne.get(query);
      const decayed = row
        ? row.trend_score * Math.pow(0.5, Math.max(0, flushTs - row.last_updated) / halfLifeMs)
        : 0;
      stmts.upsert.run({ query, delta, trend: decayed + delta, ts: flushTs });
      upserts++;
    }
    return upserts;
  });
  return txn(entries);
}

function loadMany(rows) {
  const txn = db.transaction((items) => {
    for (const r of items) stmts.load.run(r);
  });
  txn(rows);
}

function getCounters() {
  return { ...counters };
}

function close() {
  if (db) db.close();
}

module.exports = {
  init,
  suggestByCount,
  candidatePool,
  globalRecentPool,
  topGlobal,
  getOne,
  rowCount,
  flushBatch,
  loadMany,
  getCounters,
  close,
};
