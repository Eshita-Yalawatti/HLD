# Performance Report

All numbers below were measured on a local machine with `npm run bench` against
a SQLite table of **406,196 rows** loaded from Norvig's n-gram lists, with all
three Redis cache nodes up. Reproduce with: `npm start`, then `npm run bench`.

## Suggestion latency (`GET /suggest`)

3,000 requests across 20 prefixes (the first request per prefix is a cache miss,
the rest are hits):

| percentile | latency |
| ---------- | ------- |
| p50        | 0.17 ms |
| p95        | 0.29 ms |
| p99        | 0.62 ms |

Sub-millisecond at p95 because almost every request is served from the cache.

## Cache hit rate

| metric        | value           |
| ------------- | --------------- |
| hit rate      | **99.3%**       |
| hits / misses | 2982 / 22       |
| nodes up      | 3 / 3           |

The misses are the cold first-touch per prefix; everything after is a hit until
the entry is invalidated or its TTL expires.

### Consistent-hash load distribution

100 virtual nodes per physical node spread the keyspace fairly evenly. Hits
landing on each node during the run:

| node   | vnodes | hits |
| ------ | ------ | ---- |
| node-0 | 100    | 1342 |
| node-1 | 100    | 447  |
| node-2 | 100    | 1193 |

(The skew here just reflects which of the 20 benchmark prefixes were requested
most; each prefix deterministically maps to one node. You can see the mapping
for any prefix via `GET /cache/debug?prefix=...`.)

## Write reduction from batching (`POST /search`)

1,000 search submissions, mostly repeats:

| metric                       | value     |
| ---------------------------- | --------- |
| searches enqueued            | 1006      |
| distinct DB rows upserted    | 102       |
| transactions (flushes)       | 7         |
| **write reduction**          | **9.86×** |

So ~1,000 incoming searches became ~100 row writes across just 7 transactions —
the database sees roughly a 10× lighter write load than a write-per-request
design, and far fewer transactions.

## Database I/O

Across the whole benchmark the SQLite layer counted **44 reads** and **102
writes** against 406k rows — evidence that the cache absorbs the read traffic and
the batch writer absorbs the write traffic.

## Degraded mode (Redis down)

With the cache unavailable, every `/suggest` falls back to a SQLite primary-key
range scan and the server keeps serving correct results (verified by stopping
the cache and watching requests still succeed). Latency rises because each read
now hits the database instead of memory, but on this dataset the indexed range
scan is still cheap. The point is availability: the system slows, it does not
break.
