# Security notes (milestones 1 and 2)

This is a portfolio project running on synthetic data. The controls below are real and tested, but the
system has not been externally reviewed. Do not load real customer data into it.

## Threat model and controls

| Threat | Control | Verified by |
| --- | --- | --- |
| Tenant A reads tenant B's data | `organization_id` is a required argument of every query. Foreign IDs return 404. Composite foreign keys block cross-tenant rows in the database | `tenancy-auth.test.ts` (API and direct DB insert attempts) |
| Over-privileged role | Permission map in `contracts/auth.ts`. The role is re-read from the membership on every request | viewer upload → 403; membership removal → 401 |
| Stolen session token from the DB | Only the SHA-256 hash is stored; tokens are 256-bit random | test checks the cookie does not contain the stored hash |
| CSRF | `SameSite=Strict` cookie, plus `X-CIE-Client: web` required on cookie-authenticated mutations. CORS allowlist | cookie POST without header → 403 |
| PII persisted or logged | Redaction runs before storage, on a Unicode-folded view of the text (full-width and other decimal digits, Unicode dashes and spaces). Logs carry route patterns, not URLs. The pino scrubber masks PII in every string. Credentials are censored by path | integration test greps DB, API responses and captured logs for every planted value; `remediation.test.ts` (D5) |
| Transcript data or identifiers in error logs | Unexpected errors are logged as type, allowlisted codes (Prisma code, SQLSTATE) and stack frames only, never the message: ORM and driver messages quote statement arguments and failing rows. Prisma engine events are reduced to plain one-line text | fault-injection test whose database error quotes the row (`remediation.test.ts`, D4); `safe-error.test.ts` |
| Upload continues after access is removed | Membership, role and session are re-checked inside every write transaction; writing stops at the next chunk with `403 authorization_revoked` | `remediation.test.ts` (PD2) |
| Idempotency key used to get a false success | A key's batch only replays success for a completed batch with the same file hash; failed batches replay their error or are recovered; different files get 409 | `remediation.test.ts`, `audit-regressions.test.ts` (D1) |
| Oversized or hostile files | Content-Length precheck. Streaming byte meter. Line, row, segment and transcript limits. Binary/audio detection. Rows that fail validation are rejected one by one | ingestion unit and integration tests |
| Rejections echoing data | Rejection messages describe the rule, never the value | test asserts the bad value is absent |
| Prototype pollution through CSV headers | csv-parse ≥ 7.0.2. Headers named `__proto__`, `constructor` and `prototype` are renamed to ignored columns | `pipeline.test.ts` |
| Inherited object properties as speaker roles | Speaker labels are looked up in a `Map` and the role is validated against the four allowed values before storage | `independent-edge-cases.test.ts`, `remediation.test.ts` (D3) |
| Ambiguous input resolved silently | Duplicate JSON keys, duplicate CSV columns, invalid UTF-8, out-of-range or backward transcript times, nonexistent or ambiguous local times and contradictory offsets are rejected, not guessed | `remediation.test.ts` (D13-D17, PD1, PD3, PD4) |
| Brute force or abuse | Per-IP rate limits: global, upload and login, all configurable | 429 test |
| Demo login left on in production | Config refuses `DEMO_LOGIN_ENABLED=true` with `NODE_ENV=production`, and the default is off | `config.test.ts` |
| Prompt injection in transcripts | The model gets no tools and causes no effects: it returns one JSON object, which code validates before storing anything. Transcript text goes only into an escaped data block marked untrusted. Every claim needs an exact quote from its own conversation; claims supported only by instruction-like text are held for review; the critic can only return codes | `packages/agents/test/security.test.ts`, agents and property tests, the eval fault suite, worker integration tests |
| A model leaks or invents personal data | Model-written free text is redacted with the ingestion rules, links are replaced, quotes come from already-masked text | `security.test.ts`, eval metric `plantedPiiLeaks` (0), worker test greps stored output and logs |
| Cross-tenant reads by the analysis worker | Tasks load conversations only with their own `organization_id`; evidence must cite the conversation's own segments; all new tables use composite tenant keys | worker test "tampered task", agent validator tests |
| Runaway or unauthorised model spend | Mock is the default and needs no credentials. A real provider is used only when explicitly configured, never as a fallback. Runs on a real provider must state a budget; every request holds its worst case against the run budget atomically, across workers | provider, budget and worker budget tests |
| Provider credentials in logs or errors | Provider errors carry fixed messages and HTTP status only; response bodies and headers are never copied. Config errors name variables, not values. Call logs store metadata only | provider tests (fake server returns the key in its body), config tests |
| Duplicate or replayed queue messages | Compare-and-set claims, lease fencing on every commit, `UNIQUE (run_id, conversation_id)` | worker tests: duplicate delivery, 10 concurrent claims, lease takeover |
| Secrets in repo | `.env` is git-ignored. `.env.example` holds only local placeholders. No API keys are required anywhere | manual review |

## What the redactor does not catch

Masking is pattern-based (`packages/ingestion/src/redact.ts`), so it is not complete. Known gaps:

- **Names and street addresses.** It has no named-entity recognition. "My name is Jordan Lee" is stored as written.
- **Non-US formats.** Phone numbers, national IDs and postcodes outside common US shapes may pass.
- **Unicode coverage.** Matching folds BMP decimal digits (full-width, Arabic-Indic, Devanagari and
  the rest), full-width ASCII, Unicode dashes and minus signs, and Unicode spaces. Digits outside the
  BMP (for example mathematical bold digits) and look-alike letters (Cyrillic "о" for "o" in an
  email) are not folded.
- **Unusual spoken identifiers**, such as letters mixed with digit words ("A as in apple, seven, two…"),
  or spelled-out emails ("pat at example dot com"). Caught: a number wrapped onto the next line within
  one turn, and a card, SSN or phone number split across turns, either along one speaker's turns or
  across adjacent turns of different speakers (the joined digits must form a Luhn-valid card, a 3-2-4
  SSN or a 3-3-4 phone number, so ordinary numbers that meet at a turn boundary are left alone). Not
  caught: a piece that is followed by words in its turn ("4111 1111 is the start"), or a number
  broken by words inside one turn ("4111 1111 um 1111 1111").
- **Literal placeholders.** Text such as "[SSN]" typed by a customer is kept as written. It is not
  counted and not marked in the UI; only masks with a recorded span are (`transcript_segments.redactions`).
  Segments ingested before spans were recorded have `redactions = NULL` and are marked by pattern.
- **Short numbers.** Account and date-of-birth rules need a nearby label. Bare numbers under 9 digits are kept.
- **Over-masking.** Long order or ticket numbers may be masked as `[NUMBER]`. The log scrubber also
  masks IP-like strings in log lines, including the server's own bind address.
- **`external_id` is not masked, so PII-shaped IDs are refused.** It is the deduplication key and must
  be an opaque identifier from the source system. A row whose ID contains a payment card number
  (Luhn-valid, card network prefix), a formatted SSN (`123-45-6789`) or a formatted US phone number
  (`415-555-0134`) is rejected (`invalid_external_id`) and the ID is not echoed. Bare numeric IDs are
  allowed, so a phone number written as `4155550134` would still be stored as is.
- **Unknown speaker labels are dropped.** They might be names. Recognised roles and `Speaker N`
  labels are kept.

## AI-specific limits

- **Injection detection is a heuristic.** Encoded or paraphrased instructions are not flagged
  (tested and documented). Safety does not rest on detection: nothing a model returns can trigger an
  action, and every accepted claim needs exact evidence and a critic pass.
- **The critic is a model too.** With a real provider it can be wrong in either direction. Its
  output is limited to verdict and reason codes, so it cannot relay instructions to the generator.
- **Mock results are not model quality.** The mock's rules were written against the synthetic
  generator; its evaluation scores show the pipeline works, not that any model would.
- **OpenAI and Bedrock adapters are untested against the live services.** They are tested against a
  local fake server and a fake SDK client. No paid request was made in this project.

## Known gaps

- **Dependency audit.** `pnpm audit --prod` reports 2 high advisories, `effect` (GHSA-7589-6fvf-x4pw)
  and `deepmerge-ts` (GHSA-ggr8-5vv4-36mx). Both come in only through the Prisma 6 CLI's config loader
  (`prisma › @prisma/config`). That is developer tooling that reads local config. Uploads and HTTP
  requests never reach it. The fix is the Prisma 7 major upgrade, planned for a later milestone.
- **Rate limits.** They are kept in process memory, so they are per instance. `trustProxy` is off: behind
  a reverse proxy, all clients would share one bucket until a trusted-proxy setting is configured.
- **Demo authentication only.** There is no password, SSO or MFA. Real authentication is out of scope
  for the portfolio milestones.
- **Expired sessions are not cleaned up.** Expired and revoked rows stay in the table until housekeeping arrives.
- **No CSP for the web app.** Helmet's CSP covers API responses only. The Vite dev server sends no CSP,
  so a production web host would need one.
- **Large uploads block their request.** Ingestion runs inside the HTTP request. A 25 MB upload holds
  that request until processing ends. Moving it to the worker is still to do.
- **Recovery identity is limited to what was received.** A retry of an interrupted upload must match
  every byte the failed attempt received (and its end, if it had the whole file). Bytes the failed
  attempt never received cannot be compared; differences there are caught row by row
  (`external_id_conflict`). The retry buffers up to the received length (at most the upload limit)
  in memory before it writes.
- **Lease timing.** An interrupted batch is failed only after its lease runs out (default 30 s),
  so a retry inside that window gets `409 idempotency_request_in_progress`.

## Local credentials

The Postgres password in `.env.example` and `docker-compose.yml` (`cie_local_dev_only`) is a
placeholder for a container that listens on `127.0.0.1` only. CI uses its own throwaway placeholder.
Neither protects anything real.
