# Milestone 1 remediation

Date: 2026-12-21. Base: commit `6d215d5`. Scope: defects D1-D17 and policy decisions PD1-PD6 from
[milestone-1-edge-audit.md](milestone-1-edge-audit.md). No milestone 2 work. Nothing is committed
or pushed.

## Verification (commands actually run, 2026-12-21)

All from the repository root, Windows 11, Node 24.18.0, pnpm 10.34.10 (Corepack), PostgreSQL 17 in
Docker. Database tests use throwaway `cie_test_run_*` / `cie_test_e2e_*` databases; afterwards only
`cie` and `cie_test` remain.

| Command | Result |
| --- | --- |
| `corepack pnpm lint` | exit 0, no warnings |
| `corepack pnpm typecheck` | exit 0 (7 packages) |
| `corepack pnpm test` | exit 1: pnpm stops after ingestion, whose only failures are the 5 L1/L2 tests |
| `node scripts/run-with-env.mjs corepack pnpm -r --no-bail test` | exit 1: **253 tests, 248 passed, 5 failed** (all 5 are L1/L2). observability 10, contracts 12, ingestion 207/212, db 4, evals 7, web 4, api 4 |
| `corepack pnpm test:integration` | exit 1: **96 tests, 94 passed, 2 failed** (both L2, INT-11) |
| `corepack pnpm test:e2e` | exit 0: **9 passed** (Playwright 1.66.1, installed Edge, own API/web/throwaway DB) |
| `CIE_DB_RESTART_TEST=1 corepack pnpm test:load` | exit 0: **4 passed** (overlap load, cancel, throughput, real `docker restart` of PostgreSQL) |
| `corepack pnpm build` | exit 0: API bundle 107.88 KB (was 75.79); web JS 423.99 KB, 130.14 KB gzip (was 325.97 / 102.14); CSS 7.30 KB (unchanged) |
| `corepack pnpm audit:deps` | exit 1: the same 2 high advisories in Prisma CLI tooling as before; nothing new |

**The 182 original tests**, run on their own (the 16 test files that existed at `6d215d5`): unit
**125 passed** (api 4, web 4, contracts 12, db 4, evals 7, ingestion 90, observability 4) and
integration **57 passed**. Two assertion lines in them changed (items 1 and 6 below); nothing else in
the original test files or helpers changed.

New tests by file: `packages/ingestion/test/remediation.test.ts` 70, `packages/observability/test/safe-error.test.ts` 6,
`apps/api/test/integration/remediation.test.ts` 19, two new browser tests (WEB-03 recovery, WEB-05),
`apps/api/test/load/*` 4. Audit files: ingestion 9 + 43 (now 47 pass, 5 L1/L2 fail), integration 20
(18 pass, 2 L2 fail), browser 7 (all pass).


## What was fixed, by root cause

| ID | Root cause (file) | Fix | Regression tests |
| --- | --- | --- | --- |
| D4 | `apps/api/src/errors.ts` logged the raw error; Prisma messages embed the call's arguments | `toSafeErrorLog` (observability): type, allowlisted codes (Prisma code, SQLSTATE) and stack frames only. Prisma engine events reduced to plain one-line text (`db/client.ts`). Health check uses the same | `safe-error.test.ts` (6); `remediation.test.ts` D4: a trigger raises an error that quotes the row's external ID and transcript text; none of it reaches the log. The test fails on the original handler (checked with the old file restored) |
| D1 | `ingestion-service.ts` compared hashes only when the stored batch had one | New key rules (docs/API.md): bounded wait for a running batch then `409 idempotency_request_in_progress` + `Retry-After`; file errors replay the original error (`details.replayed`); interrupted/internal failures recover under the same key (new batch, `retry_of_batch_id`, old key kept in `superseded_idempotency_key`, compare-and-set takeover); different file → 409. Upload read once, fingerprinted (full SHA-256 and first 64 KiB) | INT-01, INT-02 ×2; remediation D1 ×3, D1/D2 ×4 (recovery, repeated retries forming a `retryOf` chain, concurrent recovery, different file) |
| D2 | No lease, no reconciliation; a client disconnect never ended the multipart stream | Heartbeat lease (`heartbeat_at`, database clock, every lease/3); reconciler at startup and every lease/2; fencing (`WHERE status = 'processing'` on every chunk); the route fails the batch when the client disconnects (also while waiting for the file part) | INT-04, INT-06, WEB-03a; remediation D2/D6 ×3 (live counters, reconciler only touches expired leases, fenced worker rolls back) |
| D6 | Failed batches overwrote counters with in-memory progress, or with zero | Counters are written in the same transaction as each chunk (and each rejection flush); failure transitions leave them untouched | INT-03 (database error), INT-04; remediation D2/D6 |
| PD2 | Access checked only at request start | Membership, `ingestion:create` permission and session revocation re-checked inside every write transaction → `403 authorization_revoked`, `details.partial` | INT-05; remediation PD2 ×2 (role downgrade, sign-out) |
| D7 | Rows inserted in file order, no retry | Rows sorted by `external_id` inside each chunk (consistent lock order); whole-transaction retry on `P2034`/`40P01`/`40001`, max 5 attempts, exponential backoff with jitter | INT-07; remediation D7 ×2 (deadlock injected twice, then always; `SQLSTATE 40P01` from a trigger); load test |
| D3 | `speakers.ts` used a plain object (`ALIASES[k]`, `k in ALIASES`); `splitLong` cut at a fixed UTF-16 index | `Map` lookup and strict role validation; cuts moved to grapheme boundaries (`Intl.Segmenter`) and out of masks | IEC-1/2/3, ING-01, INT-03; remediation D3 ×11, H2 ×8 |
| D5 | ASCII-only separator classes and `\d`; no line breaks | Matching on a length-preserving fold (all BMP decimal digits, full-width ASCII, Unicode dashes/minus/spaces); a number may wrap onto the next line within a turn. Stored text keeps its characters outside masks | IEC-6/7, ING-02 ×8, ING-04a; remediation D5 ×13 |
| D8 | Prisma `contains` does not escape LIKE metacharacters | `escapeLike` (`\`, `%`, `_`) | INT-09 ×4; remediation D8 |
| D9 | Responses cast without validation; no error boundary | Every response parsed with the contract's Zod schema (`invalid_response` ApiError on mismatch, including non-JSON 2xx); root `ErrorBoundary` | WEB-01 ×4 |
| D10 | `onDrop` had no busy check | One upload at a time (`start` and `onDrop` guard) | WEB-02 |
| D11 | Same cut as D3 | Cuts never land inside a mask span | IEC-4; remediation D11 |
| D12 | Hash used the speaker role only | Numbered speakers add their normalised label to the hash (other conversations hash as before) | ING-10 ×2, INT-12; remediation D12 ×2 |
| D13 | `[h:mm:ss]` fields not range-checked | Seconds and minutes 0-59 (minutes may exceed 59 in `[mm:ss]`), total ≤ 24 h; otherwise the row is rejected (`invalid_field`) | IEC-5, ING-03 ×3; remediation ×7 |
| D14 | Metadata masks not counted | Metadata redaction counts merged into the conversation and batch counts | ING-11 ×2, INT-10; remediation D14 ×2 |
| D15 | csv-parse decoded invalid bytes to U+FFFD | Streaming UTF-8 check marks invalid bytes (also across chunk boundaries); such rows are rejected (`malformed_csv_row`, "row is not valid UTF-8") | ING-07; remediation D15 ×3 |
| D16 | Duplicate-column check only for required columns | All known columns (`timezone`, `product`, `region`, `team`, `channel`, `segments` too) | ING-06 ×2; remediation D16 ×3 |
| D17 / PD3 | luxon shifted nonexistent times; offsets never compared with the zone | Nonexistent local time → rejected; ambiguous local time → offset required; numeric offset that the zone did not have at that instant → rejected. `Z` is accepted with a zone (RFC 3339: UTC instant, local offset unstated) | ING-08 ×3; remediation ×11 |
| PD1 | `JSON.parse` keeps the last of two equal keys | Duplicate-key scan after a successful parse → new rejection code `duplicate_key` (only known field names are echoed) | ING-06 ×2; remediation PD1 ×8 |
| PD4 | Backward times accepted | Rejected (`invalid_field`, names the field) | ING-09 ×2; remediation ×1 |
| PD5 | Placeholder-shaped input looked like a mask | Literal text kept; generated masks recorded as spans per segment (`transcript_segments.redactions`); the UI marks only spans | ING-12 (changed, see below); remediation D11/PD5 ×4, API PD5; WEB-05 |
| PD6 | — | Covered by D1 | as D1 |

Schema changes (two new migrations): `20261221000000_ingestion_recovery` (`heartbeat_at`, `head_sha256`,
`retry_of_batch_id` + composite tenant FK + unique, `superseded_idempotency_key`, index
`(status, heartbeat_at)`, two CHECKs) and `20261221000100_segment_redaction_spans`
(`transcript_segments.redactions` JSONB, nullable). Contract additions: error codes
`authorization_revoked` (403), `idempotency_request_in_progress` (409), `ingestion_interrupted` (503);
rejection code `duplicate_key`; `IngestionBatchDto.retryOf`; `SegmentDto.redactions`. Redaction
version `redact-v2`. New config: `INGEST_LEASE_SECONDS` (default 30), `INGEST_IDEMPOTENCY_WAIT_MS`
(default 5000).

## Test changes (existing tests)

No test was deleted or skipped. Five existing tests changed (items 1, 2, 3, 4 and 6; two of them are among the 182 originals). Item 5 did not change; it is a note about what it now covers.

1. `apps/api/test/integration/conversations-state.test.ts`, "fresh migration" (one of the 57 original
   integration tests). It lists the applied migrations exactly; the two new migrations were added
   to the list. Still an exact-equality check.
2. `apps/api/test/integration/audit-regressions.test.ts`, INT-06 (audit test). The spawned API process
   gets `INGEST_LEASE_SECONDS=2`, so a killed process's lease expires within the test's existing 2 s
   wait after restart (the default lease is 30 s). Setup only; assertions unchanged.
3. `packages/ingestion/test/audit-regressions.test.ts`, ING-12 (audit test). It asserted "placeholder
   tokens in the text = mask count", which is the *escape literals* option of PD5. PD5 was decided as
   *preserve literal text, distinguish real masks by metadata*, which makes that equality false by
   design. It now asserts the decided behaviour: the literal text is kept and the recorded spans and
   counts show zero generated masks.
4. `apps/web/e2e/audit-races.spec.ts`, WEB-03b (audit test). Its trigger for a server error was the D3
   emoji bug, which no longer fails a batch. A database fault (trigger in the e2e throwaway database)
   is injected instead. Assertions unchanged.
5. INT-03 "a failed chunk does not write transcript text into the error log" (audit test) is
   unchanged, but after the D3 fix its upload no longer fails, so it now passes without exercising the
   error path. The D4 fault-injection test in `remediation.test.ts` covers that path.

6. `apps/api/test/integration/conversations-state.test.ts`, "conversation detail" (one of the 57
   original integration tests). It asserted `versions.redaction === 'redact-v1'`. D5 changed the
   masking rules, so `REDACTION_VERSION` is now `redact-v2` (keeping v1 would mislabel what rules
   masked the data); the expected value was updated, still a literal.
Earlier in the audit phase (before remediation) the browser tests' WEB-01 checks were made soft so
that the page error is always printed; that change is in the audit commit range too.

## Investigations

- **H1 (cancelled request hangs). Confirmed, then fixed.** Before the fix, after a client aborted
  mid-upload the batch was still `processing` after 60 s and the request handler never finished.
  After: the batch is `failed` (`ingestion_interrupted`) 277 ms after the abort. (The test's "handler
  finished" probe looks for the completion log line, which Fastify does not write for a request whose
  client is gone, so that probe reads `false` before and after; the batch transition itself happens
  inside the handler.)
- **H2 (grapheme boundaries). Confirmed as a risk, now covered.** The old cut could split any
  multi-unit character. Tests place seven cluster types (surrogate pair, ZWJ family, flag, skin tone,
  combining marks, Hangul jamo, keycap) across the 1500-unit cut at every offset; every cut is a
  grapheme boundary. A single cluster longer than twice the limit falls back to a code-point boundary.
- **H3 (deadlock frequency). Measured.** 10 rounds × 4 concurrent uploads of the same 400 rows in
  different orders: before, 27 of 40 uploads failed with 500 (108 deadlock mentions in the log);
  after, 40 of 40 returned 201, 0 deadlocks, 0 retries needed (sorted inserts remove the cycle; the
  retry path is exercised by injected `40P01` errors instead).

## Performance impact (measured)

The machine's database speed varied a lot during the day (the same original code took 5.97 s for a
10,000-row upload in the morning baseline and 7.7-10.0 s in the afternoon), so only same-time
comparisons are used:

- **Interleaved end-to-end (10,000 rows, 4.2 MB, median of 3 uploads per run):** original 8,553 and
  7,680 ms; fixed 10,109 and 10,565 ms (before the ASCII fast path below). Four concurrent 2,500-row
  uploads: original 3,564 / 3,405 ms, fixed 4,074 / 3,874 ms.
- **CPU vs database, warm runs, same process:** original total 5.58-5.89 s (database 5.25-5.54 s, CPU
  0.33-0.35 s); fixed 6.28-6.79 s (database 5.81-6.23 s, CPU 0.47-0.55 s). One further fixed-code run
  took 15.2 s with CPU time also tripled (1.77 s), i.e. the whole machine slowed down; it is not used.
- **Where it goes:** database about +0.5-0.7 s per 10,000 rows (the counter write in every chunk
  transaction, needed for D6, and the segment mask spans for PD5); CPU about +0.15-0.25 s (Unicode
  folding, the duplicate-key scan, span tracking). The chunk sinks alone, old vs new on identical
  input, were within noise of each other.
- **CPU after an ASCII fast path** (skip folding for pure-ASCII text): in-memory pipeline for 10,000
  rows 636 ms (original 511, before the fast path 759); `redactText` 94 ms (original 89).
- **Final sweep run:** 10,000-row median 7,501 ms (1,333 rows/s); 4 × 2,500 concurrent 3,537 ms;
  overlapping-upload load 6.4 s for 40 uploads (was 28.0 s with 27 failures).
- **Bundles:** API +32 KB; web +98 KB raw / +28 KB gzip (Zod schemas for response validation, D9).

Net: roughly 10-20 % slower per large upload in exchange for durable counters, fencing and exact mask
spans; overlapping uploads are faster in practice because none fail and retry.


## Review fixes (2026-12-22): CI, L1, L2, recovery identity, browser tests in CI

**CI failure.** Commit `5ffc375` failed both GitHub Actions runs: `pull_request` (PR #1,
`m1-remediation`, run 50959128744) and `push` (`main`, run 50959367644). `gh run view --log-failed`
and a search of the full logs for every error and warning show one cause only: `pnpm test` failed on
the 5 L1/L2 tests in `packages/ingestion/test/audit-regressions.test.ts`, with the same assertion
messages as on Windows. Install (`--frozen-lockfile`), lint and typecheck passed on Ubuntu;
integration, build and audit were skipped by the failing step, so they had never run on Ubuntu.
Nothing was Ubuntu-specific, lockfile-related or caused by the Postgres service, environment
variables or timing. The fix is in the implementation; no test was skipped, marked or relaxed.

| Item | Change | Verified by |
| --- | --- | --- |
| L1 | `cross-turn.ts`: after per-turn redaction, digit runs are joined along each speaker's own turns and along adjacent turns of any speakers; if they form a Luhn-valid card (13-19 digits), a 3-2-4 SSN or a 3-3-4 phone number, every piece is masked in its own turn with its own span. Speakers, offsets and spans are preserved | ING-04b; `remediation.test.ts` (ingestion): 7 masked cases (same speaker, four turns, customer + agent, phone, SSN, full-width), 4 untouched cases, offsets; API test: stored speakers, spans and offsets, card not reassemblable |
| L2 | `record.ts` `externalIdLooksSensitive`: a card number (Luhn + network prefix), formatted SSN or formatted US phone number in `external_id` → `invalid_external_id`, raised before the ID is recorded | ING-05 ×4, INT-11 ×2; 16 ID cases (8 refused, 8 accepted); API test: the 4 IDs are absent from upload responses, rejections and batch APIs, the conversation list, a dump of every table, and the logs (JSONL and CSV); opaque IDs, including bare numeric ones, still deduplicate |
| Recovery identity | New migration `20261222000000_received_fingerprint`: `received_bytes` and `received_sha256` (bytes received when the counters were committed, and their SHA-256), written in every chunk transaction. A retry of a failed batch must match every received byte (and end there if the whole file was received), checked before anything is written | 3 new integration tests: files sharing the first 64 KiB (and more) but differing later → 409, original still recovers; a longer file that starts with a fully received original → 409; one changed character past 64 KiB inside the received bytes of an upload aborted mid-transfer → 409. All 3 **fail on the previous head-only logic** (checked by running them against the committed service file) and pass now |
| Browser tests in CI | `playwright.config.ts`: `CIE_E2E_BROWSER` = `msedge` (default, local), `chrome`, or `chromium` (Playwright's own build). CI installs Chromium with `--with-deps` and runs `pnpm test:e2e` with `CIE_E2E_BROWSER=chromium`; traces are kept as an artifact on failure. The Docker restart test stays opt-in (`CIE_DB_RESTART_TEST=1`) because it restarts a local container | Locally: Edge 9/9, Chrome 9/9; an invalid value fails with a clear error. The Chromium-on-Ubuntu path is **not verified yet**: it runs only on GitHub Actions |

Test changes in this round (existing tests): the "fresh migration" list in
`conversations-state.test.ts` gained `20261222000000_received_fingerprint` (still exact). One of my
own uncommitted L1 tests had asserted that a card split between a customer and an agent is left
alone; that case is now masked by design, so the test expects masking and the "left alone" case uses
non-identifier digits.

### Results (commands actually run, 2026-12-22, Windows 11)

| Command | Result |
| --- | --- |
| `corepack pnpm install --frozen-lockfile --offline` | exit 0 |
| `corepack pnpm lint` / `typecheck` / `build` | exit 0 (API bundle 113.46 KB; web JS unchanged, 423.99 KB / 130.14 KB gzip) |
| `corepack pnpm test` | exit 0: **281 passed** (observability 10, contracts 12, ingestion 240, db 4, evals 7, web 4, api 4) |
| `corepack pnpm test:integration` | exit 0: **102 passed** (5 files, 56.8 s) |
| `corepack pnpm test:e2e` (Edge) | exit 0: **9 passed** |
| `CIE_E2E_BROWSER=chrome corepack pnpm test:e2e` | exit 0: **9 passed** |
| `CIE_DB_RESTART_TEST=1 corepack pnpm test:load` | exit 0: **4 passed**. Overlap: 40/40 uploads 201, 0 deadlocks. Cancel: batch failed 276 ms after the abort. Throughput: 10,000 rows median 8,097 ms (1,235 rows/s), 4 × 2,500 concurrent 3,063 ms. Restart: 503 during the outage, interrupted batch failed with 250 committed and counted, same-key retry 201, 600 rows once |
| `corepack pnpm audit:deps` | exit 1: the same 2 Prisma CLI advisories (report-only in CI) |

The original 182 tests are part of these runs and all pass.

## Remaining limitations

- Cross-turn masking (L1) does not join a piece that is followed by words in its turn, or a number
  broken by words inside one turn.
- A phone number used as a bare numeric `external_id` (`4155550134`) is still accepted; only
  formatted phone numbers and SSNs, and card numbers, are refused.
- A recovery cannot compare bytes the failed attempt never received, and it buffers up to the
  received length (at most the upload limit) in memory before writing.
- The bundled-Chromium browser run is configured for GitHub Actions but has not run there yet.
- An interrupted batch is failed only after its lease (default 30 s); a retry inside that window gets
  `409 idempotency_request_in_progress`.
- An expired session does not stop an upload that started while it was valid (only revocation does).
- Unicode folding covers BMP digits and common punctuation; astral digits and look-alike letters are
  not folded.
- Segments stored before this change have `redactions = NULL`; the UI marks their placeholders by
  pattern and says so in the tooltip.
- The 2 high `pnpm audit` advisories in Prisma CLI tooling remain (Prisma 7 upgrade).
