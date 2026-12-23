# API (milestones 1 to 4)

Base URL in development: `http://127.0.0.1:4010`. The web app reaches it through the Vite proxy on
`http://localhost:5190`.

## Authentication

- `POST /v1/auth/demo-login` with `{ "email": "analyst@harborview.example" }` sets an `httpOnly`,
  `SameSite=Strict` cookie named `cie_session`. API clients may add `"issueBearerToken": true` to
  get the token in the body and send it as `Authorization: Bearer <token>`. The web app never requests this.
- Demo login exists only when `DEMO_LOGIN_ENABLED=true`. The API refuses to start with it enabled
  when `NODE_ENV=production`. With it off, people use passwords; exactly one of the two is on, and
  `GET /v1/auth/mode` says which.
- `POST /v1/auth/login` with `{ email, password, organizationSlug? }` sets the same cookie. Someone who
  belongs to several organizations gets the list to choose from. Every failure is the same `401`,
  whether the account exists, is locked or the password is wrong. Repeated failures lock the account
  for a growing time.
- Accounts are created only by invitation: `POST /v1/auth/accept-invitation` with `{ token, password }`.
  A token works once and for seven days. Passwords have at least 12 characters.
- A session ends after `SESSION_TTL_HOURS`, or earlier after `SESSION_IDLE_MINUTES` without use.
  Changing a password ends the account's other sessions.
- Cookie-authenticated `POST` requests must send `X-CIE-Client: web` (CSRF check). Bearer requests do not.
- The server stores only a SHA-256 hash of each token. The role is re-read from the membership on every request.

## Endpoints

| Method | Path | Permission | Notes |
| --- | --- | --- | --- |
| GET | `/health/live` | none | Process is up |
| GET | `/health/ready` | none | Database reachable (`503` otherwise). `checks.storage` says whether uploads can be stored; it is asked every 30 s and does not make the API unready |
| GET | `/v1/auth/demo-users` | none | Demo mode only |
| POST | `/v1/auth/demo-login` | none | Rate-limited (default 20/min per IP) |
| GET | `/v1/auth/mode` | none | `demo` or `password` |
| POST | `/v1/auth/login` | none | Password sign-in; rate-limited like demo login |
| POST | `/v1/auth/accept-invitation` | none | Joins an organization; rate-limited |
| POST | `/v1/auth/password` | signed in | Changes the caller's password (`204`) |
| POST | `/v1/auth/logout` | signed in | Revokes the session, clears the cookie (`204`) |
| GET | `/v1/me` | signed in | User, organization, role, permissions |
| GET | `/v1/ingestion/limits` | `ingestion:read` | Size, row and field limits |
| POST | `/v1/ingestion/batches` | `ingestion:create` (admin, analyst) | `multipart/form-data`, field `file`; optional `Idempotency-Key` header; rate-limited (default 10/min) |
| GET | `/v1/ingestion/batches` | `ingestion:read` | Keyset pages, newest first (`limit` 1–100, `cursor`) |
| GET | `/v1/ingestion/batches/:id` | `ingestion:read` | `404` for another tenant's batch |
| GET | `/v1/ingestion/batches/:id/rejections` | `ingestion:read` | Rejected rows by row number |
| GET | `/v1/conversations` | `conversation:read` | Filters: `batchId`, `product`, `region`, `team`, `from`, `to` (ISO with offset), `q` (2–100 chars) |
| GET | `/v1/conversations/facets` | `conversation:read` | Counts by product, region, team, plus date range (optional `batchId`) |
| GET | `/v1/conversations/:id` | `conversation:read` | Segments with offsets, mask spans (`redactions`), hash, versions |
| POST | `/v1/analysis/runs` | `analysis:run` (admin, analyst) | Starts a run (`202`); `Idempotency-Key` required; rate-limited (default 10/min). See below |
| GET | `/v1/analysis/runs` | `analysis:read` | Keyset pages, newest first |
| GET | `/v1/analysis/runs/:id` | `analysis:read` | Status, task counts by stage and status, usage, budget, summary |
| POST | `/v1/analysis/runs/:id/cancel` | `analysis:run` | `200` with the cancelled run; `409` if it already finished |
| GET | `/v1/analysis/taxonomies` | `analysis:read` | Taxonomy versions, newest first |
| GET | `/v1/analysis/taxonomies/:id` | `analysis:read` | Topics with the number of conversations whose primary topic each is |
| GET | `/v1/analysis/topics/:id/conversations` | `analysis:read` | Conversations assigned to a topic (any rank), with status, confidence and the extracted issue |
| GET | `/v1/analysis/conversations/:id/extraction` | `analysis:read` | Newest extraction: fields with review state, critic verdict and exact evidence; `404` if never analysed |
| POST | `/v1/analysis/tasks/:id/replay` | `analysis:admin` (admin) | Puts a dead-lettered task back in the queue while its run is still running; otherwise `409` |
| POST | `/v1/ingestion/jobs` | `ingestion:create` | Asynchronous upload: stores the file, queues a job, `202` with the job. `429` while 5 jobs are waiting for the organization. See below |
| GET | `/v1/ingestion/jobs` | `ingestion:read` | The latest jobs with progress (`processedBytes` of `byteSize`) |
| POST | `/v1/ingestion/jobs/:id/cancel` | `ingestion:create` | Cancels a waiting job at once and a running one at its next step; `409` when finished |
| POST | `/v1/audio/jobs` | `ingestion:create` | Uploads a WAV or MP3 recording for transcription (`202`). See below |
| GET | `/v1/audio/jobs`, `/v1/audio/jobs/:id` | `ingestion:read` | Transcription jobs; the list also gives the size limit |
| POST | `/v1/audio/jobs/:id/cancel` | `ingestion:create` | Cancels a transcription |
| GET | `/v1/ingestion/jobs/:id` | `ingestion:read` | Job status, attempts, batch id once done; `404` for another tenant |
| GET | `/v1/intelligence/overview` | `analysis:read` | Exact SQL analytics for a window: coverage, topic trends, sentiment, resolution and complaint rates by group, weekly counts. See below |
| POST | `/v1/chat/threads` | `chat:use` (every role) | New chat thread (`201`) |
| GET | `/v1/chat/threads` | `chat:use` | The caller's own threads only |
| GET | `/v1/chat/threads/:id` | `chat:use` | A thread with its newest messages; `before` = `previousCursor` for older ones; `404` unless it is the caller's |
| POST | `/v1/chat/threads/:id/messages` | `chat:use` | Ask a question; rate-limited (default 20/min). See below |
| POST | `/v1/insights/generate` | `actions:propose` (admin, analyst) | Derives insights from the overview for a window; idempotent per insight |
| GET | `/v1/insights` | `analysis:read` | Insights, newest first |
| POST | `/v1/insights/:id/propose` | `actions:propose` | The planner proposes one allowlisted mock action; the validator checks it (`201`, `409` if one is already open) |
| GET | `/v1/actions` | `analysis:read` | Proposals, optional `status` filter |
| GET | `/v1/actions/:id` | `analysis:read` | Proposal with its insight, validation, execution and audit trail |
| POST | `/v1/actions/:id/approve` | `actions:approve` (admin, approver) | `pending_approval → approved`; repeating it returns `"replayed": true`; after the deadline the proposal expires (`409`) |
| POST | `/v1/actions/:id/reject` | `actions:approve` | Needs `{ "note" }` |
| POST | `/v1/actions/:id/cancel` | `actions:approve` | From `pending_approval`, `approved` or `failed` |
| POST | `/v1/actions/:id/retry` | `actions:approve` | From `failed` (at most 3 attempts in all) |
| POST | `/v1/feedback` | `analysis:read` | Feedback on an extraction field, topic assignment, insight or chat answer (`201`); one per user and target, updated in place |
| GET | `/v1/feedback/summary` | `analysis:read` | Feedback by output type and producing prompt/model version, with a 95% interval |
| GET | `/v1/feedback/export` | `analysis:admin` | Extraction-field feedback as JSON lines, for building an evaluation set |
| GET | `/v1/prompts` | `analysis:read` | Every prompt version with a SHA-256 of its text (no prompt text) |
| GET | `/v1/usage` | `analysis:admin` | Spending today and this month (UTC), money held for calls in flight, and the limits |
| POST | `/v1/usage/limits` | `analysis:admin` | `{ dailyCostUsd, monthlyCostUsd }`. Without limits no paid call is made |
| GET | `/v1/members` | `members:manage` (admin) | Members and open invitations |
| POST | `/v1/members/invitations` | `members:manage` | Returns a one-time token; no email is sent. Not in demo mode |
| POST | `/v1/members/:id/role`, `/v1/members/:id/remove` | `members:manage` | The last administrator cannot be removed or demoted |
| GET | `/v1/audit` | `audit:read` (admin) | Audit trail, newest first, keyset pages |
| GET, POST | `/v1/organization/retention` | `data:manage` (admin) | `{ days }`: 1-3650, or `null` to keep conversations |
| GET | `/v1/organization/export` | `data:manage` | Everything the organization stored, as streamed JSON lines |
| POST | `/v1/conversations/:id/delete` | `data:manage` | Deletes a conversation and everything taken from it: quotes, stored answers that used it, and feedback about it (`204`). An upload or recording received earlier cannot bring it back |
| POST | `/v1/organization/delete` | `data:manage` | `{ confirm: "<short name>" }` deletes the organization and all its data (`204`). Not in demo mode |
| GET | `/v1/ops/metrics` | `analysis:admin` | Measured LLM calls, tokens, cost and latency; task throughput and retries; queue depth; this process's request latency. `window` = `1h`, `24h` (default) or `7d` |

### Upload responses

- `201`: new batch (or a recovery of a failed one, see below). `200` with `"replayed": true`: same
  `Idempotency-Key` and the same file as a completed batch.
- The body is `{ batch, replayed, rejectionsPreview }`. `batch.status` is `completed`,
  `completed_with_errors` (some rows rejected) or `failed`. `batch.retryOf` is the id of the failed
  batch this one recovered, or `null`.
- Whole-file errors still create a `failed` batch. Its id is in `error.details.batchId`.
- Batch counters are written in the same transaction as each chunk of rows, so they always match
  what is stored, also for a failed or still-running batch.

### Idempotency-Key

The key is 8-128 characters of `[A-Za-z0-9._:-]`, scoped to the organization. What a request with a
key that was already used gets depends on that key's batch:

| The key's batch | Same file | Different file |
| --- | --- | --- |
| completed (with or without errors) | `200`, `replayed: true` | `409 idempotency_key_reused` |
| still running | waits up to `INGEST_IDEMPOTENCY_WAIT_MS` (default 5 s) for it, then as the other rows; if still running, `409 idempotency_request_in_progress` with `Retry-After` and `details.batchId` | same |
| failed because of the file (`unsupported_media_type`, `invalid_file`, `payload_too_large`) | the original error again (same status and code), `details: { batchId, replayed: true }` | `409 idempotency_key_reused` |
| failed for another reason (`ingestion_interrupted`, `authorization_revoked`, `internal_error`) | **recovery**: a new batch takes over the key (`retryOf` = the failed batch, which keeps the key in its audit record); rows the failed attempt committed count as duplicates; `201` | `409 idempotency_key_reused` |

"Same file" is the SHA-256 of the whole upload when the earlier batch read the whole file. For a
recovery, the earlier attempt may have stopped before receiving everything, so each batch records
how many bytes it had received and the SHA-256 of exactly those bytes (written with every committed
chunk). The retry must match **every byte the failed attempt received**; if that attempt had the
whole file, the retry must also end there. A shared prefix such as the first 64 KiB is not enough.
The comparison happens before the retry writes anything. If the failed attempt committed nothing,
only its first-64-KiB fingerprint (when recorded) is compared, since no rows of two files can mix.
Content the failed attempt never received cannot be compared; rows from it are deduplicated as usual
(`external_id_conflict` for changed rows). A key's batch never answers with success for a different
or failed file.

### Interrupted uploads and access changes

- A running batch holds a lease (`INGEST_LEASE_SECONDS`, default 30). If its process stops (crash,
  restart, lost database connection) the API fails it as `ingestion_interrupted` once the lease
  runs out, at startup and periodically. Its counters show exactly what was committed. Upload the
  same file with the same key to finish it.
- If the client disconnects mid-upload, the batch is failed as `ingestion_interrupted` right away.
- Access is re-checked in every write transaction. If the uploader's membership is removed, their
  role loses `ingestion:create`, or they sign out while the upload runs, writing stops at the next
  chunk boundary: `403 authorization_revoked` with `details: { batchId, partial: true }`. Rows
  committed before that stay and are counted; the rest of the file is not processed. An expired
  (not revoked) session does not stop an upload that started while it was valid.

### Analysis runs

Request body (unknown keys are rejected):

```json
{
  "scope": { "latest": 200 },
  "taxonomyVersionId": "optional: reuse a taxonomy and skip discovery",
  "options": { "sampleSize": 60, "maxTopics": 12, "criticRounds": 1, "seed": 1 },
  "budget": { "maxRequests": 1500, "maxTokens": 4000000 }
}
```

- `scope` is exactly one of `{ "batchId" }`, `{ "conversationIds": [...] }` (1-500) or `{ "latest": n }`
  (1-500). A batch with more than 500 conversations is refused. Unknown IDs and another tenant's IDs
  get the same `422` (it says how many were not found, never which).
- Ranges: `sampleSize` 5-200, `maxTopics` 2-20, `criticRounds` 0-3, `maxRequests` 1-5,000,
  `maxTokens` 1,000-5,000,000.
- The run records the provider and model the server is configured for. When that is not `mock`, the
  request must include `budget` explicitly (`422` otherwise). The API never calls the provider; workers
  do, and a worker configured for a different provider or model refuses the run's tasks
  (`provider_mismatch`).
- `Idempotency-Key` (8-128 of `[A-Za-z0-9._:-]`, per organization): the same key and body return the
  original run with `200` and `"replayed": true`; the same key with a different body is
  `409 idempotency_key_reused`.
- Response: `{ "run": AnalysisRunDetail, "replayed": boolean }`.

Run status: `queued → running → succeeded | failed | cancelled`. A run fails when any task failed
permanently or was dead-lettered, or some conversation has no extraction; extractions that were
stored are kept and the summary counts the failures. `usage.estimated` is `true` when a provider did
not report token counts (always for the mock).

Extraction fields (`intent`, `product`, `issue`, `sentiment`, `urgency`, `resolution`, `nextStep`) each
have `status` (`present`, `not_mentioned`, `explicitly_none`), `value`, `review` (`accepted`,
`needs_review`, `rejected`), `reasons` (codes), `critic` (`pass`/`fail`/`uncertain` with a reason code)
and `evidence`: `{ segmentId, segmentIndex, start, end, quote }` where
`segment.text.slice(start, end) === quote` (UTF-16 code units).

### Asynchronous uploads

`POST /v1/ingestion/jobs` takes the same multipart body as `/v1/ingestion/batches`. The file is
streamed to the upload storage (hashed and size-checked on the way, so memory stays flat) and recorded as a queued
job; the worker ingests it with the normal ingestion service and removes the file. Poll
`GET /v1/ingestion/jobs/:id` until `status` is `completed` or `failed`, then read the batch.

- Backpressure: at most 5 queued or running jobs per organization (`429 rate_limited`), counted
  under a per-organization lock.
- `Idempotency-Key`: the same key and file return the existing job (`200`, `"replayed": true`); the
  same key with a different file is `409`.
- The uploader's role is re-checked in every write transaction: if their access is removed before
  the worker runs, the job fails with `authorization_revoked` and nothing is written.
- File problems (`invalid_file`, too large, wrong type) fail at once; infrastructure errors are
  retried (3 attempts in all). While the storage itself cannot be reached the job waits, for up to an hour,
  with `storage_unavailable`; that does not use up its attempts. A worker that dies mid-job is detected by its stopped heartbeat and
  the job is queued again; the batch is idempotent on the job id, so it is never ingested twice.
- Before the first row is stored, the worker compares the file with its checksum. A damaged one is tried again and
  then fails with `upload_damaged`; one that is gone fails at once with `upload_missing`.
- Where the file waits is never returned. The API and worker must share the storage: a folder
  (`INGEST_STORAGE_DIR`, default the OS temp directory) or an S3 bucket (`STORAGE_DRIVER=s3`).

### Recordings

`POST /v1/audio/jobs` takes `multipart/form-data` with the text fields `startedAt` (ISO time with
offset, required), `product`, `region`, `team` and `externalId` (optional) **before** the field `file`.

- WAV (PCM) or MP3, up to `AUDIO_MAX_UPLOAD_BYTES` (50 MB). The first bytes decide the format: `415` for
  another one, or one that does not match the extension. The worker checks the whole file before it is
  transcribed or paid for; a damaged, empty, too short or too long recording ends as `failed` with the
  reason in `errorCode`. Damaged includes a header that contradicts itself or the file: a RIFF length that is
  not the file's, a byte rate that does not follow from the sample rate, and a WAV sample or MP3 frame
  that is cut off at the end.
- Up to 20,000 turns are stored. A larger answer of the transcription service, or one over 32 MB, is refused.
- The same recording again returns the existing job (`200`, `"duplicate": true`), so it is transcribed
  and paid for once, unless it failed or was cancelled. At most 5 jobs wait per organization (`429`).
- A worker transcribes it, masks personal data in the text, and stores an ordinary conversation whose
  segments also have times, confidence and an overlap mark. The unmasked transcript is never written
  to the database or the logs. The recording is deleted when the job ends.
- With `TRANSCRIPTION_PROVIDER=mock` (the default) the text is a fixed stand-in that does not come from
  the audio; the job says so in `provider`. The only real adapter speaks the OpenAI-compatible
  `/v1/audio/transcriptions` format, is opt-in, needs a price, and counts against the spending limits.
  It was tested against a fake server only. If the service returns no speaker labels, every segment's
  speaker is `unknown`.

### Intelligence overview

`GET /v1/intelligence/overview?from=…&to=…[&product=…][&region=…][&minSupport=10][&taxonomyVersionId=…]`

- `from`/`to` are ISO instants; `to` must be after `from`, at most 366 days apart. The previous window
  is the same length immediately before `from`.
- Every rate is `{ numerator, denominator, rate, low, high, sufficient }` (95% Wilson interval);
  `sufficient` is false below `minSupport`, and such groups are never compared, ranked or called a
  trend.
- Group comparisons are each group against all others together (Newcombe interval for the
  difference, pooled z-test), with warnings: `below_minimum_support`, `unequal_group_sizes`,
  `difference_not_significant`, `reverses_within_strata` (Simpson's paradox across the other
  dimension).
- `basis` says where a number comes from: `metadata` (upload data), `verified_extraction` (claims
  whose evidence the critic checked) or `all_extractions` (topic counts, verified or not).
- A topic trend is `rising` or `falling` only when the change is significant and both windows reach
  the minimum support; otherwise `stable` or `insufficient_data`.
- With several groups or topics on one page, p-values are corrected for the number of comparisons
  (Holm; for chat comparisons and rankings Bonferroni over all pairs), so "significant" holds for the page.
- Topic trends compare shares of analysed conversations, not volume: twice as many calls with the
  same mix is not a rising topic.
- Queries run in a read-only transaction with a statement timeout.

### Chat

`POST /v1/chat/threads/:id/messages` with `{ "question": "…" }` (1-1,000 characters).

The planner (model) may only choose from five read-only tools with strict, typed arguments:
`topic_overview`, `rate_by_group`, `compare_windows`, `find_evidence`, `search_transcripts`. Each runs
fixed, parameterised SQL scoped to the caller's organization in a read-only transaction with a
timeout and a result limit. No SQL written by a model is ever executed.

The composer (model) does not write the answer. It returns claims that point at results by id: a
fact, a comparison of two facts, a ranking, a trend, a quote, or a fixed limitation. The server checks
each claim and writes its sentence, so every number carries its metric, subject, period, numerator,
denominator and citation. Claims the results do not support are dropped; if none is left, the
server answers from the results itself (`fallback_used`) or says there is not enough evidence.
Questions about causes get the counts and a fixed sentence that they do not show a cause.

`statements` lists the sentences: `{ type, text, citation, facts, evidence }`. Each fact is
`{ id, metric, subject, window, numerator, denominator, value, low, high, sufficient }`. One question
is answered at a time per thread; another one meanwhile gets `409`.

Response: `{ "message": { id, role, content, status, statements, toolResults, citations, flags, createdAt },
"usage": { requests, inputTokens, outputTokens, estimated } }`. `status` is `answered`,
`insufficient_evidence` (the data does not reach the minimum support), `declined` (asks to change
data, contact anyone, reveal personal data, or is out of scope) or `failed`. At most four model
requests per question. Every model call is written to the call ledger (`llm_calls`, with no run).

### Actions

Allowlisted types only, all against mock systems: `support_ticket`, `internal_task`,
`sales_coaching`. Payloads are strict schemas (no free-form URLs, teams from a fixed list). The
validator refuses unknown types, invalid payloads, instruction-like text, anything that promises or
moves money, proposals resting only on quotes flagged as possible injection, and coaching topics that
do not match the insight. A refused proposal is stored as `rejected_by_validator` and can never be
approved.

`proposed → validated → pending_approval → approved → executing → executed`, with `rejected`,
`expired`, `cancelled` and `failed` (retry or cancel). Every transition is compare-and-set and writes
an append-only audit event in the same transaction. Approval writes one outbox event; the worker
executes at most once per proposal (unique execution row, unique mock ticket per proposal), so
repeated approvals and replayed queue messages create one ticket. Approvals expire after 72 hours;
the worker's reconciler expires overdue proposals.

### Feedback

`POST /v1/feedback`:

```json
{ "targetType": "extraction_field", "targetId": "<extraction id>", "field": "sentiment", "verdict": "incorrect", "correctedValue": "negative", "note": "optional" }
```

`targetType` is `extraction_field` (needs `field`), `topic_assignment`, `insight` or `chat_message`
(only the caller's own answers). `verdict` is `correct`, `incorrect`, `unsupported` or `helpful`;
`correctedValue` only with `incorrect`. The stored row records the prompt version, provider and model
that produced the target. Corrections and notes are redacted like transcript text. Nothing is
retrained or changed automatically.

### Search

`q` matches stored (masked) transcript text, case-insensitive. `%`, `_` and `\` are literal characters.

## Errors

Every error has the same shape:

```json
{ "error": { "code": "validation_failed", "message": "The request is invalid.", "requestId": "…", "details": {} } }
```

| Code | Status |
| --- | --- |
| `unauthenticated` | 401 |
| `not_found` | 404 |
| `forbidden`, `csrf_header_missing`, `authorization_revoked` | 403 |
| `conflict`, `idempotency_key_reused`, `idempotency_request_in_progress` | 409 |
| `payload_too_large` | 413 |
| `unsupported_media_type` | 415 |
| `validation_failed`, `invalid_file` | 422 |
| `rate_limited` | 429 |
| `internal_error` | 500 |
| `service_unavailable` (also when an upload cannot be stored), `ingestion_interrupted` | 503 |

Each response carries an `x-request-id` header. A caller-supplied `x-request-id` is echoed only
if it matches `[A-Za-z0-9._:-]{8,64}`.

## Input format

See [fixtures/README.md](../fixtures/README.md#input-schema).

### Row rejection codes

- `malformed_csv_row` (includes rows that are not valid UTF-8)
- `malformed_json`
- `duplicate_key`: a JSON object repeats a key (the row is never resolved by guessing which one)
- `line_too_long`
- `not_an_object`
- `missing_field`
- `invalid_field` (includes transcript timestamps that are not a valid time or go backwards)
- `invalid_external_id` (includes IDs that contain a card number, a formatted SSN or a formatted phone number; the ID is not echoed)
- `invalid_timestamp` (includes local times that do not exist or are ambiguous in the given zone, and offsets that contradict it)
- `ambiguous_transcript`
- `empty_transcript`
- `transcript_too_long`
- `too_many_segments`
- `duplicate_in_batch_conflict`
- `external_id_conflict`
- `conversation_deleted`: it was deleted after this upload was received (the ID is not repeated)
- `row_limit_exceeded`
