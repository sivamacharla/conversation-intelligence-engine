# Status

Last updated: 2026-12-21. Milestone 1 (foundation) is implemented, audited and remediated; the
remediation is local and not yet committed. Milestones 2–4 have not started. Everything below was run
on a Windows 11 machine with Node 24.18.0, pnpm 10.34.10 (through Corepack), Docker 29.10.1 and
PostgreSQL 17 (`pgvector/pgvector:0.8.1-pg17`). Commit `6d215d5` was pushed on 2026-12-20 and its CI
run passed on GitHub (125 unit + 57 integration tests).

## Milestone 1 remediation (2026-12-21)

An adversarial audit ([docs/audit/milestone-1-edge-audit.md](audit/milestone-1-edge-audit.md)) found
17 defects (D1-D17) and 6 policy questions. All were fixed or decided; details, test changes and
measurements are in [docs/audit/milestone-1-remediation.md](audit/milestone-1-remediation.md).
Commit `5ffc375` failed CI on the 5 L1/L2 tests; L1, L2 and an exact recovery-identity check were
fixed afterwards (2026-12-22, not yet committed).

| Command | Result (2026-12-21) |
| --- | --- |
| `pnpm lint` / `pnpm typecheck` / `pnpm build` | exit 0 |
| `pnpm test` | 281 passed (2026-12-22, after the L1/L2 and review fixes; before them 248 of 253 with the 5 L1/L2 tests red) |
| `pnpm test:integration` | 102 passed (before: 94 of 96, the 2 L2 tests red) |
| `pnpm test:e2e` | 9 passed in Edge and 9 in Chrome locally; CI is set up to use Playwright's Chromium (not run there yet) |
| `CIE_DB_RESTART_TEST=1 pnpm test:load` | 4 passed (overlap load, cancel, throughput, real PostgreSQL restart) |
| `pnpm audit:deps` | exit 1: the same 2 Prisma CLI advisories |
| The 182 original tests on their own | 125 + 57 passed |

To run the new code against an existing local database, apply the two new migrations first with
`pnpm db:migrate` (`prisma migrate deploy`; additive columns only).

The sections below are the 2026-12-20 record for commit `6d215d5`.

## Finished (milestone 1)

| Area | State |
| --- | --- |
| Workspace | pnpm monorepo, TypeScript strict, ESLint (type-checked), pinned versions, lockfile |
| Contracts | Zod DTOs, error codes, permissions, batch/run/task state machines |
| Ingestion | CSV + JSONL streaming parsers, format sniffing (binary/audio refused), validation, UTC timestamps, speaker normalisation, segmentation with offsets, redaction, content hashing, in-batch dedupe, row/size limits |
| Database | Prisma schema, 2 SQL migrations, composite tenant FKs, CHECK constraints, CAS transitions, idempotent seed |
| API | Fastify: demo sessions (cookie + bearer), CSRF header, roles, tenant scoping, ingestion and conversation endpoints, uniform errors, request IDs, rate limits, CORS, helmet, privacy-safe request logs |
| Web | Demo sign-in, upload with progress/cancel/retry (idempotent), batch list and detail with rejections, conversation explorer (filters, facets, search, keyset paging), conversation detail with provenance and highlighted masks |
| Synthetic data | Seeded generator (100/1,000/10,000 rows) with labels and manifest; `smoke-100` committed and checked byte for byte |
| CI | `.github/workflows/ci.yml`. Ran on GitHub for `6d215d5` and passed |

## Verification (commands actually run, 2026-12-20)

| Command | Result |
| --- | --- |
| `pnpm lint` | exit 0, no warnings |
| `pnpm typecheck` | exit 0 (7 packages + root scripts) |
| `pnpm test` | exit 0: **125 tests passed**. contracts 12, observability 4, ingestion 90, db 4, evals 7, api 4, web 4 |
| `pnpm test:integration` | exit 0: **57 tests passed** in 3 files against PostgreSQL 17 (~11 s) |
| `pnpm build` | exit 0: API bundle 75.6 KB; web JS 326 KB (102 KB gzip), CSS 7.3 KB |
| `pnpm audit:deps` | exit 1: 2 high advisories in Prisma CLI tooling (see [SECURITY.md](SECURITY.md#known-gaps)). The csv-parse advisory was fixed by upgrading to 7.0.3 |
| `pnpm db:migrate` / `pnpm db:seed:demo` | migrations applied. Demo batch: 100 rows → 95 accepted, 1 duplicate, 4 rejected, 983 segments (matches the manifest) |
| `node apps/api/dist/server.js` + `GET /health/ready` | `{"status":"ready","checks":{"database":"ok"}}` |

### What the integration tests cover

- **Upload to persist to list.** The `smoke-100` fixture produces exactly the manifest counts, and
  every rejection lands on the labelled row and code.
- **Duplicates.**
  - The CSV rendering of the same data is all duplicates, which shows content hashes match across formats.
  - Re-uploading adds no conversations.
  - Three concurrent uploads of the same 300-row file store 300 conversations total.
- **Idempotency.** Same key replays (200). Same key with a different file returns 409. Two concurrent
  same-key uploads create one batch.
- **Malformed input.**
  - Mixed bad rows are isolated: 2 accepted, 6 rejected with exact codes, and no value is echoed.
  - Binary, audio, unsupported extension, empty file, JSON array, and missing CSV columns all give a
    `failed` batch with 415/422.
  - Non-multipart request, wrong field name, and no file are refused.
  - CSV quoting and an unclosed quote are handled.
- **Limits.** Oversize upload returns 413 and a failed batch. A declared Content-Length over the limit
  returns 413 before any batch is created. The row limit keeps the first N rows and reports one
  `row_limit_exceeded` rejection. The upload rate limit returns 429.
- **PII.** None of the planted values appear in any stored table, in API detail responses, or in
  captured logs. The session token is absent from logs, and so is transcript text.
- **Auth.**
  - 401 on every protected route.
  - Malformed, revoked and expired tokens are refused.
  - Removing the membership revokes access at once.
  - Non-demo users can't use demo login, and demo login can be disabled.
  - The cookie is HttpOnly and SameSite=Strict, and the CSRF header is enforced.
  - The viewer role is read-only.
- **Tenancy.**
  - The other tenant gets 404 or an empty result on batch, rejections, conversation, list,
    batch-filtered list, facets and search.
  - The same `external_id` is allowed in both tenants.
  - The database refuses cross-tenant child rows (segment, agent run).
- **State machines.**
  - A finished batch can't move.
  - With eight concurrent writers, exactly one wins.
  - A transition scoped to the wrong tenant is a no-op.
  - Run and task transitions follow their machines, and the task lease guards its owner.
  - CHECK constraints reject impossible counters.
- **Fresh migration.** Each run creates a new database and applies only the committed migrations.

### Checked by hand in the browser (built-in preview, not automated)

- **Sign-in and the explorer.** Signed in as the Harborview analyst: 95 conversations listed. Search
  found 4 conversations containing the phrase "card on file". The detail page showed segment offsets,
  `[CARD]` highlighted, and provenance.
- **Upload.** Uploaded `fixtures/generated/integration-1000.jsonl` through the UI: 1000 rows → 975
  accepted, 10 duplicates, 15 rejected, the exact manifest prediction.
- **Tenancy and sign-out.** Signed in as Cedar Ridge: 0 conversations. Sign-out returns to the
  sign-in page. A sign-out bug found during this check was fixed (see below).
- **Dev database PII scan.** All 223 distinct planted PII values from both datasets were searched for
  in a dump of every text column. 0 were found.

## Bugs found and fixed during verification

- **Sign-out.** The UI stayed signed in after a successful logout: the session query was detached by
  `queryClient.clear()`. Fixed, and any 401 now returns the user to sign-in.
- **csv-parse advisory** (GHSA-8cw4-87c7-c6xx). Upgraded 5.6.0 → 7.0.3, and prototype-shaped CSV
  headers are now renamed to ignored columns.
- **Agent-run tenant FK.** `agent_runs.batch_id` had a single-column foreign key. A composite tenant
  foreign key was added in migration `20261220000100`.
- **Upload size errors.** Multipart size errors are now reported as the same `payload_too_large`
  file error as the pipeline's own check.

## Known issues / not done

- The browser console logs one expected 401 from the session check while signed out.
- **No Playwright E2E yet** (milestone 4). The UI was verified by hand, as described above.
- **CI** ran on GitHub for `6d215d5` and passed; `5ffc375` failed on the 5 L1/L2 tests (fixed locally since). The workflow now also runs the browser tests in Playwright's Chromium; that step has not run on GitHub yet. The load suite and the Docker restart test stay opt-in.
- Prisma CLI advisories, in-memory rate limits, demo-only auth, no session cleanup, synchronous
  ingestion: see [SECURITY.md](SECURITY.md#known-gaps).
- **Test databases.** Prisma 6 blocks `prisma migrate reset` when an AI agent runs it and asks for
  user consent. The integration setup was changed to create and drop its own `cie_test_run_*`
  database, applying migrations with the non-destructive `migrate deploy`. No reset is needed.
- pnpm reports ESLint 9 as deprecated. An ESLint 10 upgrade is not done.

## Planned

Milestones 2–4 are in [PLAN.md](PLAN.md). None of their features (agents, providers, worker,
analytics, insights, chat, approvals, evaluation, benchmarks) exist yet. No performance or accuracy
numbers have been measured.
