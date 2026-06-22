'use strict';

const db = require('./db');
const cache = require('./cache');
const trending = require('./trending');
const metrics = require('./metrics');
const config = require('./config');
const { normalize } = require('./normalize');

/**
 * The read path, cache-first:
 *
 *   1. normalize the prefix
 *   2. look it up on its cache node  ->  HIT: return straight away
 *   3. MISS: compute from SQLite (basic = by count, trending = decay + blend),
 *      write the result back into the cache, then return it
 *
 * An empty or missing prefix short-circuits to an empty list with no DB or
 * cache work at all.
 */
async function suggest(rawPrefix, mode = 'trending') {
  const t0 = process.hrtime.bigint();
  const prefix = normalize(rawPrefix);
  mode = mode === 'basic' ? 'basic' : 'trending';
  const node = cache.ownerId(prefix);

  if (!prefix) {
    return { query: '', mode, cache: 'skip', node, count: 0, suggestions: [] };
  }

  // 1) cache
  const cached = await cache.get(mode, prefix);
  if (cached) {
    metrics.recordSuggest(elapsedMs(t0), true);
    return { query: prefix, mode, cache: 'hit', node, count: cached.length, suggestions: cached };
  }

  // 2) miss -> compute from the source of truth
  let suggestions;
  if (mode === 'basic') {
    suggestions = db
      .suggestByCount(prefix, config.MAX_SUGGESTIONS)
      .map((r) => ({ query: r.query, count: r.count }));
  } else {
    suggestions = trending.rankPrefix(prefix);
  }

  // 3) refill the cache (best effort) and return
  await cache.set(mode, prefix, suggestions);
  metrics.recordSuggest(elapsedMs(t0), false);
  return { query: prefix, mode, cache: 'miss', node, count: suggestions.length, suggestions };
}

function elapsedMs(t0) {
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

module.exports = { suggest };
