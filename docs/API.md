# API (milestone 1)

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
| GET | `/v1/conversations/:id` | `conversation:read` | Segments with offsets, hash, versions |

### Upload responses

- `201`: new batch. `200` with `"replayed": true`: same `Idempotency-Key` and the same file.
- The body is `{ batch, replayed, rejectionsPreview }`. `batch.status` is `completed`,
  `completed_with_errors` (some rows rejected) or `failed`.
- Whole-file errors still create a `failed` batch. Its id is in `error.details.batchId`.

## Errors

Every error has the same shape:

```json
{ "error": { "code": "validation_failed", "message": "The request is invalid.", "requestId": "…", "details": {} } }
```

| Code | Status |
| --- | --- |
| `unauthenticated` | 401 |
| `forbidden`, `csrf_header_missing` | 403 |
| `not_found` | 404 |
| `conflict`, `idempotency_key_reused` | 409 |
| `payload_too_large` | 413 |
| `unsupported_media_type` | 415 |
| `validation_failed`, `invalid_file` | 422 |
| `rate_limited` | 429 |
| `internal_error` | 500 |
| `service_unavailable` | 503 |

Each response carries an `x-request-id` header. A caller-supplied `x-request-id` is echoed only
if it matches `[A-Za-z0-9._:-]{8,64}`.

## Input format

See [fixtures/README.md](../fixtures/README.md#input-schema).

### Row rejection codes

- `malformed_csv_row`
- `malformed_json`
- `line_too_long`
- `not_an_object`
- `missing_field`
- `invalid_field`
- `invalid_external_id`
- `invalid_timestamp`
- `ambiguous_transcript`
- `empty_transcript`
- `transcript_too_long`
- `too_many_segments`
- `duplicate_in_batch_conflict`
- `external_id_conflict`
- `row_limit_exceeded`
