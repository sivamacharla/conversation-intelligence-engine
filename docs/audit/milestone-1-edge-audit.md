# Milestone 1 adversarial audit

> **Status 2026-12-21:** D1-D17 and PD1-PD6 were remediated; see
> [milestone-1-remediation.md](milestone-1-remediation.md). This report is kept as the record of what
> was found against `6d215d5`.

Date: 2026-12-20. Target: commit `6d215d5` ("Milestone 1: ingestion foundation"). Scope: ingestion,
API and web client of milestone 1. **No production code was changed**: `git diff` of every `src/`
and `prisma/` directory is empty. The web bundle hash (`index-uR0tSKLQ.js`) and the API bundle
size (75.79 KB) are identical before and after. Nothing was fixed.

The requested script `cie-milestone1-edge-audit.mjs` was not found. I searched the user profile
six levels deep, the repository, the temp folders and `Downloads\conversation-intelligence-engine-main.zip`.
The nine "independent" tests were rebuilt from the written description in
`packages/ingestion/test/independent-edge-cases.test.ts`. They give the same split the earlier
independent run reported: 7 fail, 2 pass.

## Classes used below

- **Confirmed defect**: reproduced by a test against real code (and real PostgreSQL / a real browser
  where stated). The result contradicts the documented or obviously intended behaviour.
- **Documented limitation**: the failing behaviour is already listed in `docs/SECURITY.md`. The test
  stays red until the limitation is removed or the test is retired.
- **Policy decision**: more than one behaviour is reasonable. The test asserts the stricter option,
  and you choose.
- **Unverified hypothesis**: suspected but not proven by a test.

## Commands and results

All commands ran from the repository root on Windows 11 with Node 24.18.0, pnpm 10.34.10 (Corepack)
and PostgreSQL 17 in Docker. Database tests use a fresh `cie_test_run_<hex>` database per run, and
browser tests use `cie_test_e2e_<hex>`. Each is created from the committed migrations and dropped
afterwards. After the runs, only `cie` and `cie_test` exist.

| Command | Before (6d215d5) | After (with new tests) |
| --- | --- | --- |
| `corepack pnpm lint` | exit 0 | exit 0 |
| `corepack pnpm typecheck` | exit 0 | exit 0 |
| `corepack pnpm test` | exit 0: 125 passed | exit 1 (pnpm stops after the first failing package) |
| `node scripts/run-with-env.mjs corepack pnpm -r --no-bail test` | — | exit 1: **177 tests, 136 passed, 41 failed** |
| `corepack pnpm test:integration` | exit 0: 57 passed | exit 1: **77 tests, 58 passed, 19 failed** |
| `corepack pnpm test:e2e` (new) | — | exit 1: **7 tests, 0 passed, 7 failed** (Edge, headless) |
| `corepack pnpm build` | exit 0 | exit 0 |
| `npx vitest run test/independent-edge-cases.test.ts` (in `packages/ingestion`) | — | **7 failed, 2 passed** |

Per package (no-bail run): observability 4/4, contracts 12/12, db 4/4, evals 7/7, web 4/4,
api 4/4, ingestion 101 passed and 41 failed of 142. Every one of the 125 existing unit tests and 57
existing integration tests still passes. All failures are in the new files:

| New file | Tests | Pass | Fail |
| --- | --- | --- | --- |
| `packages/ingestion/test/independent-edge-cases.test.ts` | 9 | 2 | 7 |
| `packages/ingestion/test/audit-regressions.test.ts` | 43 | 9 | 34 |
| `apps/api/test/integration/audit-regressions.test.ts` | 20 | 1 | 19 |
| `apps/web/e2e/audit-races.spec.ts` | 7 | 0 | 7 |
| **Total** | **79** | **12** | **67** |

The overlapping-upload deadlock (INT-07) is timing-dependent. It reproduced in all three integration
runs today.

## Prioritized defects

### High

**D1. Idempotency replay skips the file check when the stored batch has no hash.**

- **Root cause:** `packages/db/src/ingestion-service.ts`, `replay()`, compares hashes only
  `if (existing.fileSha256 && …)`. `fileSha256` is written only when a batch completes, so batches
  that are still `processing` or have `failed` match any file.
- **Cases:** INT-01, INT-02 ×2, INT-06 (retry), WEB-03 ×2.
- **Observed:**
  - Two different files sent at once with one key return `[200, 201]`, not `[201, 409]`. The losing
    file is discarded, and its client is told it was a successful replay.
  - After a `415` failure, any file under that key returns `200` with the failed batch.
  - In the UI, **Retry upload** shows that replay as a finished upload with a "Replayed" badge.

**D2. Interrupted ingestion is never resolved.**

- **Root cause:** `ingestion-service.ts` has no lease, heartbeat or startup recovery. In
  `apps/api/src/routes/ingestion.ts`, a client disconnect does not reach the `failed` transition
  within 10 s.
- **Cases:** INT-04, INT-06, WEB-03.
- **Observed:**
  - When a client aborts after the first 250-row chunk commits, the batch is still `processing` 10 s
    later.
  - After `SIGKILL` and a restart, the batch stays `processing`, and a same-key retry returns
    `200 processing`.
  - In the UI, Cancel then Retry shows a "Processing" batch with the "Replayed" badge as the result.

**D3. One benign row fails the whole upload with HTTP 500.** Earlier chunks stay committed.

- **(a) Emoji at the split point.** Cases IEC-3, INT-03 (emoji), WEB-03 (retry after 500).
  - Root cause: `packages/ingestion/src/segment.ts`, `splitLong()`, cuts at UTF-16 unit 1500, which
    splits a surrogate pair into `d83d` and `de00`.
  - Observed: Prisma's engine rejects the query (`unexpected end of hex escape`), so the batch fails.
- **(b) `constructor` / `__proto__` speakers.** Cases IEC-1, IEC-2, ING-01 ×2, INT-03 (`constructor`).
  - Root cause: `packages/ingestion/src/speakers.ts` looks labels up on a plain object (`ALIASES[k]`,
    `k in ALIASES`), so these two labels return `Object` and `Object.prototype`.
  - Observed: a `segments[]` speaker of `constructor` raises `PrismaClientValidationError`, and the
    batch fails. A transcript line `Constructor:` starts a new turn.
  - Only labels that are already lower-case prototype keys are affected, because labels are
    lower-cased first. `toString` and `hasOwnProperty` pass.

**D4. Transcript text is written to the error log when a chunk fails.**

- **Cases:** INT-03 (log leak).
- **Root cause:** `apps/api/src/errors.ts` logs `{ err: error }` for 500s, and a Prisma validation
  message embeds the whole `createMany` argument list.
- **Observed:** the error log contained the test phrase "zebra quartz lantern" and "Hello there".
  The text is post-redaction, but it is still transcript content. This contradicts
  `docs/STATUS.md` line 54 ("...and so is transcript text").

**D5. The redactor misses common Unicode forms of US identifiers.** This is not covered by the
documented limitations, which list non-US formats and splits across turns.

- **Cases:** IEC-6, IEC-7, ING-02 ×8, ING-04 (line break).
- **Root cause:** `packages/ingestion/src/redact.ts` uses ASCII separator classes (`[ .-]`, `[ -]`),
  ASCII `\d` and no NFKC folding, and does not allow a newline inside a number.
- **Observed:** these were all stored unmasked:
  - phone numbers with U+2010, U+2011 or U+2013 dashes or no-break spaces
  - full-width digits
  - an SSN with en dashes
  - a card number with no-break spaces
  - `415-555⏎0134` inside one turn

### Medium

**D6. Batch counters read 0 after a partial commit.**

- **Cases:** INT-03 (database failure), INT-04.
- **Root cause:** in `ingestion-service.ts`, the `catch` block copies progress only from
  `IngestionFileError`.
- **Observed:** 250 conversations were committed and are listed under a batch that reports
  `accepted=0`. This happened for a database error (injected with a trigger in the throwaway
  database), a validation error and a client abort.

**D7. Overlapping uploads deadlock.**

- **Cases:** INT-07.
- **Root cause:** `packages/db/src/ingestion-sink.ts` inserts rows in file order, with no sort and
  no retry on `40P01`.
- **Observed:** two concurrent uploads of the same 250 rows, one in reverse order, made one request
  return 500. Postgres logged `deadlock detected`.

**D8. Search treats `%` and `_` as wildcards.**

- **Cases:** INT-09 ×4.
- **Root cause:** `packages/db/src/queries.ts:98`. Prisma `contains` does not escape LIKE
  metacharacters.
- **Observed:** `q=%%` and `q=__` match every conversation. `q=0%` matches any text with a "0", and
  `q=E_N` matches "THE NEW".

**D9. A malformed 2xx response blanks the whole web app.**

- **Cases:** WEB-01 ×4.
- **Root cause:** `apps/web/src/api.ts` casts response JSON without validation, and `uploadFile()`
  turns an unparsable body into `null`. The app has no React error boundary.
- **Observed:** uncaught errors such as `Cannot destructure property 'batch' of 'result' as it is null`,
  `reading 'status'`, `reading 'startedAt'` and `reading 'name'` unmount the app to an empty page.

**D10. A second file can be dropped while an upload runs.**

- **Cases:** WEB-02.
- **Root cause:** `apps/web/src/pages/Ingest.tsx`, `onDrop`, has no busy check, so `handleRef` is
  overwritten.
- **Observed:** two POSTs. Cancel would abort only the newer upload.

**D11. Redaction placeholders split across segments.**

- **Cases:** IEC-4.
- **Root cause:** the same hard cut as D3a, in `segment.ts`.
- **Observed:** `…aa[NUM` and `BER]…`. Evidence offsets and UI highlighting break.

**D12. Swapping numbered speakers is treated as a duplicate.**

- **Cases:** ING-10 ×2, INT-12.
- **Root cause:** in `packages/ingestion/src/record.ts`, the content hash uses only the speaker
  *role* (`unknown`), not the `speaker N` label.
- **Observed:** a re-upload with "Speaker 1" and "Speaker 2" swapped counts as `duplicates: 1`. The
  stored labels keep the first version.

### Low

**D13. Transcript timestamps are not range-checked.**

- **Cases:** IEC-5, ING-03 ×3.
- **Root cause:** in `packages/ingestion/src/transcript.ts`, the `LINE` regex and `toMs()` accept any
  two-digit fields. The `segments[]` path does enforce 0 to 24 h.
- **Observed:** `[99:99:99]` becomes 362,439,000 ms. `[12:75]`, `[00:00:60]` and `[25:00:00]` are
  also accepted.

**D14. Masks in metadata are not counted.**

- **Cases:** ING-11 ×2, INT-10.
- **Root cause:** `readMetadata()` in `record.ts` discards the redaction counts.
- **Observed:** `product: "Callback [PHONE]"` is stored, but the batch shows `redactions: {}`.

**D15. Invalid UTF-8 in a CSV is stored silently.**

- **Cases:** ING-07.
- **Root cause:** `packages/ingestion/src/parse-csv.ts` decodes without `fatal`. JSONL rejects the
  same bytes in `lines.ts`.
- **Observed:** `caf\xFF\xFE` is stored as `caf��`.

**D16. A CSV can map two columns to the same optional field.**

- **Cases:** ING-06 ×2 (CSV).
- **Root cause:** `normalizeHeader()` in `parse-csv.ts` checks duplicates only for required columns.
- **Observed:** with `product,Product` the last column wins, and with `timezone,tz` the zone is set
  to `America/Chicago`.

**D17. Nonexistent local times and contradictory offsets are accepted.**

- **Cases:** ING-08 (gap, mismatch).
- **Root cause:** `packages/ingestion/src/timestamps.ts` lets luxon adjust silently, and the offset
  is never compared with the zone.
- **Observed:**
  - `2026-03-08T02:30` in America/Chicago (inside the spring-forward gap) is stored as `08:30Z`
    (03:30 CDT).
  - `+05:30` with America/Chicago is stored with zone `America/Chicago`.

## Documented limitations (tests red by design)

- **L1. A card number split across speaker turns is stored whole.** Case ING-04 (turns). Listed in
  `docs/SECURITY.md` lines 29–30.
- **L2. `external_id` is not masked.** A card, SSN or phone-shaped ID is stored and listed verbatim,
  and is echoed by the rejections API. Cases ING-05 ×4 and INT-11 ×2. Listed in `docs/SECURITY.md`
  line 34.

## Policy decisions for you

- **PD1. Duplicate JSON keys.** Today the last key wins: `"transcript":"first"`, then
  `"transcript":"second"`, stores `second`, and a repeated `external_id` is handled the same way.
  Cases ING-06 ×2 (JSON). Choose: reject the row, or accept and document.
- **PD2. Role revocation during an upload.** Today access is checked once, at the start of the
  request. After the membership was deleted mid-stream, the upload returned 201 and stored all 520
  rows. Case INT-05. Choose: re-check per chunk, or keep request-scoped authorization (a common
  choice) and document it.
- **PD3. Ambiguous local times.** `2026-11-01T01:30` in America/Chicago (inside the fall-back
  overlap) resolves to `07:30Z`, the later instant (CST). Case ING-08 (overlap). Choose: reject,
  require an offset, or pick one instant and record that choice.
- **PD4. Timestamps that go backwards** (inline or `segments[]`) are accepted. Cases ING-09 ×2.
  Choose: reject, or accept and flag.
- **PD5. Placeholder-shaped text in the source.** A customer typing "[SSN]" produces text that looks
  exactly like a real mask: 2 tokens, 0 counted. Case ING-12. Choose: escape it, or count and flag it.
- **PD6. A key whose batch failed.** Once D1 is fixed, decide what a later upload under that key gets:
  409, or a fresh attempt. The tests assert only "not 2xx".

## Unverified hypotheses

- **H1.** An aborted upload's request handler may hang indefinitely and hold memory. Observed only up
  to 10 s; not measured longer.
- **H2.** Segment cuts can split grapheme clusters (ZWJ emoji, combining marks) even when the
  surrogate pairs stay intact. Not tested.
- **H3.** How often D7 happens under real traffic is unknown. It reproduced locally in 3 of 3 runs.

## Cases that passed (no defect found)

- IEC-8: JSONL detection.
- IEC-9: ordinary emojis are preserved.
- ING-01 ×7: `toString`, `hasOwnProperty`, `valueOf`, `isPrototypeOf`, `propertyIsEnumerable` and
  `__defineGetter__` labels, plus a `segments[]` speaker of `toString`.
- ING-06: CSV headers match regardless of case and spacing.
- ING-08 (control): an offset that matches its zone.
- INT-08: keyset pagination over 25 identical `started_at` values (no skips, no repeats).

## Case reference

Each row gives the source, reproduction input, expected result, actual result, class and
severity. "→ Dn" points to the root cause above.

### Independent edge cases (`packages/ingestion/test/independent-edge-cases.test.ts`)

| ID | Source | Input | Expected | Actual | Class |
| --- | --- | --- | --- | --- | --- |
| IEC-1 | speakers.ts | `normalizeSpeaker('constructor')`, `('__proto__')` | `{unknown, null}` | role = `Object` function, label `constructor` | Defect, High → D3b |
| IEC-2 | speakers.ts, transcript.ts | `Agent: …\nConstructor: was the word…` | 1 turn | 2 turns | Defect, Low → D3b |
| IEC-3 | segment.ts | `Customer: ` + 1499×`a` + 😀 | well-formed segments | lone `d83d` / `de00` | Defect, High → D3a |
| IEC-4 | segment.ts | 1496×`a` + `123456789012` | `[NUMBER]` intact | `[NUM` / `BER]` | Defect, Medium → D11 |
| IEC-5 | transcript.ts | `[99:99:99] Agent: Hello` | startMs null | 362,439,000 | Defect, Low → D13 |
| IEC-6 | redact.ts | `415‑555‑0134` (U+2011) | `[PHONE]` | unmasked | Defect, High → D5 |
| IEC-7 | redact.ts | `４１５ ５５５ ０１３４` | `[PHONE]` | unmasked | Defect, High → D5 |
| IEC-8 | detect.ts | ordinary JSONL head | `jsonl` | `jsonl` | Pass |
| IEC-9 | segment.ts | `Thanks 😀👍🏽 …` | preserved | preserved | Pass |

### Ingestion regressions (`packages/ingestion/test/audit-regressions.test.ts`)

| ID | Source | Input | Expected | Actual | Class |
| --- | --- | --- | --- | --- | --- |
| ING-01 | speakers.ts, record.ts | `segments[{speaker:'constructor'|'__proto__'}]` | valid role | `Object` / `Object.prototype` | Defect, High → D3b (2 fail; 7 other labels pass) |
| ING-02 | redact.ts | U+2010, U+2013, NBSP, `(415)‑…`, SSN with en dash, card with NBSP, full-width card and SSN | masked | all 8 unmasked | Defect, High → D5 |
| ING-03 | transcript.ts | `[12:75]`, `[00:00:60]`, `[25:00:00]` | startMs null | 795,000 / 60,000 / 90,000,000 | Defect, Low → D13 |
| ING-04a | redact.ts | `415-555⏎0134` within one turn | masked | unmasked | Defect, High → D5 |
| ING-04b | redact.ts | card split over two customer turns | not stored whole | stored whole | Documented limitation L1 |
| ING-05 | record.ts | external_id `4111111111111111`, `123-45-6789`, `415-555-0134`; rejected row echo | not verbatim | verbatim (4 fail) | Documented limitation L2 |
| ING-06 JSON | parse-jsonl.ts | repeated `transcript` / `external_id` key | rejected | last wins, accepted | Policy PD1 |
| ING-06 CSV | parse-csv.ts | `product,Product`; `timezone,tz` | file rejected | last column wins | Defect, Low → D16 |
| ING-06 case | parse-csv.ts | `EXTERNAL-ID , Started At,  Product ` | mapped | mapped | Pass |
| ING-07 | parse-csv.ts | bytes `FF FE` in a CSV field | row rejected | stored as `��` | Defect, Low → D15 |
| ING-08 gap | timestamps.ts | `2026-03-08T02:30` America/Chicago | rejected | `08:30Z` | Defect, Low → D17 |
| ING-08 overlap | timestamps.ts | `2026-11-01T01:30` America/Chicago | rejected | `07:30Z` | Policy PD3 |
| ING-08 mismatch | timestamps.ts | `…09:00+05:30` with America/Chicago | rejected | accepted, zone Chicago | Defect, Low → D17 |
| ING-08 control | timestamps.ts | `…09:00-06:00` with America/Chicago | `15:00Z` | `15:00Z` | Pass |
| ING-09 | transcript.ts, record.ts | `[05:00]` then `[01:00]`; start_ms 300,000 then 60,000 | rejected | accepted | Policy PD4 |
| ING-10 | record.ts | Speaker 1 and 2 swapped | hashes differ; conflict | same hash; duplicate | Defect, Medium → D12 |
| ING-11 | record.ts | `product: "Callback 415-555-0134"` | PHONE 1 | undefined | Defect, Low → D14 |
| ING-12 | redact.ts | `the form says [SSN] and [CARD]` | tokens = counts | 2 tokens, 0 counted | Policy PD5 |

### API + PostgreSQL (`apps/api/test/integration/audit-regressions.test.ts`)

| ID | Source | Input | Expected | Actual | Class |
| --- | --- | --- | --- | --- | --- |
| INT-01 | ingestion-service.ts | 2 different 300-row files, same key, concurrent | `[201, 409]` | `[200, 201]` | Defect, High → D1 |
| INT-02a | ingestion-service.ts | binary file (415) then a valid file, same key | not 2xx | 200 replay of the failed batch | Defect, High → D1 |
| INT-02b | ingestion-service.ts | the same binary file twice, same key | 415 again | 200 | Defect, High → D1 |
| INT-03 db | ingestion-service.ts | 300 rows; trigger raises on row 280 | accepted = committed (250) | 0 vs 250 | Defect, Medium → D6 |
| INT-03 ctor | speakers.ts, ingestion-sink.ts | 300 rows; row 280 speaker `constructor` | 201, 300 accepted | 500; 250 committed | Defect, High → D3b |
| INT-03 log | errors.ts | as above, with a marker phrase in row 279 | phrase not in logs | phrase in error log | Defect, High → D4 |
| INT-03 emoji | segment.ts | 1499×`a` + 😀 | 201, emoji stored | 500, nothing stored | Defect, High → D3a |
| INT-04 | routes/ingestion.ts, ingestion-service.ts | socket destroyed after chunk 1 | `failed` in ≤10 s; counters match | `processing` after 10 s; accepted 0 vs 250 | Defect, High → D2, D6 |
| INT-05 | auth.ts, routes/ingestion.ts | membership deleted mid-stream | 403; 250 stored | 201; 520 stored | Policy PD2 |
| INT-06 | ingestion-service.ts, server.ts | `SIGKILL` mid-upload, restart, same-key retry | not `processing`; retry not handed the dead batch | `processing`; `200 processing` | Defect, High → D1, D2 |
| INT-07 | ingestion-sink.ts | same 250 rows, ascending and descending, concurrent ×3 | both 201 | one 500, deadlock | Defect, Medium → D7 |
| INT-08 | queries.ts | 25 rows with one `started_at`, page size 7 | 25 unique | 25 unique | Pass |
| INT-09 | queries.ts | `q=0%`, `E_N`, `%%`, `__` | literal matches | wildcard matches | Defect, Medium → D8 |
| INT-10 | record.ts, dto.ts | product `Callback 415-555-0134` | `redactions.PHONE` = 1 | undefined | Defect, Low → D14 |
| INT-11 | record.ts, routes | card-shaped id in rejections; SSN-shaped id in list | absent | present | Documented limitation L2 |
| INT-12 | record.ts | Speaker 1 and 2 swapped re-upload | `{dup 0, rejected 1}` | `{dup 1, rejected 0}` | Defect, Medium → D12 |

### Browser (`apps/web/e2e/audit-races.spec.ts`, Playwright 1.66.1, Edge)

| ID | Source | Input | Expected | Actual | Class |
| --- | --- | --- | --- | --- | --- |
| WEB-01 ×4 | api.ts, Ingest.tsx, Conversations.tsx, session.tsx | 200 + HTML upload body; 200 `{"status":"ok"}`; list 200 `{}`; `/v1/me` 200 `{}` | error state, app stays up | uncaught TypeError, blank page | Defect, Medium → D9 |
| WEB-02 | Ingest.tsx | drop a second file while the first POST is held | 1 POST | 2 POSTs | Defect, Medium → D10 |
| WEB-03a | Ingest.tsx, ingestion-service.ts | upload throttled to 16 KB/s, Cancel after chunk 1, Retry | batch not `processing`; no replayed stuck batch | `processing`; result "Processing" + "Replayed" | Defect, High → D1, D2 |
| WEB-03b | Ingest.tsx, segment.ts | emoji-boundary row (500), then Retry | still an error | 200 replay, shown as done | Defect, High → D1, D3a |

## Test infrastructure added (no production code)

- Four new test files (listed above).
- `apps/web/playwright.config.ts` and `apps/web/e2e/global-setup.ts`. The setup creates a throwaway
  database, runs `migrate deploy`, seeds the demo tenants, and starts the API on 4390 and Vite on
  5390. Teardown stops both and drops only `<base>_e2e_<8 hex>`.
- `apps/web/e2e/stack.ts` (port constants).
- Dev dependencies `@playwright/test` 1.66.1 and `@cie/db` (workspace) in `apps/web`. No browser was
  downloaded: the tests use the installed Edge (`CIE_E2E_CHANNEL=chrome` selects Chrome).
- Scripts `test:e2e` in the root and web `package.json`. `apps/web/tsconfig.json` now includes `e2e`
  and `playwright.config.ts`, so they are type-checked and linted.
- CI is unchanged. The e2e suite is not in `.github/workflows/ci.yml`.
