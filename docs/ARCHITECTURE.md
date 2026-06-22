# Architecture & Design Notes

This document explains each design choice and its trade-offs — the things to be
ready to defend in the viva.

## 1. Data storage — SQLite as the source of truth

The real query counts live in one SQLite table:

```sql
CREATE TABLE queries (
  query        TEXT    PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  trend_score  REAL    NOT NULL DEFAULT 0,
  last_updated INTEGER NOT NULL DEFAULT 0
);
```

**Why SQLite and not an in-memory trie?**

- It is durable across restarts and needs no separate server process.
- Prefix matching is a **range scan on the primary key**. Because `query` is the
  PK, the rows are stored in sorted order, so every string starting with prefix
  `p` lives in the half-open range `[p, p + '￿')` (`'￿'` is the largest UTF-16
  code unit, so it sorts after any normal text). One indexed range scan returns
  all matches:

  ```sql
  SELECT query, count FROM queries
  WHERE query >= 'ip' AND query < 'ip￿'
  ORDER BY count DESC LIMIT 10;
  ```

- A real table also lets us **count reads and writes**, which is the evidence the
  rubric asks for.

Trade-off: a trie would give shorter prefix lookups in memory, but it is not
durable, costs memory, and would not let us measure DB I/O. For this workload the
PK range scan is fast enough and much simpler to reason about.

## 2. Caching — distributed, with consistent hashing

The read path is **cache-first** (`suggest.js`): check the cache; on a hit return
immediately; on a miss compute from SQLite and refill the cache.

- **Logical nodes.** There are three cache nodes. By default they are databases
  `0/1/2` on a single local Redis, so a grader only needs one `redis-server`.
  Pointing them at three real Redis ports changes nothing else.
- **Consistent hashing (`ring.js`).** Each node is placed at 100 virtual points
  around a 2³² ring. To find the owner of a key we hash the key and walk
  clockwise to the first virtual node. Compared with `hash(key) % N`, adding or
  removing a node only remaps ~1/N of keys instead of nearly all of them; virtual
  nodes keep the load balanced.
- **We hash the prefix, not the full key.** A prefix's `basic` and `trending`
  entries therefore live on the same node, so invalidating a prefix is a single
  node hit.
- **Expiry + invalidation.** Every entry has a 5-minute TTL as a safety net, and
  a batch flush explicitly deletes the entries for every affected prefix. TTL
  alone would let stale data linger; explicit invalidation alone would leak
  entries if an invalidation were ever missed — together they cover both.

## 3. Trending — recency-aware ranking

Basic mode (60% of the marks) sorts purely by all-time `count`. Trending mode
(the extra 20%) blends popularity with recency.

Each row keeps a `trend_score` that decays exponentially. The decay is applied
**lazily on write**: when a query is flushed we first decay its old score to the
present, then add the new activity:

```
trend_score = trend_score · 0.5^(Δt / HALF_LIFE) + delta
```

At query time we decay once more to "now" and blend:

```
score = α · normCount + (1 − α) · normRecency          (α = 0.5, HALF_LIFE = 1h)
```

`normCount` and `normRecency` are min-max normalized within the candidate pool so
the two very different scales (counts in thousands vs. recency in single digits)
get an equal vote.

Answering the four questions the assignment asks:

1. **How recent searches are tracked** — via `trend_score` + `last_updated` on
   each row, updated on every batch flush.
2. **How recency affects ranking** — it is one half of the blended score, so a
   query that is being searched right now climbs even if its all-time count is
   lower.
3. **How we avoid over-ranking a short-lived spike** — the score decays (halves
   every hour) and, once it falls below a small epsilon, counts as zero, so a
   brief burst falls back out on its own.
4. **How the cache stays correct when rankings change** — a batch flush
   invalidates the affected prefixes after committing, so the next read recomputes
   and refills.

Trade-off: this is freshness vs. latency vs. complexity. We chose lazy decay (no
background timer) and a simple linear blend — cheap to read and easy to explain,
at the cost of being an approximation rather than a precise time-decayed model.

## 4. Batched writes

A submitted search is **never written to SQLite synchronously**. `search.js`
enqueues it into the buffer in `batch.js`:

- The buffer is a `Map<query, summed delta>`, so repeats coalesce — searching one
  query 50 times becomes a single `+50` write.
- It flushes when 200 searches are buffered **or** every 2 seconds, whichever
  comes first.
- **Snapshot then write:** the buffer is swapped for a fresh `Map`
  synchronously, before any `await`, so searches arriving mid-flush are neither
  lost nor double-counted. One transaction applies the whole snapshot.
- Affected prefixes are invalidated **after** the commit.

**Failure trade-off.** On a clean shutdown we flush first, so nothing is lost. On
a hard crash only the un-flushed buffer (≤ 200 searches) is lost. For a popularity
counter that is acceptable, and it is the price of not writing on every request.
If we needed durability we could front the buffer with an append-only log and
replay it on restart.

## 5. Graceful degradation

Every Redis call is wrapped in `try/catch` and the client uses
`disableOfflineQueue`, so when a node is unreachable commands fail immediately
instead of hanging. A failed `get` is treated as a miss and the read falls
through to SQLite. The server even starts with no Redis at all — it just reports
degraded mode. This keeps the system available; the cost is higher latency while a
node is down.

## Request flows

**Read** (`GET /suggest?q=ip`): normalize → cache lookup on the prefix's node →
hit returns immediately; miss computes from SQLite, refills the cache, returns.

**Write** (`POST /search`): normalize → enqueue into the batch buffer → return
`"Searched"` immediately. A later flush applies the count, updates the trend
score, and invalidates the affected prefixes so suggestions and trending reflect
the change within ~2 seconds.
