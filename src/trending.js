'use strict';

const db = require('./db');
const config = require('./config');

/**
 * Recency-aware ("trending") ranking.
 *
 * Each row stores a `trend_score` that is decayed exponentially. The decay is
 * applied lazily: whenever a query is written (during a batch flush) we first
 * shrink its old score toward the present, then add the new activity:
 *
 *     trend_score = trend_score * 0.5^(dt / HALF_LIFE) + delta    (in db.flushBatch)
 *
 * Reading stays cheap because there is no background job touching every row. At
 * query time we decay once more to "now" and blend recency with all-time count:
 *
 *     score = alpha * normCount + (1 - alpha) * normRecency       (alpha = 0.5)
 *
 * Counts (thousands) and recency (single digits) live on very different scales,
 * so we min-max normalize each to [0, 1] within the candidate pool before
 * blending -- that way the two factors get an equal vote. Because recency keeps
 * decaying, a query that was hot for a few minutes drops back out on its own and
 * never over-ranks forever.
 */

function decayedRecency(row, now) {
  if (!row.last_updated || row.last_updated <= 0) return 0;
  const dt = Math.max(0, now - row.last_updated);
  const value = row.trend_score * Math.pow(0.5, dt / config.TREND_HALF_LIFE_MS);
  return value < config.TREND_EPSILON ? 0 : value;
}

function blend(rows, now) {
  if (!rows.length) return [];
  const alpha = config.TREND_ALPHA;

  const enriched = rows.map((r) => ({
    query: r.query,
    count: r.count,
    recency: decayedRecency(r, now),
  }));

  const maxCount = Math.max(1, ...enriched.map((e) => e.count));
  const maxRec = Math.max(0, ...enriched.map((e) => e.recency));

  for (const e of enriched) {
    const normCount = e.count / maxCount;
    const normRec = maxRec > 0 ? e.recency / maxRec : 0;
    e.score = alpha * normCount + (1 - alpha) * normRec;
  }

  enriched.sort((a, b) => b.score - a.score || b.count - a.count);
  return enriched;
}

// Trending suggestions for a prefix: blend the candidate pool, keep the top N.
function rankPrefix(prefix, now = Date.now()) {
  const pool = db.candidatePool(prefix);
  return blend(pool, now)
    .slice(0, config.MAX_SUGGESTIONS)
    .map((e) => ({ query: e.query, count: e.count, score: Number(e.score.toFixed(4)) }));
}

// Global trending feed for the side panel: queries with live recency, hottest
// first. If nothing has been searched yet, fall back to all-time top counts.
function globalTrending(limit = config.MAX_SUGGESTIONS, now = Date.now()) {
  const pool = db.globalRecentPool(config.CANDIDATE_POOL * 2);
  const hot = pool
    .map((r) => ({ query: r.query, count: r.count, score: decayedRecency(r, now) }))
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((e) => ({ query: e.query, count: e.count, score: Number(e.score.toFixed(3)) }));

  if (hot.length) return { mode: 'trending', trending: hot };
  return { mode: 'count', trending: db.topGlobal(limit) };
}

module.exports = { rankPrefix, globalTrending, decayedRecency, blend };
