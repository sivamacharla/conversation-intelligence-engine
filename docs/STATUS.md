# Status

Last updated: 2026-12-22. Milestones 1 to 3 are on `main` (commit `bad1d6b`, CI green). **Milestone 4 is
on the branch `milestone-4`, tested on one Windows machine. It is not reviewed or merged; the pull
request shows its CI result on Ubuntu.**

The full record, with every defect, command and limitation, is the
[milestone 4 report](reports/2026-12-22-milestone-4.md). Earlier reports: [milestone 2](reports/2026-12-22-final-implementation-and-qa.md),
[milestone 3](reports/2026-12-22-principal-audit-and-milestone-3.md).

## Final gate, 2026-12-22

| Command | Exit | Result |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | 0 | |
| `pnpm lint` | 0 | |
| `pnpm typecheck` | 0 | |
| `pnpm -r --no-bail test` | 0 | **852 passed** (baseline 629) |
| `pnpm test:integration` | 0 | API **222**, worker **78** passed; 1 skipped, run in the next row |
| Same, `redis-restart.test.ts` with `CIE_REDIS_RESTART_TEST=1` | 0 | 1 passed; restarts Redis for real |
| `pnpm test:e2e` | 0 | **31 passed** (Edge) |
| `CIE_DB_RESTART_TEST=1 pnpm test:load` | 0 | 9 passed; restarts PostgreSQL for real |
| `pnpm eval:check`, `eval:gold`, `eval:heldout`, `eval:report` | 0 | Safety checks hold; accuracy is reported, not gated |
| `pnpm build` | 0 | |
| `pnpm audit:deps` | **1** | 2 high advisories in the Prisma command-line tool, the same as before |
| `CIE_FUZZ_RUNS=3000 pnpm -r test` | 0 | 852 passed, property tests with 3,000 cases each |
| `stryker run` in `packages/agents` | 0 | 93.02% |
| `docker compose -f docker-compose.prod.yml --profile audio up --build --wait` | 0 | All services healthy |
| `node scripts/smoke-prod.mjs --faults` | 0 | 28 of 28 checks |
| `pnpm benchmark:mock` at 1,000, 10,000 and 100,000 | 0 | [BENCHMARKS.md](BENCHMARKS.md) |

## What exists

| Area | State |
| --- | --- |
| Ingestion | CSV and JSONL, streamed; validation, segmentation, masking, duplicates, idempotent and recoverable uploads; background uploads with progress and cancel |
| Recordings | WAV and MP3 through a transcription interface; mock by default, paid adapter opt-in and tested against fakes only |
| Agents | Own runtime: topic discovery, extraction with exact quotes, critic, bounded loop, injection detection |
| Providers | Mock (default), OpenAI and Bedrock (tested against fakes only), routing by purpose, prices, usage ledger |
| Spending | Limits per call, run, organization, day and month; reserved in the database before a call |
| Workers | One design for all work: outbox, leases with fencing, attempt limits, reconciler, dead letters, graceful shutdown |
| Analytics | Exact SQL counts, 95% intervals, minimum support, corrections for multiple comparisons, warnings |
| Chat | The model points at facts; code checks each claim and writes the sentences |
| Actions | Proposal, validation, human approval, one execution in a mock system, append-only audit |
| Accounts | Passwords, invitations, roles, locking, idle sessions, shared rate limits; demo sign-in for development only |
| Privacy | Masking before storage; export, deletion including copies in old answers, retention |
| Evaluation | 73 development and 42 held-out cases, 48 unsupported statements, review form, real-model harness (not run) |
| Operations | Traces, metrics, usage page, audit trail; production containers with health checks, backup and restore |

## Measured

- Evaluation: [evaluation/RESULTS.md](evaluation/RESULTS.md). The mock's keyword rules get 80.8% of topics right on
  development cases and 35.7% on held-out ones. Every accepted quote exists. 0 of 48 unsupported statements pass.
- Speed: [BENCHMARKS.md](BENCHMARKS.md). Synthetic data, instant mock model, one laptop.

## Not done

- **No person has reviewed the evaluation labels.** An AI wrote them.
- **No real model or transcription service has ever been called.** Quality with one is unknown.
- **Not deployed anywhere.** [AWS.md](AWS.md) is a design, not a report.
- **Two high advisories** in the Prisma command-line tool. It is not in the API and worker images; see [SECURITY.md](SECURITY.md#known-gaps).
- Everything else that stands between this and real customers: [READINESS.md](READINESS.md).

## History

- 2026-12-20: milestone 1, `6d215d5`.
- 2026-12-21: adversarial audit (D1-D17) and fixes, `5ffc375`; review fixes `ad04d48`.
- 2026-12-22: milestone 2 and QA merged as `fbd16b8`.
- 2026-12-22: audit (E01-E13) and milestone 3 merged as `bad1d6b` (PR #4), CI green.
- 2026-12-22: audit (M301-M316, R301-R315) and milestone 4, branch `milestone-4`, not merged.
