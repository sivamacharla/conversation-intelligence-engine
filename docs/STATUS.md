# Status

Last updated: 2026-12-22. Milestone 1 (ingestion foundation) and milestone 2 (custom AI engine:
providers, agent runtime, durable worker, analysis API and UI, evaluation) are implemented and
verified locally. **None of this round is committed or pushed**; the base is commit `ad04d48` on
`main` (CI green on GitHub for it). Milestones 3 and 4 have not started.

Machine: Windows 11, 16 GB RAM, Node 24.18.0, pnpm 10.34.10 (Corepack), Docker 29.10.1,
PostgreSQL 17 (`pgvector/pgvector:0.8.1-pg17`), Redis 7.4 (`redis:7.4-alpine`). Every number below
comes from a command run on this machine; the full record is in
[reports/2026-12-22-final-implementation-and-qa.md](reports/2026-12-22-final-implementation-and-qa.md).

## Final gate (2026-12-22)

| Command | Result |
| --- | --- |
| `pnpm install --frozen-lockfile --offline` | exit 0 |
| `pnpm lint` | exit 0, no warnings |
| `pnpm typecheck` | exit 0 (every workspace package and the root) |
| `pnpm -r --no-bail test` | exit 0: **509 passed** (observability 26, contracts 14, providers 36, ingestion 297, agents 83, db 6, evals 10, worker 5, web 27, api 5) |
| `pnpm test:integration` | API **124 passed**; worker **17 passed**, 1 skipped (the opt-in Redis restart, run separately below). In the gate run 2 API tests failed: both list the exact committed migrations and did not yet include the new one. Updated and re-run: exit 0 |
| `pnpm test:e2e` | exit 0: **19 passed** (installed Edge locally; CI uses Playwright's Chromium) |
| `pnpm build` | exit 0 (API, worker and web bundles) |
| `pnpm eval:check` | exit 0: every invariant holds (mock provider; see below) |
| `pnpm audit:deps` | exit 1: the same 2 high advisories in Prisma CLI tooling (see SECURITY.md); nothing new |
| `CIE_DB_RESTART_TEST=1 pnpm test:load` | exit 0: **8 passed**, including a real `docker restart` of PostgreSQL |
| `CIE_REDIS_RESTART_TEST=1 … redis-restart.test.ts` | exit 0: 1 passed, real `docker restart` of Redis during a run |
| `pnpm --filter @cie/agents mutation` (Stryker) | mutation score **80.59%** on the agent validators and loop (60.41% before the gap tests were added) |

## What exists

| Area | State |
| --- | --- |
| Ingestion (M1) | CSV/JSONL streaming, validation, UTC times, speakers, segmentation with offsets, redaction with spans and cross-turn masking, dedupe, idempotent and recoverable uploads, row-level rejections |
| Providers (M2) | Mock (default, deterministic, fault injection), OpenAI and Bedrock adapters (tested against fakes only), retries with backoff and `Retry-After`, budgets, call metadata, OpenTelemetry spans |
| Agents (M2) | Custom runtime (no LangChain/LangGraph), discovery with stratified sampling, extraction with exact evidence, critic that returns codes only, bounded generator-critic loop, deterministic validators, no model tools |
| Worker (M2) | Transactional outbox, BullMQ, compare-and-set claims, leases with fencing, delayed retries, dead-letter, cancellation, reconciler (expired leases, lost messages), run budget shared by all workers, graceful shutdown |
| API (M2) | `/v1/analysis/*`: start (idempotent, rate-limited), list, detail, cancel, taxonomies, topic conversations, extraction with evidence, task replay |
| Web (M2) | Analysis page (start form, runs, taxonomies), live run detail, topic explorer, evidence panel that highlights quotes in the transcript |
| Evaluation (M2) | `pnpm eval` / `pnpm eval:check` on synthetic data with an adversarial fault suite; JSON report in `eval-results/` |
| QA | Property tests and fuzzing (fast-check), targeted and Stryker mutation testing, AI-security tests, concurrency tests |
| CI | `ci.yml` adds Redis, worker integration tests and the mock eval (report uploaded). New `resilience.yml` (load, restarts, long fuzz runs) and `mutation.yml`, both manual or weekly. **Not run on GitHub yet** |

## Mock evaluation (400 synthetic rows, seed 7, 390 accepted)

These numbers come from the **mock provider**, whose keyword rules were written against the synthetic
generator. They show the pipeline works end to end; they are not model accuracy.

| Metric | Value |
| --- | --- |
| Evidence spans / spans that do not match their segment | 2,127 / **0** |
| Planted personal values in output | **0** |
| Accepted fields resting only on injected text | **0** (injection flagged in 6 of 6 planted cases) |
| Topic exact-key / purity | 96.9% / 97.7% |
| Sentiment / resolution | 100% / 100% (the rules mirror the generator's phrasing) |
| Urgency / product | 51.7% / 34.2% (these labels are not derivable from the text; reported, not hidden) |
| Fault suite (24 conversations × 6 adversarial behaviours) | 0 invariant breaks |

## Known issues / not done

- **Not done from milestone 2:** moving large-batch ingestion into the worker; OpenTelemetry for the
  API and queue, and any SDK or exporter (only agent and LLM spans exist, no-ops by default).
- **OpenAI and Bedrock** were never called for real: no credentials were used and no paid request was made.
- **"Emerging" is a simple rule** (count at least doubled, at least 5 in the later half). On small runs
  it fires on noise: a 95-conversation run flagged 5→10. Minimum-support and significance checks belong
  to milestone 3.
- **CI** has not run this round's workflows on GitHub.
- Earlier gaps (Prisma CLI advisories, in-memory rate limits, demo-only auth, synchronous ingestion):
  see [SECURITY.md](SECURITY.md#known-gaps).

## History

- 2026-12-20: milestone 1 built, commit `6d215d5`, CI green.
- 2026-12-21: adversarial audit (D1-D17) and remediation, commit `5ffc375`; see [audit/](audit/).
- 2026-12-22: review fixes, commit `ad04d48`, CI green (unit, integration, e2e).
- 2026-12-22: findings N01-N13, phase B edge-case tests, phase C performance work, milestone 2 and
  advanced QA (this round, uncommitted).
