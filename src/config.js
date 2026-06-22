'use strict';

const path = require('path');

/**
 * One place for every tunable value in the system. Keeping them together makes
 * it easy to point at a number during the viva and explain why it is set the
 * way it is. Anything here can be overridden with an environment variable.
 */
module.exports = {
  PORT: Number(process.env.PORT) || 3000,

  // ---- SQLite: the durable store that owns the real query counts ----
  DB_PATH: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'typeahead.db'),

  // ---- Distributed cache ----
  // Three LOGICAL cache nodes. By default they are three databases (0, 1, 2) on
  // a single local Redis instance, so a grader only needs one `redis-server`.
  // Swapping these to three real Redis ports changes nothing else — the ring
  // routes by node id, not by address.
  CACHE_NODES: [
    { id: 'node-0', host: '127.0.0.1', port: 6379, db: 0 },
    { id: 'node-1', host: '127.0.0.1', port: 6379, db: 1 },
    { id: 'node-2', host: '127.0.0.1', port: 6379, db: 2 },
  ],
  CACHE_TTL_SECONDS: 300, // safety expiry; explicit invalidation is the precise path

  // ---- Consistent-hash ring ----
  VNODES_PER_NODE: 100, // virtual nodes per physical node -> even spread + small remap

  // ---- Suggestions ----
  MAX_SUGGESTIONS: 10,
  CANDIDATE_POOL: 80, // rows pulled from SQLite before trending re-ranks them

  // ---- Trending (recency-aware ranking) ----
  TREND_HALF_LIFE_MS: 60 * 60 * 1000, // a recency burst halves every hour
  TREND_ALPHA: 0.5, // score = alpha*popularity + (1-alpha)*recency
  TREND_EPSILON: 0.01, // recency below this counts as zero, so spikes can't rank forever

  // ---- Batch writes ----
  BATCH_SIZE: 200, // flush after this many buffered searches...
  FLUSH_INTERVAL_MS: 2000, // ...or this often, whichever happens first
  INITIAL_COUNT: 1, // count given to a brand-new query

  // ---- Dataset loading ----
  COUNT_SCALE: 1000, // raw Norvig counts are huge; scale down so a live +1 matters
  TOP_BIGRAMS: 80000, // keep this many two-word phrases
};
