# API (milestones 1 and 2)

Base URL in development: `http://127.0.0.1:4010`. The web app reaches it through the Vite proxy on
`http://localhost:5190`.

## Authentication

- `POST /v1/auth/demo-login` with `{ "email": "analyst@harborview.example" }` sets an `httpOnly`,
  `SameSite=Strict` cookie named `cie_session`. API clients may add `"issueBearerToken": true` to
  get the token in the body and send it as `Authorization: Bearer <token>`. The web app never requests this.
- Demo login exists only when `DEMO_LOGIN_ENABLED=true`. The API refuses to start with it enabled
  when `NODE_ENV=production`.
- Cookie-authenticated `POST` requests must send `X-CIE-Client: web` (CSRF check). Bearer requests do not.
- The server stores only a SHA-256 hash of each token. The role is re-read from the membership on every request.

## Endpoints

| Method | Path | Permission | Notes |
| --- | --- | --- | --- |
| GET | `/health/live` | none | Process is up |
| GET | `/health/ready` | none | Database reachable (`503` otherwise) |
| GET | `/v1/auth/demo-users` | none | Demo mode only |
| POST | `/v1/auth/demo-login` | none | Rate-limited (default 20/min per IP) |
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
  "budget": { "maxRequests": 1500, "maxTokens": 2000000 }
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
| `service_unavailable`, `ingestion_interrupted` | 503 |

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
- `row_limit_exceeded`
