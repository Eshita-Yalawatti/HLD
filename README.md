# Search Typeahead System

A search autocomplete system built for the **[SST-2028] HLD101 — Search Typeahead**
assignment. As you type, it returns the top-10 popular queries that match your
prefix; submitting a search updates that query's popularity. The focus is the
backend data-system design: how query counts are stored, how suggestions are
served with low latency, how the cache is distributed, and how write pressure is
reduced.

It covers the four things the rubric grades:

- **Distributed cache + consistent hashing** — each prefix's top-10 result is
  cached across three logical cache nodes, and a consistent-hash ring decides
  which node owns a given prefix.
- **Recency-aware trending** — a query's ranking blends all-time popularity with
  a decaying recency score, so a fresh surge surfaces without ranking forever.
- **Batched writes** — search submissions are buffered and coalesced, turning
  thousands of per-request writes into a handful of transactions.
- **Graceful degradation** — if Redis is down, every lookup falls back to SQLite.
  The system slows down but never breaks.

---

## Architecture

```
Browser (public/) ──debounced──▶ GET /suggest?q=&mode=
                                      │
                              suggest.js  (cache-first)
                                      │
                    ┌──── cache.js (ring → node) ──hit──▶ top-10 JSON  (~ms)
                    │ miss / Redis down
                    ▼
                  db.js (SQLite PK range-scan) ──▶ rank ──▶ refill cache

Browser ──▶ POST /search ──▶ search.js ──▶ batch.js  (Map<query, delta> buffer)
                                                 │ flush on size ≥ 200 or every 2s
                                                 ▼
                                  one SQLite txn (count + trend) → invalidate prefixes
```

- **Source of truth — SQLite** (`better-sqlite3`). Prefix matching is a
  primary-key **range scan** (`query >= 'ip' AND query < 'ip￿'`) — no trie
  needed, durable across restarts, and it lets us count DB reads/writes for the
  performance report.
- **Cache — three logical nodes** (default: Redis databases `0/1/2` on one
  instance) behind a consistent-hash ring. We hash the **prefix**, so a prefix's
  `basic` and `trending` entries land on the same node and invalidation is one
  node hit.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full design and the
trade-offs behind each choice.

---

## Requirements

- **Node.js ≥ 18**
- **Redis** (optional but recommended). Without it the app still runs, fully
  degraded to SQLite. Install with `brew install redis` (macOS) /
  `apt install redis-server` (Linux), or use the bundled `docker-compose.yml`.

## Setup

```bash
npm install          # express, better-sqlite3, redis
npm run load-data    # builds the SQLite table (>100k rows)
```

`load-data` downloads Peter Norvig's public word/phrase frequency lists
(`count_1w.txt` + the top 80k of `count_2w.txt`) and scales the counts down. If
the network is unavailable it falls back to a synthetic Zipf dataset, so seeding
never hard-fails. See [Dataset](#dataset) below.

## Run

```bash
# (optional) start Redis for the full distributed-cache demo
redis-server           # or: npm run redis:up   (docker)

npm start              # → http://localhost:3000
```

Open <http://localhost:3000>, start typing, and use the trending / stats panels.

## Benchmark

With the server running, in another terminal:

```bash
npm run bench
```

It reports suggestion latency (p50/p95/p99), the cache hit rate, and the write
reduction from batching. See [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md).

---

## Dataset

Open-source, from [Peter Norvig's n-gram lists](https://norvig.com/ngrams/)
(derived from the Google Web Trillion Word Corpus):

| query          | count  |
| -------------- | ------ |
| iphone         | 100000 |
| iphone 15      | 85000  |
| iphone charger | 60000  |
| java tutorial  | 40000  |

Format is `query, count`. Unigrams are merged with the top 80k bigrams, raw
counts are scaled by 1000, and the result is bulk-inserted into SQLite —
comfortably above the 100k-row minimum.

---

## API

| Method | Endpoint                       | Purpose            | Behavior |
| ------ | ------------------------------ | ------------------ | -------- |
| GET    | `/suggest?q=<prefix>&mode=`    | Fetch suggestions  | Up to 10 prefix matches. `mode=basic` sorts by all-time count; `mode=trending` (default) blends count with recency. Returns `cache: hit\|miss` and the owning node. |
| POST   | `/search` `{ "query": "..." }` | Submit a search    | Returns `{ "message": "Searched", ... }` and enqueues the query for a batched count update. |
| GET    | `/trending?limit=N`            | Global hot feed    | Queries with the highest live (decayed) recency; falls back to top counts if nothing searched yet. |
| GET    | `/cache/debug?prefix=<p>`      | Debug routing      | Which node owns the prefix, and whether it is currently a hit or miss. |
| GET    | `/stats`                       | Metrics            | DB rows + read/write counts, cache hit rate, latency percentiles, batch write reduction. |

Examples:

```bash
curl 'http://localhost:3000/suggest?q=ip&mode=trending'
curl -X POST localhost:3000/search -H 'Content-Type: application/json' -d '{"query":"iphone 15"}'
curl 'http://localhost:3000/cache/debug?prefix=iphone'
curl 'http://localhost:3000/stats'
```

---

## Project layout

```
src/
  config.js      all tunables in one place
  normalize.js   lowercase/trim for queries and prefixes
  ring.js        consistent-hash ring (virtual nodes)
  db.js          SQLite store; prefix range-scan; batched upserts
  cache.js       distributed cache over the ring; graceful degradation
  trending.js    recency decay + popularity blend
  suggest.js     cache-first read path
  search.js      write path (enqueue into the batch buffer)
  batch.js       buffer, coalesce, flush, invalidate
  metrics.js     latency percentiles + hit/miss
  server.js      Express endpoints + graceful shutdown
scripts/
  load-data.js   dataset loader (Norvig n-grams, synthetic fallback)
  perf-bench.js  HTTP benchmark
public/          search UI (vanilla HTML/CSS/JS)
docs/            architecture, API, performance notes
```
