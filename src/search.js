'use strict';

const batch = require('./batch');
const { normalize } = require('./normalize');

/**
 * The write path. A submitted search is normalized and ENQUEUED into the batch
 * buffer -- we never write to SQLite synchronously on the request. The dummy
 * "Searched" response returns immediately; the count update (and the insert for
 * a brand-new query) is applied on the next batch flush and then shows up in
 * suggestions and trending.
 */
function recordSearch(rawQuery) {
  const query = normalize(rawQuery);
  if (!query) return { recorded: false, query: '' };
  batch.enqueue(query);
  return { recorded: true, query };
}

module.exports = { recordSearch };
