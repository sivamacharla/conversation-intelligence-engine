# Benchmarks

**Synthetic conversations, a mock model that answers instantly, one laptop.** This is not customer traffic and
says nothing about the speed of a real model. It shows how the queue, database and queries behave as data
grows, and where the limits are.

Machine: Intel i7-1355U (12 threads), 16 GB RAM, Windows 11, Node 24.18.0; PostgreSQL 17 and Redis 7.4
in Docker on the same machine, with an ordinary desktop (browser, sync client) running beside them.
Run on 2026-12-23. Full results are in [benchmarks/](benchmarks), the largest with query plans; those of the day before
are there too. **Nothing here was measured on AWS or with a real model.**

```bash
pnpm benchmark:mock --size 1000 --analyse 1000 --repeat 50
pnpm benchmark:mock --size 100000 --analyse 100000 --repeat 50 --plans     # about half an hour, 1.5 GB in a throwaway database
pnpm benchmark:tenants                                                     # several organizations, and a slow model
```

## Throughput

Two worker processes with four tasks each. *Stored* is ingested, masked and searchable. *Fully analysed* went through
discovery or its topics, extraction and critic, and has results. Without `--analyse` the tool analyses at most 5,000;
earlier versions of this page showed that. **"Analysed" means by the mock,** which answers in no time and has no bill.

| Rows sent | 1,000 | 10,000 | 100,000 |
| --- | --- | --- | --- |
| Conversations stored | 975 | 9,750 | 97,500 |
| **Conversations fully analysed** (discovery, extraction, critic) | **975** | **9,750** | **97,500** |
| Rows ingested per second | 568 | 422 | 581 |
| Analysed per second | 86 | 133 | 71 |
| Time for the whole analysis | 11 s | 73 s | 23 min |
| Time a task waited, p50 / p95 / p99, seconds | 2.2 / 4.1 / 4.4 | 30.9 / 61.2 / 64.3 | 655.7 / 1273.1 / 1332.0 |
| Time a task ran (10 conversations), p50 / p95 / p99, seconds | 0.7 / 0.9 / 1.0 | 0.5 / 0.8 / 1.0 | 1.0 / 1.7 / 2.1 |
| Peak memory while ingesting, with the data generator | 225 MB | 350 MB | 482 MB |
| Peak memory per worker | 251 MB | 340 MB | 384 MB |
| CPU per worker, of one core | 64% | 61% | 34% |
| Database size after ingesting | 23 MB | 85 MB | 675 MB |
| Failed tasks | 0 | 0 | 0 |
| Interrupted tasks redone after a worker was killed (lease 5 s) | 7.9 s | 8.0 s | 8.0 s |
| Results lost or doubled by that | none | none | none |

- About 2.5% of the generated rows are invalid or duplicates on purpose, so 97,500 of 100,000 are stored.
- **Runs differ a lot on this laptop.** The same work ran at 35 to 133 conversations per second on different occasions,
  depending on what else was running. Read these as "about a hundred per second", and do not compare two sizes by
  their exact values.
- The waiting time is long because everything is queued at once. It measures the backlog, not a delay.
- Memory while ingesting grows because the benchmark generates its data in the same process, 5,000 rows at a
  time. Uploads alone stay flat (`pnpm test:load`).
- Ingestion writes 250 rows per transaction. Analysis commits 5.0 to 5.3 transactions per conversation, polling
  included. Single statements were not counted.

## Several organizations at once

| Situation | Measured |
| --- | --- |
| 4 organizations with about 488 conversations each, started together | done after 8.4 to 14.9 s; 130.3 conversations per second in all; 0 results in the wrong organization |
| A small organization (48 conversations) by itself | 0.8 s |
| The same, started 3 s after a large one (1,950 conversations) | 12.1 s; the large one took 15.1 s |

The queue is first come, first served. Of organizations that start together, the one whose topics are found first
gets ahead. A small one that comes after a large one waits for most of its work. That is the honest answer to "noisy neighbour" here: no data ever crosses, but
time does. Workers that scale by waiting time soften it; a share per organization would solve it and is not built.

## A model that takes its time

Every model call waits 1.5 s before the mock answers. Each worker runs four tasks, each with four conversations at once.
This is a **simulated** delay; no real model was called, and a real one adds rate limits.

| Workers | Conversations per second | Time for 234 conversations |
| --- | --- | --- |
| 1 | 3.9 | 59.6 s |
| 2 | 7.2 | 32.3 s |
| 4 | 10.3 | 22.8 s |

Waiting costs a worker almost nothing, so a second worker nearly doubles the speed. Four help less here: the run has only
24 tasks for 16 places, and its topics are found by one task before the others can start. At this speed the limit of a
real provider (requests and tokens per minute) decides, not this system.

## Queries

Milliseconds, p50 / p95 / p99, up to 50 repetitions, one at a time, after the whole set has been analysed.

| Query | 1,000 | 10,000 | 100,000 |
| --- | --- | --- | --- |
| Dashboard, 90 days | 26 / 40 / 61 | 114 / 133 / 145 | 1079 / 1265 / 1265 |
| Chat: rates by product | 17 / 25 / 26 | 108 / 119 / 129 | 1046 / 1118 / 1199 |
| Chat: evidence for a topic | 10 / 16 / 20 | 31 / 36 / 40 | 336 / 371 / 382 |
| Search for a common word | 11 / 12 / 17 | 13 / 15 / 16 | 14 / 18 / 21 |
| Search without a match | 5 / 6 / 7 | 6 / 9 / 10 | 7 / 12 / 12 |
| Conversation list, first page | 2 / 3 / 4 | 2 / 3 / 3 | 2 / 3 / 6 |
| Conversation list, text filter | 2 / 4 / 5 | 5 / 6 / 9 | 4 / 5 / 5 |
| One conversation | 2 / 3 / 3 | 2 / 5 / 7 | 2 / 5 / 8 |

**The dashboard takes a second at 100,000.** Earlier versions of this page said 0.29 s. That was measured with 5,000 of the 100,000
analysed, so most rows had nothing to count. It reads every conversation in the period to count exactly, so it grows with the
period. A second is still usable; beyond this size daily totals should be stored. That is not built.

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

Workers used a third to two thirds of a core each, so they were waiting much of the time. Every model call updates one budget row of its
run, and those updates happen one after another: that is what makes the limit exact. With a real model
that needs a second or more per call this does not matter. If it ever did, each worker could reserve a share
of the budget at a time.

**Connections.** Each process keeps a pool (`connection_limit` in `DATABASE_URL`, 10 in the production
file). Keep processes x pool below PostgreSQL's `max_connections`.

## Recovery

A worker is killed with `SIGKILL` in the middle of a run; another one is running with a lease of 5 seconds. The last rows of
the first table show it: its tasks are done again in about 8 s, and nothing is missing or doubled.
With the default lease of 60 seconds, add about 55 seconds.

## Cost per conversation

2 model calls, 3,286 to 3,364 input and about 411 output tokens. **These are estimates** by this project's own
estimator for short synthetic conversations, not counts from a provider. A day earlier it was about 1,950 input: the
written definitions now go into both prompts. A model that thinks adds output tokens, which only a real run can show.

| Prices per million tokens, in / out | Per conversation | 100,000 conversations |
| --- | --- | --- |
| $0.10 / $0.50 (`gpt-6-luna`, `claude-haiku-5-5`) | $0.00053 | $53 |
| $2 / $10 (`gpt-6.2-sol`, `claude-sonnet-5-6`) | $0.01068 | $1068 |

## Memory of the workers

Peak 251, 340 and 384 MB at the three sizes. The production files give a worker 1 GB.

## Not run

1,000,000 conversations. The database would need about 7 GB next to an ordinary desktop on a 16 GB laptop, and
ingesting alone about 30 minutes; it would mostly have measured this machine.
