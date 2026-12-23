# Status

Last updated: 2026-12-23. Milestones 1 to 4 and the release review are on `main` (commit `9f6df1d`, CI on Ubuntu green). **The
final validation of that commit is on the branch `final-validation`: tested on one Windows machine and in Linux containers.**

**Not done, because it needs money and a decision: no real model has been called, and nothing has been deployed.** The plans with
their limits are [evaluation/MODELS.md](evaluation/MODELS.md) and [AWS.md](AWS.md).

The full record, with every defect and limitation, is the [final validation report](reports/2026-12-23-final-validation.md).
Earlier reports: [milestone 2](reports/2026-12-22-final-implementation-and-qa.md),
[milestone 3](reports/2026-12-22-principal-audit-and-milestone-3.md), [milestone 4](reports/2026-12-22-milestone-4.md),
[release review](reports/2026-12-22-release-review.md).

## Final gate, 2026-12-23

| Command | Exit | Result |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | 0 | |
| `pnpm lint`, `pnpm typecheck` | 0 | |
| `pnpm -r test` | 0 | **1,280 passed** (952 before), 2 skipped: one needs a real S3 server, one a POSIX file system |
| `pnpm test:scripts` | 0 | **13 passed** (new): release and undo, runbook, headers, migrations |
| `pnpm infra:test` | 0 | **9 passed** (new): both AWS shapes against a pretend AWS |
| `pnpm test:integration` | 0 | API **251** (239 before), worker **96** (92 before) passed, 1 skipped; five parallel shards, each with its own database |
| Same, `redis-restart.test.ts` with `CIE_REDIS_RESTART_TEST=1` | 0 | 1 passed; restarts Redis for real |
| Storage tests against SeaweedFS (S3) | 0 | 34 passed, 1 skipped |
| `pnpm test:e2e` | 0 | **31 passed** (Edge) |
| `CIE_DB_RESTART_TEST=1 pnpm test:load` | 0 | 9 passed; restarts PostgreSQL for real |
| `CIE_FUZZ_RUNS=3000`, the four packages with property tests | 0 | 3,000 cases per property |
| `stryker run` in `packages/agents` | 0 | **94.1%** of 1,623 mutants caught (93.3% before). Two runs: all files, then again the four whose tests changed |
| `pnpm eval:check`, `eval:gold` on four sets | 0 | Safety holds; no result worse than the recorded one |
| `pnpm build` | 0 | |
| `pnpm audit:deps` | 0 | No known vulnerabilities |
| Trivy on the four images | 0 | None with a fix. Without one: 1 high in each Node image, 0 in `web` |
| Trivy on the Terraform, production shape | 0 | None of medium or higher open |
| `actionlint` on the workflows | 0 | |
| `docker compose -f docker-compose.prod.yml --profile audio up -d --wait` | 0 | All services healthy |
| `node scripts/smoke-prod.mjs --faults` | 0 | 34 of 34 checks |
| `pnpm benchmark:mock`, all rows analysed, at 1,000, 10,000 and 100,000; `pnpm benchmark:tenants` | 0 | [BENCHMARKS.md](BENCHMARKS.md) |

**First run on GitHub** (51362806098): the infrastructure tests, the image scan and the 34 production checks passed, and so did the
unit and integration tests. The storage step failed: a fresh test server creates a bucket up to ten seconds before it can store a
file, and the step did not wait for that. It now waits until a file has been stored.

## What exists

| Area | State |
| --- | --- |
| Ingestion | CSV and JSONL, streamed; validation, segmentation, masking, duplicates, idempotent and recoverable uploads; background uploads with progress and cancel |
| Recordings | WAV and MP3 through a transcription interface; mock by default, paid adapter opt-in and tested against fakes only |
| Uploads | On a folder or in S3: keys per organization, streamed, checksums compared before use, removed afterwards |
| Agents | Own runtime: topic discovery, extraction with exact quotes, checks on what a quote can prove, critic, bounded loop, injection detection |
| Providers | Mock (default), OpenAI and Bedrock (tested against fakes only): settings per model, strict schemas, context check, routing by purpose, a second model for outages, prices, usage ledger |
| Spending | Limits per call, run, organization, day and month; reserved in the database before a call |
| Workers | One design for all work: outbox, leases with fencing, attempt limits, reconciler, dead letters, graceful shutdown |
| Analytics | Exact SQL counts, 95% intervals, minimum support, corrections for multiple comparisons, warnings |
| Chat | The model points at facts; code checks each claim and writes the sentences |
| Actions | Proposal, validation, human approval, one execution in a mock system, append-only audit |
| Accounts | Passwords, invitations, roles, locking, idle sessions, shared rate limits; demo sign-in for development only |
| Privacy | Masking before storage; export, retention; deletion that removes every copy, holds against running work, and is not undone by late work |
| Evaluation | 163 development cases, 70 final ones, 48 unsupported statements, 24 findings for actions; quality gates in CI; annotation guide and blind review tools (not used by people yet); resumable real-model harness (not run) |
| Operations | Traces, metrics, usage page, audit trail; production containers with health checks, backup and restore |
| AWS | Terraform for two shapes, release workflow with approval and undo, 22 alarms with a runbook. **Tested without an account, not applied** |

## Measured

- Evaluation: [evaluation/RESULTS.md](evaluation/RESULTS.md). The mock's keyword rules get 80.8% of topics right on
  development cases and 28.6% on the final set, where 21.9% of the accepted values are wrong. Every accepted quote exists.
  0 of 48 unsupported statements pass.
- Speed: [BENCHMARKS.md](BENCHMARKS.md). Synthetic data, instant mock model, one laptop. The largest run stored and fully
  analysed 97,500 conversations, all with the mock.

## Not done

- **No person has reviewed the evaluation labels.** An AI wrote them.
- **No real model or transcription service has ever been called.** Quality with one is unknown.
- **Not deployed anywhere.** [AWS.md](AWS.md) describes tested configuration, not a running system.
- Everything else that stands between this and real customers: [READINESS.md](READINESS.md).

## History

- 2026-12-20: milestone 1, `6d215d5`.
- 2026-12-21: adversarial audit (D1-D17) and fixes, `5ffc375`; review fixes `ad04d48`.
- 2026-12-22: milestone 2 and QA merged as `fbd16b8`.
- 2026-12-22: audit (E01-E13) and milestone 3 merged as `bad1d6b` (PR #4), CI green.
- 2026-12-22: audit (M301-M316, R301-R315) and milestone 4 merged as `525eaa7` (PR #5), CI green.
- 2026-12-22: release review (N401-N410, P401-P414), merged as `9f6df1d` (PR #6), CI green.
- 2026-12-23: final validation (F01-F04, storage, model adapters, final set, AWS configuration), branch `final-validation`.
