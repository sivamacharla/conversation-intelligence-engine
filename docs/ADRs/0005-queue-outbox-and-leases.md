# ADR 0005: Queue, transactional outbox, leases and recovery

- Status: accepted (milestone 2)
- Date: 2026-12-22

## Context

Analysis runs make many slow, failure-prone model calls. Work must survive a worker crash, a lost
queue message, a Redis restart and duplicate deliveries, and it must never write results twice or
write them for a cancelled run.

## Decision

- **PostgreSQL is the source of truth.** `agent_runs` and `agent_tasks` hold all state; Redis
  (BullMQ) only carries "look at task X" messages.
- **Transactional outbox.** A task and the `outbox_events` row announcing it are written in one
  transaction. A relay publishes due events with `FOR UPDATE SKIP LOCKED` and uses the event id as the
  BullMQ job id. Delivery is at least once.
- **Compare-and-set claims and leases.** A worker claims `pending → leased → running` with a lease;
  a heartbeat renews it. Every commit locks the run row first (one lock order everywhere), then
  checks that the task is still running under this worker's lease and that the run is still running.
  A worker whose lease was taken over commits nothing.
- **Retries in the database, not the queue.** Retryable failures go back to `pending` with a delayed
  outbox event (2 s, 8 s, 32 s … capped at 5 min) until `max_attempts`, then `dead_lettered`.
- **Reconciler.** Expired leases are recovered, and pending tasks with no unpublished event for a
  while are announced again, which also covers data lost by Redis.
- **Budgets in the database.** One atomic `UPDATE` per model request holds the worst case, so the run
  budget is shared exactly by all workers.

## Consequences

- Duplicate or replayed messages are no-ops by construction; tests deliver duplicates on purpose.
- A crash between publishing and marking an event published republishes it; harmless.
- Dead-lettered tasks finish their run as `failed` with partial results kept. Replay works only while
  the run is still running; otherwise a new run is started (it can reuse the taxonomy).
- Postgres does more coordination work (row locks per commit). Tasks are coarse (≤ 10 conversations)
  to keep that small.
