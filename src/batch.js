'use strict';

const db = require('./db');
const cache = require('./cache');
const config = require('./config');

/**
 * Batch writer -- turns a flood of single-search increments into a few database
 * transactions.
 *
 *  - The buffer is a Map<query, summed delta>. Searching "iphone" 50 times in a
 *    window becomes one (+50) write instead of 50.
 *  - We flush when the buffered search count reaches BATCH_SIZE, or when the
 *    FLUSH_INTERVAL_MS timer fires, whichever comes first.
 *  - SNAPSHOT THEN WRITE: we swap the buffer for a fresh Map synchronously,
 *    before any await, so searches that arrive mid-flush are neither lost nor
 *    double-counted. One SQLite transaction applies the whole snapshot.
 *  - We invalidate affected cache prefixes AFTER the commit, so a read that
 *    races the flush cannot refill the cache with stale data.
 *
 * Failure trade-off (worth saying in the viva): on a clean shutdown we flush
 * first, so nothing is lost. On a hard crash, only the un-flushed buffer
 * (at most BATCH_SIZE searches) is lost. For a popularity counter that is an
 * acceptable price for not hitting the database on every request.
 */

let buffer = new Map(); // query -> coalesced delta
let bufferedSearches = 0; // includes repeats
let timer = null;

const stats = { enqueued: 0, flushes: 0, rowsUpserted: 0, prefixesInvalidated: 0 };

function armTimer() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    flush('timer').catch((e) => console.error('flush(timer) failed:', e.message));
  }, config.FLUSH_INTERVAL_MS);
  if (timer.unref) timer.unref();
}

function enqueue(query) {
  buffer.set(query, (buffer.get(query) || 0) + 1);
  bufferedSearches++;
  stats.enqueued++;
  if (bufferedSearches >= config.BATCH_SIZE) {
    flush('size').catch((e) => console.error('flush(size) failed:', e.message));
  } else {
    armTimer();
  }
}

// Every prefix of a query is a cache key the query can affect.
function prefixesOf(query) {
  const out = [];
  for (let i = 1; i <= query.length; i++) out.push(query.slice(0, i));
  return out;
}

async function flush(reason = 'manual') {
  if (buffer.size === 0) return { upserts: 0, prefixes: 0, reason };

  // --- snapshot synchronously, before any await ---
  const snapshot = buffer;
  const snapshotSearches = bufferedSearches;
  buffer = new Map();
  bufferedSearches = 0;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  const entries = [...snapshot.entries()];
  const flushTs = Date.now();

  // --- one transaction for the whole batch ---
  let upserts;
  try {
    upserts = db.flushBatch(entries, flushTs, config.TREND_HALF_LIFE_MS);
  } catch (err) {
    // Put the snapshot back so no counts are lost, then retry on the next tick.
    for (const [q, d] of entries) buffer.set(q, (buffer.get(q) || 0) + d);
    bufferedSearches += snapshotSearches;
    armTimer();
    throw err;
  }

  // --- invalidate affected prefixes AFTER the commit ---
  const affected = new Set();
  for (const [q] of entries) for (const p of prefixesOf(q)) affected.add(p);
  await cache.invalidate([...affected]);

  stats.flushes++;
  stats.rowsUpserted += upserts;
  stats.prefixesInvalidated += affected.size;

  // If traffic kept arriving during the flush, keep going.
  if (bufferedSearches >= config.BATCH_SIZE) {
    flush('size').catch((e) => console.error('flush(size) failed:', e.message));
  } else if (buffer.size > 0) {
    armTimer();
  }

  return { upserts, prefixes: affected.size, searches: snapshotSearches, reason };
}

function getStats() {
  return {
    enqueued: stats.enqueued,
    flushes: stats.flushes,
    rowsUpserted: stats.rowsUpserted,
    prefixesInvalidated: stats.prefixesInvalidated,
    pendingSearches: bufferedSearches,
    pendingDistinct: buffer.size,
    batchSize: config.BATCH_SIZE,
    flushIntervalMs: config.FLUSH_INTERVAL_MS,
    // How many synchronous writes the batching avoided:
    writeReduction: stats.rowsUpserted
      ? Number((stats.enqueued / stats.rowsUpserted).toFixed(2))
      : null,
    txnReduction: stats.flushes ? Number((stats.enqueued / stats.flushes).toFixed(2)) : null,
  };
}

function stop() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

module.exports = { enqueue, flush, getStats, stop, prefixesOf };
