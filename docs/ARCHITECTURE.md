# Architecture

## The system at a glance

```mermaid
flowchart LR
  browser([Browser]) -->|HTTPS| web[nginx<br/>web app, CSP]
  web -->|/v1| api[API<br/>Fastify]
  api -->|rows + outbox event<br/>in one transaction| pg[(PostgreSQL<br/>state, results, budgets,<br/>outbox, audit)]
  api -.->|shared rate limits| redis[(Redis<br/>BullMQ)]
  api -->|recordings, uploads| files[(uploads<br/>folder or S3)]
  subgraph workers [Workers]
    analysis[analysis<br/>discover, extract, critic,<br/>uploads, actions, retention]
    audio[audio<br/>transcription]
  end
  pg -->|outbox relay| analysis
  analysis -->|announce| redis
  redis -->|look at job X| analysis
  redis --> audio
  analysis <-->|lease, commit| pg
  audio <-->|lease, commit| pg
  files --> analysis
  files --> audio
  api --> gate{price? limits?<br/>run budget?}
  analysis --> gate
  audio --> gate
  gate -->|default| mock[mock providers]
  gate -.->|opt-in, paid| real[OpenAI / Bedrock /<br/>speech-to-text]
  api -.-> otel[OpenTelemetry collector]
  analysis -.-> otel
```

The agents, and what stands between a model's answer and the database:

```mermaid
flowchart LR
  conv[masked<br/>conversations] --> disc[Discovery agent<br/>proposes topics from a sample]
  disc --> tax[(taxonomy<br/>version)]
  conv --> ext[Extraction agent<br/>fields, topics, quotes]
  tax --> ext
  names[product names<br/>of the organization] --> ext
  ext --> code1{code: quote exact?<br/>own conversation?<br/>injected text?}
  code1 --> code2{code: can the quote<br/>carry the claim?}
  code2 --> critic[Critic agent<br/>may be another model]
  critic -->|rejected, once| rev[Extraction again<br/>may be a stronger model]
  rev --> code1
  critic -->|supported| ok[(accepted)]
  critic -->|unsure or rejected twice| person[(held for a person)]
  code2 -->|no| person
  ok --> sql[SQL statistics<br/>counts, intervals]
  sql --> chat[Chat planner and composer<br/>point at results]
  chat --> code3{code: checks each claim,<br/>writes the sentence}
  sql --> act[Action planner<br/>proposes]
  act --> code4{code: allowed type?<br/>no money, no orders?}
  code4 --> human[a person approves] --> mocksys[mock system]
```

PostgreSQL holds all state. Redis only carries "look at this job" messages and rate-limit counters,
so losing it loses nothing. Dashed lines are optional or carry no state.

The sections below follow the milestones: ingestion (1), the
[analysis engine](#analysis-engine-milestone-2) (2),
[analytics, chat and actions](#milestone-3-intelligence-chat-actions-and-feedback) (3), and
[grounding, recovery, budgets, accounts and audio](#milestone-4-grounding-recovery-budgets-accounts-and-audio) (4),
and what the [release review](#release-review-deletion-late-work-and-honest-lists) changed.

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

The same pipeline runs in two places: inside the request (`POST /v1/ingestion/batches`, ADR 0003) and in
a worker (`POST /v1/ingestion/jobs`), because it talks to an injected `IngestionSink`. The web app offers
both and uses the worker for large files.

## Packages and boundaries

- `contracts` has no Node dependencies, so the web app imports its types too. It defines DTOs,
  error codes, permissions and the three state machines.
- `ingestion` is pure: no database and no HTTP. Input is an async byte stream and a sink.
  Unit-testable with an in-memory sink.
- `db` owns every query. Each query function takes `organizationId` as a required argument; there is
  no unscoped read helper. The worker's housekeeping (reconciliation, retention, expired sessions)
  is the exception: it works across tenants by design and returns counts, never content.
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

## Analysis engine (milestone 2)

```
POST /v1/analysis/runs (Idempotency-Key)            browser: Analysis, run, topic explorer, evidence
   │  one transaction: agent_run (queued) + first task + outbox_event
   ▼
outbox_events ── relay (SELECT … FOR UPDATE SKIP LOCKED, job id = event id) ──► Redis / BullMQ
                                                                                 │ "look at task X"
worker (apps/worker) ◄───────────────────────────────────────────────────────────┘
   1. claim: lock run row ─► task pending → leased → running (compare-and-set), lease + attempt++
   2. heartbeat extends the lease; stops the task if the lease moved or the run stopped
   3. stage work, outside any transaction, through the agent runtime:
        discover: stratified sample (product × region × month) ─► discovery agent per 25
                  conversations ─► deterministic merge ─► taxonomy (+ "unclassified")
        extract:  ≤ 10 conversations per task ─► extraction agent ─► critic ─► regenerate failed
                  fields (≤ criticRounds) ─► record with per-field review state
   4. commit: lock run row ─► fence (still running, lease still mine, run still running)
        ─► write results ─► task succeeded ─► next tasks + outbox events ─► finish the run when
        no task can still progress (summary computed from stored rows)
   failures: retryable → pending again with a delayed outbox event (2 s, 8 s, …), then
             dead_lettered; permanent → failed_permanent; the run fails with partial results kept
reconciler (every 15 s): expired leases → pending / dead-letter; pending tasks with no unpublished
             event for 2 min → re-announced (covers a lost Redis); duplicates are harmless
```

### Agent runtime (`packages/agents`)

No LangChain or LangGraph (ADR 0002). An `AgentDefinition<I, O, R>` has a version, a Zod input and
output schema, a prompt, and a deterministic `review(input, output)` that returns the cleaned result
and its problems. `runAgent` validates the input, calls the provider, runs `review`, and asks again
once (configurable 0-2) with a repair note that lists **codes and field paths only**. The registry
holds exactly three agents (discovery, extraction, critic) and refuses unknown names.

**The model gets no tools.** It reads one data block and returns one JSON object. Every effect
(storing rows, queueing tasks) is done by code after validation, so a model cannot run SQL, shell
commands, HTTP requests or writes.

Prompts keep instructions and data apart: the task is in the system and user instructions; the
transcript goes only into a `<<<DATA … DATA>>>` block as JSON, with the markers escaped inside it,
under a notice that the content is untrusted. Topic meanings and the organization's product names go there
too, because they can come from uploaded files.

What each label means is written once (`definitions.ts`). The extractor, the critic and the people who label the
evaluation sets all work from it.

### Validation of model output

| Check | Effect |
| --- | --- |
| Output schema (Zod): statuses, enums, lengths, confidence in [0, 1], topic key pattern | failure → `invalid_output`, retried at the provider level |
| Evidence: segment belongs to this conversation, quote is exact, span does not split a character | wrong offsets re-anchored to the exact quote; otherwise the evidence is dropped |
| A claim with no valid evidence left | field `rejected` (`no_valid_evidence`) |
| Evidence only from text that looks like an injected instruction | field `needs_review` |
| The quote cannot carry the claim: a promise as a resolution, politeness as a feeling, somebody else's words as the customer's, no word about time as urgency, a later denial, signals both ways, a product the organization does not have (`semantics.ts`) | field `needs_review` with the reason; the value is not changed |
| Free text a model wrote | redacted with the ingestion rules, links replaced by `[URL]`, control characters removed |
| Topic keys not in the taxonomy | dropped; none left → `unclassified` |
| Critic verdict per claim: `pass` / `fail` / `uncertain` and a reason code (no free text) | `fail` → the field is regenerated; still failing or uncertain → `needs_review` |

Fields keep three statuses apart: `present` (with evidence), `not_mentioned`, and `explicitly_none`
(with evidence). Missing data is never filled in.

### Providers (`packages/providers`)

`LlmProvider.generate()` takes messages, a Zod schema, an output-token cap, a timeout and an
`AbortSignal`, and returns validated output, usage, latency and the provider's request id.

- **Mock** (default): deterministic keyword rules per agent purpose, with fault injection (empty,
  malformed, schema-invalid output; rate limit; outage; timeout; following injected instructions;
  fabricated or foreign evidence). It is not a language model.
- **OpenAI**: Chat Completions with a JSON-schema response format, through `fetch`. Tested against a
  local fake server only.
- **Bedrock**: Converse API, with a structured output or, for models without it, one forced tool. Tested
  with a fake client only.

Models of one provider differ, so each has settings (`settings.ts`), with defaults for the GPT-5/6 and Claude 5
families from their documentation and `LLM_MODEL_SETTINGS` to change them:

| Setting | Why |
| --- | --- |
| Temperature or none | Reasoning models refuse the parameter |
| Effort, and room for thinking | Thinking is billed as output. It is added to the request's limit *and* to what is reserved |
| Largest request | Checked before sending: the context window, or the end of the price tier |
| How the schema is asked for | Strict where the model supports it. What a provider cannot enforce (lengths, counts) is said in words and still checked here |
| Least timeout | The first use of a schema can take 90 s on Bedrock |

One function puts a provider to use (`guardProvider`): hold the worst case, call, record, charge, retry. Which failures
do what:

| | Retried | Second model, if configured |
| --- | --- | --- |
| Outage, timeout, rate limit, no connection | Yes, with growing random pauses; a `Retry-After` is waited out in full or not at all | Yes, after the retries |
| Unknown model | No | Yes |
| Unusable answer | Yes | No |
| Refusal, bad request, too large, credentials, used-up quota, spending limit, cancelled | No | No: another model must not be a way round them |

A second model needs `LLM_FALLBACKS`, belongs to the same provider, has its own price, and counts against the same limits.
`LLM_ROUTES` sends a purpose to another model: `critic.review` to a stronger critic, or `extraction.revise`, the second
look at claims the critic rejected, so that only the doubtful part pays for a stronger model.

Wrappers, applied per request: `withRetries(withBudget(withInstrumentation(provider)))`. Retries use
exponential backoff with jitter and honour `Retry-After`; invalid output counts as retryable. The
budget gate holds each request's worst case (estimated input plus output allowance) before it is
sent and corrects it to the reported usage afterwards. In the worker the gate is a single atomic
`UPDATE agent_runs … WHERE llm_requests + 1 <= max AND llm_tokens + hold <= max`, so it holds across
workers. Instrumentation writes one `llm_calls` row per request (metadata only) and an
OpenTelemetry span.

### Schema additions (migration `20261223000000_analysis`)

| Table | Key constraints |
| --- | --- |
| `taxonomy_versions` | `UNIQUE (organization_id, version)`, `UNIQUE (run_id)`; versions allocated under an advisory lock |
| `topics` | `UNIQUE (taxonomy_version_id, key)`; CHECK key pattern |
| `extractions` | `UNIQUE (run_id, conversation_id)` (retries are idempotent); CHECK confidence and support in [0, 1] |
| `evidence_spans` | FK `(segment_id, organization_id)` → segment; CHECK 0 ≤ start < end |
| `topic_assignments` | `UNIQUE (extraction_id, topic_id)`; rank 0 = primary |
| `llm_calls` | metadata only: purpose, provider, model, status, error kind, tokens, latency |
| `evaluation_results` | per-suite metrics |
| `outbox_events` | partial index on unpublished events |
| `agent_runs` | `+ summary`, `llm_requests`, `llm_tokens` (budget counters), `cancel_requested_at` |

Every new table carries `organization_id`, and every reference is a composite `(id, organization_id)`
foreign key.

### Observability

- **Traces.** The API opens one SERVER span per request (`<METHOD> <route template>`, status code,
  organization slug; never the URL, query string or body) and continues an incoming W3C
  `traceparent`. Work it hands to the worker (analysis tasks, ingestion jobs) stores that
  traceparent in the outbox payload; the worker runs each job in a CONSUMER span whose parent is the
  request span, and agent (`agent <name>`) and model (`llm <purpose>`) spans nest under it. Spans are
  no-ops until `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set, which registers the OpenTelemetry trace
  SDK with an OTLP/HTTP exporter in each process (`packages/observability/src/otel.ts`). Retries
  re-announced by the reconciler do not carry the original trace.
- **Metrics.** `GET /v1/ops/metrics` (admin): model calls, failures by kind, tokens (marked when
  estimated), cost from configured prices and latency percentiles from the `llm_calls` ledger (every
  call: analysis runs, chat answers and action proposals); task throughput, retries and duration from
  `agent_tasks`; queue depth from the outbox; and this API process's request counts and p50/p95/p99
  over a bounded window. All measured, none estimated.
- **Logs.** One line per request (method, route template, status, duration, organization). Logs and
  span attributes carry ids, purposes, counts and error kinds, never prompts, answers or transcript text.

## Milestone 3: intelligence, chat, actions and feedback

```text
             analytics (exact SQL)                 chat                         actions
  conversations ─┐                     question → planner (model, ≤3 calls)   insight → planner (model)
  extractions  ──┼─ windowCells() ──┐     │ typed args, validated              │ allowlisted type + strict payload
  assignments  ──┘   one grouped    │     ▼                                    ▼
                     read-only      │  5 read-only tools (fixed SQL)        validator (code)
                     query          │     │ facts + evidence                   │ refused → rejected_by_validator
                                    ▼     ▼                                    ▼
                    rates + intervals   composer (model) → checkAnswer       pending_approval ── person (approver)
                    comparisons         numbers ∈ facts, citations known       │ approve: outbox event
                    trends (tests)        │ (since milestone 4: see below)     ▼
                    → overview API        ▼                                  worker: execute once → mock ticket
                    → insights          answer + sources + feedback          audit_events (append-only)
```

- **Analytics** (`packages/db/src/intelligence/analytics.ts`). One grouped SQL query per window
  returns cells (topic × product × region × week) with exact counts: population, analysed, verified
  topics, sentiment and resolution claims and their verified values, complaints. Everything else
  (rates, Wilson intervals, Newcombe differences, z-tests, Simpson checks, trends) is computed in
  code from those counts (`packages/contracts/src/stats.ts`), so every number traces to a count.
- **Chat** (`packages/agents/src/chat`, `packages/db/src/intelligence/chat.ts`). The model never
  sees the database: it picks tools and points at their results. How the answer is written and
  checked changed in milestone 4, below.
- **Actions** (`packages/agents/src/actions.ts`, `packages/db/src/intelligence/actions.ts`). The
  planner proposes; deterministic code validates; only a person with `actions:approve` can approve;
  the worker executes against mock tables. Text in transcripts cannot cause execution: a proposal
  needs an approval row from a user, and instruction-like or financial text is refused before that.
- **Feedback** is stored with the producing prompt version, provider and model; `/v1/prompts`
  publishes a SHA-256 per prompt, and analysis runs record the prompt versions they used. Quality
  per version comes from feedback; nothing retrains automatically.
- **Asynchronous ingestion** (`packages/db/src/ingestion-jobs.ts`). Upload → file on disk → job +
  outbox event → worker streams the file through the normal ingestion service → file removed.
  Heartbeat, stale-job recovery, lost-message re-announcement and bounded retries.

Schema additions: migrations `20261224000000_reliability` (cost columns, model confidence, topic
evidence with a FK that forces evidence to cite its own conversation), `20261224000100_intelligence`
(chat, insights, proposals, executions, mock tickets, append-only `audit_events` enforced by
triggers, feedback, ingestion jobs) and `20261224000200_llm_calls_outside_runs` (ledger rows for
chat and action calls).

## Milestone 4: grounding, recovery, budgets, accounts and audio

### Claims, not prose

Checking that every number in a model's answer exists somewhere in the results is not enough: "Router
complaints were 40%" passes when 40% is the figure for modems. So the model no longer writes text.

```text
tool results ── facts {id, metric, subject, window, numerator, denominator, value, low, high, sufficient}
      │         quotes {id, conversation, segment, text}
      ▼
composer (model) returns claims by id:   fact r1.f2 | comparison r1.f2 vs r1.f3 | ranking | trend |
      │                                  quote e1 | limitation (fixed list)
      ▼
code: does each id exist? same metric and window? enough data? is the difference significant after
      correcting for the number of comparisons?          ── no → the claim is dropped
      ▼
code writes the sentence with subject, period, counts and citation (statements.ts)
      ▼
checkAnswer: every line of the finished answer must be word for word a sentence the results support
```

The cost is that a true paraphrase is refused as well, and answers read plainly. That is the trade.

### Every kind of work has the same recovery

| | Analysis task | Uploaded file | Recording | Approved action |
| --- | --- | --- | --- | --- |
| Announced through the outbox, in the transaction that created it | yes | yes | yes | yes |
| Claimed by compare-and-set with a lease | task lease | job heartbeat | lease | lease |
| Heartbeat while working | yes | yes | yes | yes |
| Commit refuses a worker that lost its claim | yes | yes (attempt number, batch fence) | yes | yes |
| Attempts limited | `max_attempts` | 3 | 3 | 3 |
| Repeating it is harmless because of | `UNIQUE (run, conversation)` | row deduplication | `UNIQUE` live SHA-256 | one execution row per proposal |
| Can be cancelled | yes | yes | yes | before it runs |

The reconciler looks for expired leases, announces waiting work whose message was lost, and gives up
on work that failed too often, with a reason. Events that can never be published are set aside
(`dead_lettered_at`) instead of blocking the ones behind them. The guarantee is *at least once
delivery, one committed effect*. For a future executor that calls an outside system, that system must
accept an idempotency key; the mock ones only write to this database.

### Money

A paid call passes three gates or is not made: the model has a configured price; the organization has
daily and monthly limits; the run's budget has room. Each call reserves its worst case with the limit
in the `WHERE` clause, in one transaction with a reservation row, and is settled exactly once. A
reservation left by a dead process is charged at its worst case after 15 minutes; if the call reports after
all, what it used replaces the assumption, once. A call can still use more than its reservation: then all of it is
charged and the next call is refused, so a limit can be passed by the difference of the calls in flight and not more. `LLM_ROUTES` can give
some purposes another model of the same provider; it is configuration and never reacts to errors.

### Accounts, retention and deletion

Password accounts and invitations exist only when demo sign-in is off, and the reverse (ADR 0006).
Conversations can expire after a number of days per organization. Deleting a conversation deletes its
segments, extractions and evidence by foreign key, and clears chat answers, insights and other copies
of its text in the same transaction. How that holds while other work is running is described below.

### Recordings

`packages/transcription` parses WAV and MP3 headers itself, and defines `TranscriptionProvider`. A
worker with the `audio` role transcribes the file, turns the turns into the same input as an
uploaded transcript, and sends it through the same redaction, segmentation and deduplication. The
mock returns a fixed transcript that does not come from the audio, and says so.

### Search and analytics at size

Searching text for a substring read every row; trigram indexes (`pg_trgm`) replaced that. Measurements
and query plans are in [BENCHMARKS.md](BENCHMARKS.md).

Schema additions: migrations `20261226000000` to `20261226000400` (statements and leases, spending
limits, accounts and retention, audio jobs, indexes).

## Release review: deletion, late work and honest lists

### A deletion against everything that is running

```text
writer (answer, insight, extraction,         deletion
topics, feedback)
──────────────────────────────────────       ─────────────────────────────────────────────
reads a quote ... minutes may pass ...
BEGIN                                        BEGIN
  lock the conversations FOR KEY SHARE         lock the conversations FOR UPDATE
  leave out (or refuse) those that are gone    remove every copy and reference
  write                                        leave a marker, delete
COMMIT                                       COMMIT
```

The two locks exclude each other, so there are two orders and both are right: the deletion finds the new copy,
or the writer finds the conversation gone. Locks are taken in id order. For an extraction this also means that
one deleted conversation no longer fails the whole task, whose retry paid for the other nine again.

Work can also start before a deletion and end long after it: an upload that is resumed, a recording whose worker
died. The marker (`deletion_markers`: a hash of the external id, kept 30 days) is compared with the time the work was
received. A new upload after the deletion is a person's decision and is accepted.

### Stored files

A file is removed right after the transaction that makes it unnecessary, and a process can die in between. No row
then points to the file, so recovery starts from the storage: workers remove uploads older than an hour that no
waiting or running job needs. Only "no such file in a folder that exists" (or S3's `NoSuchKey`) counts as a lost upload;
any other error is the storage's, and the job waits for it.

## Storage for uploads (`packages/storage`)

One interface, `ObjectStore` (put, open, delete, list, check), and two implementations that pass the same tests: a folder
for one machine, and S3 for several. `STORAGE_DRIVER` chooses.

- **Keys** are `org/<organization>/<random>.upload`. The name of the file is not in them. Before a worker reads or removes an
  upload it checks that the key belongs to the job's organization, so a wrong row cannot reach another tenant's file.
- **Streaming.** Nothing is held in memory: at most two parts of 8 MB per upload to S3. The size is limited while bytes
  arrive. A broken upload leaves nothing: the folder writes to a `.partial` name first, S3 aborts the multipart upload.
- **Checksums.** S3 checks each part. The SHA-256 of what arrived is saved with the job, and a worker reads the upload to its
  end and compares before the first row is stored or a transcription is paid for.
- **Failures.** Away, refused, throttled or expired credentials: new uploads get 503, waiting jobs try again for an hour
  without using up their attempts. Damaged: tried again, then `upload_damaged`. Gone: fails at once.

### Lists that were cut

A result shows at most ten groups. It used to keep the largest ones, and "highest rate" then meant the highest of
those. Now the list keeps both ends of the ranking, says how many groups were compared, and corrects significance
for all of them. Where a list keeps one end only (topics by size), the other end is not ranked at all.

### Facts are checked, not trusted

Every fact carries two counts. Its percentage and interval are recomputed from them wherever a sentence is written
or checked, and a trend must follow from its two facts and its test. A fact that contradicts itself produces no
sentence. Nothing in this code produces such facts today; the check is there for the day something does.

Schema addition: migration `20261227000000_deletion_markers`.

## Decisions

See [ADRs](ADRs/):

- 0001: monorepo and stack
- 0002: custom agent runtime instead of LangChain/LangGraph
- 0003: ingestion, dedupe and redaction
- 0004: demo auth and tenancy
- 0005: queue, outbox, leases and recovery
- 0006: password accounts next to demo sign-in
- 0007: chat answers are claims, and code writes the sentences

## Ports

| Service | Address |
| --- | --- |
| API | 127.0.0.1:4010 |
| Web (Vite) | 127.0.0.1:5190, proxies `/v1` and `/health` to the API |
| PostgreSQL | 127.0.0.1:5442 (loopback only) |
| Redis | 127.0.0.1:6390 (loopback only, AOF on, `noeviction`) |
