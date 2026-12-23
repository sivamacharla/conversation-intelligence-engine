# Status

Last updated: 2026-12-22. Milestones 1 to 4 are on `main` (commit `525eaa7`, CI on Ubuntu green). **A release review of
that commit is on the branch `release-hardening`: tested on one Windows machine and in Linux containers, not reviewed or
merged. The pull request shows its CI result on Ubuntu.**

The full record, with every defect, command and limitation, is the [release review](reports/2026-12-22-release-review.md).
Earlier reports: [milestone 2](reports/2026-12-22-final-implementation-and-qa.md),
[milestone 3](reports/2026-12-22-principal-audit-and-milestone-3.md), [milestone 4](reports/2026-12-22-milestone-4.md).

## Final gate, 2026-12-22

| Command | Exit | Result |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | 0 | |
| `pnpm lint` | 0 | |
| `pnpm typecheck` | 0 | |
| `pnpm -r test` | 0 | **952 passed** (852 before) |
| `pnpm test:integration` | 0 | API **239** (222 before), worker **92** (78 before) passed, 1 skipped; run in five parallel shards, each with its own database |
| Same, `redis-restart.test.ts` with `CIE_REDIS_RESTART_TEST=1` | 0 | 1 passed; restarts Redis for real |
| `pnpm test:e2e` | 0 | **31 passed** (Edge) |
| `CIE_DB_RESTART_TEST=1 pnpm test:load` | 0 | 9 passed; restarts PostgreSQL for real |
| `CIE_FUZZ_RUNS=3000`, the four packages with property tests | 0 | 3,000 cases per property |
| `stryker run` in `packages/agents` | 0 | 93.3% |
| `pnpm eval:check`, `eval:gold`, `eval:heldout`, `eval:report` | 0 | Safety checks hold on every set; accuracy is reported, not gated |
| `pnpm build` | 0 | |
| `pnpm audit:deps` | 0 | No known vulnerabilities (exit 1 before) |
| `docker compose -f docker-compose.prod.yml --profile audio build --no-cache --pull`, then `up -d --wait` | 0 | All services healthy |
| `node scripts/smoke-prod.mjs --faults` | 0 | 34 of 34 checks (28 before) |
| `pnpm benchmark:mock --repeat 100 --plans` at 1,000, 10,000 and 100,000 | 0 | [BENCHMARKS.md](BENCHMARKS.md) |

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
| Privacy | Masking before storage; export, retention; deletion that removes every copy, holds against running work, and is not undone by late work |
| Evaluation | 73 development, 42 held-out and 48 for-review cases, 48 unsupported statements, blind review tool, resumable real-model harness (not run) |
| Operations | Traces, metrics, usage page, audit trail; production containers with health checks, backup and restore |

## Measured

- Evaluation: [evaluation/RESULTS.md](evaluation/RESULTS.md). The mock's keyword rules get 80.8% of topics right on
  development cases, 35.7% on held-out ones and 41.7% on the newest set, where 31.8% of the accepted values are wrong.
  Every accepted quote exists. 0 of 48 unsupported statements pass.
- Speed: [BENCHMARKS.md](BENCHMARKS.md). Synthetic data, instant mock model, one laptop. At most 5,000 conversations were
  analysed in one run; about 100,000 were stored and searched.

## Not done

- **No person has reviewed the evaluation labels.** An AI wrote them.
- **No real model or transcription service has ever been called.** Quality with one is unknown.
- **Not deployed anywhere.** [AWS.md](AWS.md) is a design, not a report.
- Everything else that stands between this and real customers: [READINESS.md](READINESS.md).

## History

- 2026-12-20: milestone 1, `6d215d5`.
- 2026-12-21: adversarial audit (D1-D17) and fixes, `5ffc375`; review fixes `ad04d48`.
- 2026-12-22: milestone 2 and QA merged as `fbd16b8`.
- 2026-12-22: audit (E01-E13) and milestone 3 merged as `bad1d6b` (PR #4), CI green.
- 2026-12-22: audit (M301-M316, R301-R315) and milestone 4 merged as `525eaa7` (PR #5), CI green.
- 2026-12-22: release review (N401-N410, P401-P414), branch `release-hardening`, not merged.
