# Security notes and threat model

This is a portfolio project running on synthetic data. The controls below are real and tested, but the
system has not been externally reviewed. Do not load real customer data into it.

What is protected: conversation text and recordings, tenant separation, accounts and sessions, money
spent on models, and the audit trail. Who is assumed hostile: anyone on the internet, members of one
organization towards another, members beyond their role, the text inside transcripts and recordings,
and the output of a model. Who is trusted: the operator of the servers and database.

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
| Brute force or abuse | Per-IP rate limits (global, upload, login, runs, chat), shared by all API processes through Redis. `X-Forwarded-For` counts only from a configured number of trusted proxies. Failed passwords also lock the account for a growing time (from the fifth, up to 15 minutes), counted in the database | `accounts.test.ts` (two API processes share one allowance; a forged header changes nothing) |
| Stolen or guessed passwords | scrypt (N=2^15, r=8, p=3, a 16-byte salt), at least 12 characters, not the email address; at most a few hashes at once, so sign-ins cannot exhaust memory; one answer and similar work for unknown, locked and wrong; no default account; invitations are single-use, stored hashed and expire after 7 days | `accounts.test.ts` |
| Long-lived sessions | Absolute and idle expiry; a password change ends other sessions; removing a member ends theirs at the next request; expired rows are deleted by the worker | `accounts.test.ts` |
| Script injection in the web app | React escapes all text; no HTML from data is rendered. The production web server sends `default-src 'none'; script-src 'self'` with no inline allowance, plus HSTS, `nosniff`, frame denial and `no-referrer` | `scripts/smoke-prod.mjs` checks the real responses |
| Spending beyond what was agreed | Three independent stops for a paid call: a price must be configured, an administrator must have set daily and monthly limits, and the run has its own budget. Each call holds its worst case in the database before it is sent, with the limits in the `WHERE` clause, and is settled once; one that died is charged at its worst case, corrected if it reports later. The reservation counts the whole request, output schema included. A server error without usage is charged in full, because the model may have run (N408). A missing limit, an unknown limit name, or a price that multiplies to infinity is refused. Routes are fixed configuration: nothing falls back to another model | `spending.test.ts` (50 concurrent calls against a limit), `m-cases.test.ts`, `n-cases.test.ts` (N405-N408), `release-cases.test.ts` (P411) |
| Hostile recordings | Size limit while streaming; container and frame headers are parsed by code in this repository without native decoders; duration, channels and sample rate limited; the declared extension must match the content; a header that contradicts itself or the file, bytes outside the RIFF chunk, and audio cut off mid-sample or mid-frame are refused before anything is sent on; random file names in a private folder; the recording is deleted after use | `packages/transcription/test`, `background-jobs.test.ts` |
| Personal data in recordings | The transcript is masked in the worker's memory before anything is stored. The same recording is processed once per organization | `audio-jobs.test.ts` searches every table and log line |
| Data kept too long | Retention per organization; deletion of a conversation, or of the organization, removes extractions, quotes, evidence, chat answers that quoted it, references in topics, and corrections and notes about any of these. The audit trail records that it happened, without content | `accounts.test.ts`, `release-cases.test.ts` (P404) |
| A deletion that races with work in progress | A deletion locks the conversation before it looks for copies; every writer of a quote or reference (answers, insights, extractions, topics, feedback) locks it in the transaction that writes. One of them sees the other. Deleting an organization locks its row first | `release-cases.test.ts` (P401-P403, P406), with the bad order forced |
| Deleted data coming back | A deletion leaves a marker: a hash of the external id, for 30 days. Retried recordings and resumed uploads received before the deletion leave that conversation out, and a recording is not paid for again | `release-cases.test.ts` (P408) |
| One organization reaching another's upload | The owner is part of the storage key and is checked against the job before anything is read or removed; a key that leaves its folder is refused. In the AWS configuration the API cannot read uploads at all | `packages/storage/test/store.test.ts`, `object-storage.test.ts` |
| An upload changed or damaged in storage | Its SHA-256 is saved with the job and compared over the whole file before the first row is stored or a transcription is paid for | `object-storage.test.ts` |
| Raw uploads left behind by a crash | Files are removed after the commit. A worker with its own folder or bucket also removes, every 15 s, uploads older than an hour that no waiting or running job refers to | `release-cases.test.ts` (P407), `smoke-prod.mjs --faults` |
| Unbounded answers of outside services | Model answers are read up to 4 MB and transcriptions up to 32 MB and 20,000 turns; then the connection is closed | `n-cases.test.ts` (P413) |
| A compromised service container | No shell or package manager, read-only file system, no capabilities, uid without privileges; the database role cannot change the schema; database and queue have no route to the internet | `scripts/smoke-prod.mjs --faults` |
| Demo login left on in production | Config refuses `DEMO_LOGIN_ENABLED=true` with `NODE_ENV=production`, and the default is off | `config.test.ts` |
| Prompt injection in transcripts | The model gets no tools and causes no effects: it returns one JSON object, which code validates before storing anything. Transcript text goes only into an escaped data block marked untrusted. Every claim needs an exact quote from its own conversation; claims supported only by instruction-like text are held for review; the critic can only return codes | `packages/agents/test/security.test.ts`, agents and property tests, the eval fault suite, worker integration tests |
| A model leaks or invents personal data | Model-written free text is redacted with the ingestion rules, links are replaced, quotes come from already-masked text | `security.test.ts`, eval metric `plantedPiiLeaks` (0), worker test greps stored output and logs |
| Cross-tenant reads by the analysis worker | Tasks load conversations only with their own `organization_id`; evidence must cite the conversation's own segments; all new tables use composite tenant keys | worker test "tampered task", agent validator tests |
| Runaway or unauthorised model spend | Mock is the default and needs no credentials. A real provider is used only when explicitly configured, never as a fallback. Runs on a real provider must state a budget; every request holds its worst case against the run budget atomically, across workers | provider, budget and worker budget tests |
| Provider credentials in logs or errors | Provider errors carry fixed messages and HTTP status only; response bodies and headers are never copied. Config errors name variables, not values. Call logs store metadata only | provider tests (fake server returns the key in its body), config tests |
| Duplicate or replayed queue messages | Compare-and-set claims, lease fencing on every commit, `UNIQUE (run_id, conversation_id)` | worker tests: duplicate delivery, 10 concurrent claims, lease takeover |
| Model-written SQL or unbounded data access from chat | The chat model chooses among five read-only tools with strict Zod arguments; tools run fixed parameterised SQL in a `READ ONLY` transaction with a statement timeout and row limits, always filtered by the caller's organization. No SQL text from a model or a user is executed; SQL in a question is only search text | `apps/api/test/integration/chat.test.ts`, `packages/agents/test/chat.test.ts` |
| Fabricated or misattributed statements in chat | The model never writes a sentence. It names facts, trends and quotes by id; code writes each sentence with its subject, period, counts and citation, and decides direction and significance. A finished answer is checked again line by line against the complete set of sentences the results support, so a right number about the wrong product is refused. The percentage and interval of every fact are recomputed from its two counts, and a ranking says how many groups it compared | `m-cases.test.ts` (M301-M310), `n-cases.test.ts` (N409, P412), 48 unsupported statements in `claims-v1.jsonl` |
| Chat threads read by other users | Threads are filtered by organization and owner; another user or tenant gets 404 | chat integration tests |
| Actions triggered by transcript text | Only allowlisted mock action types with strict payloads; a deterministic validator refuses instruction-like text, money (refunds, credits, discounts, payments), seven or more words in a row from a customer's quote, invalid payloads and proposals resting only on suspected-injection quotes; execution requires an approval by a user with `actions:approve`; the API never executes | `packages/agents/test/actions.test.ts`, `apps/worker/test/integration/actions.test.ts`, `apps/api/test/integration/actions.test.ts` |
| Duplicate or stale execution | Compare-and-set transitions; one outbox event per approval; unique execution and mock-ticket rows per proposal; approval deadline (72 h) checked at approval and swept by the reconciler | concurrent approvals (8 at once → 1 ticket), replayed queue messages, expiry tests |
| Audit trail tampering | `audit_events` rejects UPDATE and DELETE with triggers; every transition writes its event in the same transaction, with actor type (user, agent, system) | worker test "append-only in the database" |
| Role escalation on actions | `actions:propose` (admin, analyst) and `actions:approve` (admin, approver) are separate; analysts cannot approve their own proposals | API role tests |
| Feedback used to plant data | Feedback targets must belong to the caller's organization (chat answers: the caller's own); corrections and notes are redacted; one row per user and target | API feedback tests |
| Asynchronous uploads | Stored with `0600` permissions under a random name in a `0700` directory; path never returned; files removed when the job ends; at most 5 pending jobs per organization; the uploader's role is re-checked in every write transaction; a missing file fails one job instead of crashing the worker | `apps/api/test/integration/ingestion-jobs.test.ts`, `apps/worker/test/integration/ingestion-jobs.test.ts` |
| A second model as a way round a limit | A fallback runs only after outages, never after a refusal, a bad answer or a spending limit; it is held, priced and recorded like any call | `packages/providers/test/models.test.ts` |
| Metrics leaking content | Service metrics are fixed names and numbers; a name that could carry data is refused | `emf.test.ts`, `operations.test.ts` |
| Trace data leaking content | Spans carry route templates, statuses, ids, counts and error kinds only | test asserts no transcript text, bearer token or query string in exported span attributes |
| Unpriced model with a cost limit | A run or call with `maxCostUsd` and no configured price is refused (fail closed); an invalid `LLM_PRICES` stops startup | provider budget tests, `analysis.test.ts` |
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

- **Dependency audit** (2026-12-22). `pnpm audit --prod` finds nothing. The two high advisories of earlier reports,
  `effect` (GHSA-7589-6fvf-x4pw) and `deepmerge-ts` (GHSA-ggr8-5vv4-36mx), came in through the Prisma command-line
  tool, which pins old versions; `pnpm-workspace.yaml` now overrides exactly those two. Prisma 6 does not
  officially support the newer major version of `deepmerge-ts`; generating, migrating and all tests work with it.
  `pnpm audit` including development tools finds 3 that stay: two moderate ones in `minimatch` (Stryker,
  mutation testing) and a low one in `esbuild`'s development server, which this project does not start. Earlier
  reports looked at production dependencies only and missed two **critical** ones in `tinypool`, part of
  the test runner. They need an attacker inside the test process; Vitest 4 does not use that package.
- **Rate limits without Redis.** If Redis is unreachable, the API keeps serving and does not limit
  until it returns. Account locking still works, because it is in the database.
- **No MFA, SSO or password reset by email.** An administrator removes and invites someone again who
  lost their password. There is no check against lists of leaked passwords.
- **Uploads are not scanned for malware.** They are parsed as text or audio and never executed.
- **Storage for uploads must belong to one database** (a folder, or an S3 bucket or prefix): the workers remove files there
  that their own database does not know.
- **What deletion cannot find.** A question a person typed about a customer, the title of a chat, a decision note on
  an action, or a model's paraphrase in a proposal is not linked to the conversation. Counts in insights stay, as
  they name nobody, and so do the random ids of deleted conversations in run records and the audit trail. Deleting a conversation does not stop anyone from uploading it again on purpose.
- **Files wait unencrypted by the application** until a worker has read them (`0600` in a `0700` folder). Use an encrypted
  volume, or S3, which encrypts them (`S3_KMS_KEY_ID` for a key of your own). The same holds for the database.
- **Injected text is recognised by patterns, and new wordings pass.** On the final set none of 5 was flagged. Nothing wrong was
  accepted from them, but the mock cannot be talked into anything; how a real model behaves is not measured.
- **The AWS configuration has not been reviewed by a second person** and never applied. What was checked, and the accepted
  findings of the scanner with their reasons, is in [AWS.md](AWS.md) and in the code.
- **A model chooses which facts to show.** It cannot state anything false about them, but it could
  leave a relevant one out. The sources list shows everything the tools returned.
- **Significance is not importance,** and correlation is not cause. The app says the second; people
  have to judge the first.
- **Backups outlive deletion.** A deleted conversation stays in older backups until they are deleted, and
  restoring one brings it back; [DEPLOYMENT.md](DEPLOYMENT.md#backup-and-restore) says how to repeat the deletions.
- **Container images** contain operating-system findings without a fix; see
  [DEPLOYMENT.md](DEPLOYMENT.md#image-vulnerabilities).
- **The transcription adapter** sends recordings to whichever service is configured, before masking:
  masking needs the text. Do not enable it without an agreement that covers this.
- **Approval is a single person.** There is no second approver or separation between the person who
  approves and an admin who could also approve.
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
Neither protects anything real. `docker-compose.prod.yml` has no default secrets and does not start
without them.
