# Benchmarks

**Synthetic conversations, a mock model that answers instantly, one laptop.** This is not customer traffic and
says nothing about the speed of a real model. It shows how the queue, database and queries behave as data
grows, and where the limits are.

Machine: Intel i7-1355U (12 threads), 16 GB RAM, Windows 11, Node 24.18.0; PostgreSQL 17 and Redis 7.4
in Docker on the same machine, with an ordinary desktop (browser, sync client) running beside them.
Run on 2026-12-22. Full results with query plans are in [benchmarks/](benchmarks).

```bash
pnpm benchmark:mock --size 1000 --repeat 100
pnpm benchmark:mock --size 100000 --repeat 100 --plans     # about 6 minutes, 700 MB in a throwaway database
```

## Throughput

Two worker processes with four tasks each. At most 5,000 conversations are analysed per run; the rest are
stored and searched.

| Conversations | 1,000 | 10,000 | 100,000 |
| --- | --- | --- | --- |
| Ingested per second | 536 | 564 | 585 |
| Analysed per second | 51 | 69 | 63 |
| Time a task waited, p50 / p95 / p99 | 3.9 / 7.9 / 8.1 s | 26 / 56 / 58 s | 29 / 63 / 67 s |
| Time a task ran (10 conversations), p50 / p95 / p99 | 1.2 / 1.9 / 2.1 s | 1.0 / 1.6 / 1.8 s | 1.2 / 1.8 / 2.1 s |
| Peak memory while ingesting, with the data generator | 225 MB | 391 MB | 489 MB |
| Peak memory per worker | 253 MB | 322 MB | 327 MB |
| CPU per worker | 34% of a core | 32% | 31% |
| Database size | 23 MB | 85 MB | 674 MB |
| Failed tasks | 0 | 0 | 0 |

- About 2.5% of the generated rows are invalid or duplicates on purpose, so 97,500 of 100,000 are stored.
- **Runs differ a lot on this laptop.** The same 1,000 conversations were analysed at 35 to 76 per
  second during one day (the fastest before the new indexes), depending mostly on what else was running. Read these as "tens per
  second", and do not compare two sizes by their exact values.
- The waiting time is long because everything is queued at once. It measures the backlog, not a delay.
- Memory while ingesting grows because the benchmark generates its data in the same process, 5,000 rows at a
  time. Uploads alone stay flat (`pnpm test:load`).
- Ingestion writes 250 rows per transaction. Analysis commits 5.2 to 5.4 transactions per conversation, polling
  included. Single statements were not counted.

## Queries

Milliseconds, p50 / p95 / p99, 72 to 100 repetitions, one at a time.

| Query | 1,000 | 10,000 | 100,000 |
| --- | --- | --- | --- |
| Dashboard, 90 days | 26 / 36 / 45 | 76 / 89 / 111 | 280 / 331 / 402 |
| Chat: rates by product | 17 / 23 / 27 | 70 / 81 / 92 | 278 / 314 / 339 |
| Chat: evidence for a topic | 11 / 14 / 16 | 22 / 27 / 30 | 43 / 57 / 67 |
| Search for a common word | 11 / 12 / 15 | 13 / 15 / 17 | 13 / 16 / 21 |
| Search without a match | 5 / 10 / 12 | 5 / 7 / 10 | 7 / 10 / 14 |
| Conversation list, first page | 2 / 3 / 4 | 2 / 2 / 5 | 2 / 3 / 5 |
| Conversation list, text filter | 2 / 5 / 7 | 4 / 5 / 6 | 4 / 6 / 8 |
| One conversation | 3 / 5 / 5 | 2 / 3 / 4 | 3 / 5 / 6 |

The dashboard reads every conversation in the period to count it exactly, so it grows with the period. That
is acceptable to a few hundred thousand; after that, daily totals should be stored.

## What the plans led to

| Change | Measured on | Before | After |
| --- | --- | --- | --- |
| Trigram indexes for text search | 20,000, no match, p50 | 138 ms | 6 ms |
| Index for the newest extraction of each conversation | 20,000, dashboard, p50 | 112 ms | 89 ms |
| Plan each analytics query with its real values | 20,000, chat evidence, p50 | 118 ms | 17 ms |
| | 20,000, dashboard, p50 | 98 ms | 68 ms |

The third was a surprise. `EXPLAIN` showed 12 ms for a query that took 118 ms. After five runs of a prepared
statement PostgreSQL may switch to one plan for all values, and with optional filters that plan is poor.
The setting `plan_cache_mode = force_custom_plan` applies to these read-only transactions only. The variants
ran alternately on the same data and returned identical results. Fetching fewer rows before joining was
tried too and added nothing once the plan was right, so the simpler query stayed.

### What this benchmark hid

It runs `ANALYZE` before it measures queries, so PostgreSQL always knew the data. In real use there is a gap
between a burst of writes and the next automatic `ANALYZE`, and for a new customer that gap can be long.
Measured in that state, with another customer of the same size already known (median, ms):

| A new customer's | 1,500, before | 1,500, after | 20,000, after |
| --- | --- | --- | --- |
| Dashboard | no result within 8 s | 37 | 119 |
| Chat: rates by product | no result within 8 s | 26 | 112 |
| Chat: evidence for a topic | 513 (`main`: 4,487) | 19 | 65 |

PostgreSQL expected one row and chose nested loops that repeat a whole step for every conversation. The three
queries of this shape now run with `enable_nestloop = off`; all their joins are equalities, so hash joins
always apply. With current statistics the speed did not change (tables above). `apps/api/test/integration/planner-estimates.test.ts` keeps it that way.

The indexes cost space: at 20,000 conversations the database grew from 113 to 153 MB.

## The limit

Workers used a third of a core each, so they were waiting. Every model call updates one budget row of its
run, and those updates happen one after another: that is what makes the limit exact. With a real model
that needs a second or more per call this does not matter. If it ever did, each worker could reserve a share
of the budget at a time.

**Connections.** Each process keeps a pool (`connection_limit` in `DATABASE_URL`, 10 in the production
file). Keep processes x pool below PostgreSQL's `max_connections`.

## Recovery

A worker is killed with `SIGKILL` in the middle of a run; another one is running with a lease of 5 seconds.

| | Three sizes |
| --- | --- |
| Interrupted tasks finished again after | 7.6 to 7.8 s |
| Whole run finished after | 16.6 to 17.1 s |
| Missing or duplicate results | none |

With the default lease of 60 seconds, add about 55 seconds.

## Cost per conversation

2 model calls, 1,910 to 1,960 input and about 410 output tokens. **These are estimates** by this project's own
estimator for short synthetic conversations, not counts from a provider. At assumed prices of $1 and $4 per
million tokens that is about $0.0036. The formula and tokens are in the results; put in your own prices.

## Not run

1,000,000 conversations. The database would need about 7 GB next to an ordinary desktop on a 16 GB laptop, and
ingesting alone about 30 minutes; it would mostly have measured this machine.
