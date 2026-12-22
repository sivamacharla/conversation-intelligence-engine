# Architecture (milestone 1)

## Data flow

```
browser (React, :5190)
   │  multipart upload, cookie session + X-CIE-Client header
   ▼
Fastify API (:4010)
   auth plugin ─► role/tenant guard ─► route
   │
   ▼  POST /v1/ingestion/batches
runIngestionBatch (packages/db)
   1. Idempotency-Key lookup (docs/API.md): replay, wait for a running batch, replay a
      file error, recover a failed batch (key moves to a new batch, retry_of), or 409
   2. create batch            status: received
   3. CAS → processing, lease heartbeat every lease/3 (heartbeat_at, database clock)
   4. ingestStream (packages/ingestion), streaming, bounded memory:
        size meter + SHA-256 (+ first-64-KiB fingerprint) ─► format sniff
        ─► line splitter (strict UTF-8) / CSV parser (invalid UTF-8 marked, rows rejected)
        ─► normalizeRecord: validate (duplicate keys, times, zones), UTC time, speakers,
           REDACT with mask spans, segments + offsets, content hash
        ─► in-batch dedupe ─► chunks of 250 ─► IngestionSink
   5. PrismaIngestionSink, one transaction per chunk (retried on deadlock, max 5 attempts):
        re-check uploader access ─► INSERT … ON CONFLICT DO NOTHING RETURNING, rows sorted
        by external_id ─► segments (with mask spans) for inserted rows ─► classify skipped
        rows (duplicate or external_id_conflict, stored as rejections) ─► write batch
        counters + heartbeat + received-bytes fingerprint WHERE status = 'processing'
        (fence: 0 rows → roll back)
   6. CAS → completed | completed_with_errors | failed (counters left as committed)
   ▼
PostgreSQL 17 (pgvector image; extension enabled in milestone 2)
```

Recovery: the API runs a reconciler at startup and every lease/2. It fails batches whose heartbeat
is older than the lease (`ingestion_interrupted`). Their counters are already exact, because they
were written in the same transactions as the rows. A client disconnect fails the batch at once.

Ingestion runs inside the HTTP request in milestone 1 (ADR 0003). Milestone 2 moves large batches to
a BullMQ worker. The pipeline already talks to an injected `IngestionSink`, so the worker will reuse
it unchanged.

## Packages and boundaries

- `contracts` has no Node dependencies, so the web app imports its types too. It defines DTOs,
  error codes, permissions and the three state machines.
- `ingestion` is pure: no database and no HTTP. Input is an async byte stream and a sink.
  Unit-testable with an in-memory sink.
- `db` owns every query. Each query function takes `organizationId` as a required argument; there is
  no unscoped read helper.
- `api` only composes: config, logger, plugins and thin routes. `buildApp(deps)` is used both by
  the server and by the integration tests (through `inject`).
- `evals` generates datasets. Its labels predict exact ingestion outcomes, and a test runs the real
  pipeline against them.

## Schema highlights

| Table | Key constraints |
| --- | --- |
| `ingestion_batches` | `UNIQUE (id, organization_id)`; `UNIQUE (organization_id, idempotency_key)`; FK `(retry_of_batch_id, organization_id)` → batch, `UNIQUE (retry_of_batch_id, organization_id)`; index `(status, heartbeat_at)`; CHECK accepted + duplicates + rejected ≤ total_rows; CHECK SHA-256 shape (file, head, received); `received_bytes` + `received_sha256` written with each chunk (recovery identity) |
| `ingestion_rejections` | FK `(batch_id, organization_id)` → batch |
| `conversations` | `UNIQUE (organization_id, external_id)`; FK `(batch_id, organization_id)` → batch; CHECK segment_count > 0; CHECK hash shape |
| `transcript_segments` | FK `(conversation_id, organization_id)` → conversation; `UNIQUE (conversation_id, segment_index)`; CHECK 0 ≤ char_start ≤ char_end; `redactions` JSONB mask spans (NULL before redact-v2) |
| `agent_runs` / `agent_tasks` | FK `(batch_id, organization_id)` and `(run_id, organization_id)`; CHECK attempts within max_attempts ≤ 20; lease owner and expiry columns |
| `sessions` | `token_hash` only (SHA-256 of a 256-bit random token) |

The composite foreign keys make a cross-tenant reference fail in the database, even if application
code is wrong. The integration tests try this directly.

## Text model

- `transcript_text` is the masked segments joined with `\n`. Each segment stores `char_start`/`char_end`
  as UTF-16 code-unit offsets into it. The tests assert `transcriptText.slice(start, end) === segment.text`
  for every segment. Milestone 2 evidence spans will use the same offsets.
- Normalisation steps:
  - Unicode NFC.
  - Line endings to `\n`.
  - Strip control characters and bidi/zero-width characters.
  - Replace lone surrogates with U+FFFD (PostgreSQL rejects them).
  - Remove Unicode noncharacters (the redactor uses U+FDD0-U+FDEF internally).
- Long turns are split at a sentence end, a space, or hard, but the cut is always moved to a
  grapheme-cluster boundary (`Intl.Segmenter`) and never lands inside a mask. Each segment stores its
  mask spans (`redactions`, offsets into the segment text), so placeholder-shaped text in the input
  is never confused with a mask.
- The content hash is SHA-256 over a canonical JSON of external ID, UTC start, source zone, metadata
  and turns. It is computed **before** masking, so masking-rule changes don't create false duplicates.
  It is never displayed as a secret. For numbered speakers (`speaker N`) the number is part of the
  turn, so swapping speakers is a change; for recognised roles only the role counts.
- Speakers:
  - Known aliases map to `agent`, `customer` or `system` (a `Map` lookup; inherited object
    property names are never roles).
  - `Speaker 1`-style labels map to `unknown` and keep the normalised label (`Speaker 01` → `speaker 1`).
  - Any other label maps to `unknown` with the label dropped, because it may be a person's name.

## State machines

Defined in `packages/contracts/src/state-machine.ts`. They are enforced with
`UPDATE … WHERE id = ? AND organization_id = ? AND status IN (allowed predecessors)`, and the row
count says whether the writer won. Tests cover illegal jumps, eight concurrent writers (exactly one
wins), the wrong tenant, and task lease ownership.

## Decisions

See [ADRs](ADRs/):

- 0001: monorepo and stack
- 0002: custom agent runtime instead of LangChain/LangGraph
- 0003: ingestion, dedupe and redaction
- 0004: demo auth and tenancy

## Ports

| Service | Address |
| --- | --- |
| API | 127.0.0.1:4010 |
| Web (Vite) | 127.0.0.1:5190, proxies `/v1` and `/health` to the API |
| PostgreSQL | 127.0.0.1:5442 (loopback only) |
