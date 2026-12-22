# Status

Last updated: 2026-12-22. Milestones 1 and 2 are on `main` (commit `fbd16b8`, CI green). This round
(an audit of `fbd16b8`, fixes E01-E13, reliability fixes and milestone 3) is implemented and verified
locally. It is on the branch `milestone-3`, in review and not merged. Milestone 4 has not started.

Machine: Windows 11 Home, Intel Core i7-1355U (10 cores, 12 threads), 15.7 GB RAM, Node 24.18.0,
pnpm 10.34.10 (Corepack), PostgreSQL 17 and Redis 7.4 in Docker. Every number below comes from a
command run on this machine. The full record, including the baseline and every defect, is in
[reports/2026-12-22-principal-audit-and-milestone-3.md](reports/2026-12-22-principal-audit-and-milestone-3.md).

## Final gate (2026-12-22)

| Command | Result |
| --- | --- |
| `pnpm install --frozen-lockfile` | exit 0 |
| `pnpm lint` | gate run: exit 1 (one `console.log` in a new load test); fixed, rerun: exit 0 |
| `pnpm typecheck` | exit 0 |
| `pnpm -r --no-bail test` | gate run: exit 1 (one existing test listed only the three original agents); updated, rerun: exit 0, **629 passed** (observability 26, contracts 28, ingestion 297, providers 81, agents 138, db 6, evals 13, worker 5, web 30, api 5) |
| `CIE_REDIS_RESTART_TEST=1 pnpm test:integration` | exit 0: API **159 passed**; worker **43 passed** (includes a real `docker restart` of Redis) |
| `pnpm test:e2e` | gate run: exit 1 (a sign-in race in a new test); fixed, rerun: exit 0, **23 passed**; the new spec also passed 12/12 over three repeats |
| `CIE_DB_RESTART_TEST=1 pnpm test:load` | exit 0: **9 passed**, including a real `docker restart` of PostgreSQL |
| `pnpm eval:check` | exit 0: every invariant holds (mock provider) |
| `pnpm eval:gold` | exit 0: safety invariants hold; accuracy reported below |
| `pnpm build` | exit 0 |
| `pnpm audit:deps` | exit 1: the same 2 high advisories in Prisma CLI tooling; nothing new (see SECURITY.md) |
| `pnpm --filter @cie/agents mutation` | mutation score **77.76%** (baseline on `fbd16b8`: 80.22%); new validator and loop code added mutants that are not all killed |

Baseline on `fbd16b8` for comparison: 509 unit, API 124 and worker 17 integration, 19 e2e, 8 load.

## What exists

| Area | State |
| --- | --- |
| Ingestion (M1) | CSV/JSONL streaming, validation, UTC times, speakers, segmentation with offsets, redaction with spans, dedupe, idempotent and recoverable uploads, row-level rejections; asynchronous uploads through the worker (`POST /v1/ingestion/jobs`) with backpressure and recovery |
| Providers (M2) | Mock (default), OpenAI and Bedrock adapters (tested against fakes only), retries, budgets with cost limits that fail closed, normalised usage, call ledger |
| Agents (M2) | Custom runtime; discovery, extraction with exact evidence for every field and topic, critic with codes only, bounded loop, validators, injection detection on normalised text |
| Worker (M2) | Outbox, BullMQ, compare-and-set claims, fenced leases, retries, dead-letter, reconciler, graceful shutdown; also ingestion jobs and action execution |
| Analytics (M3) | Exact SQL counts; rates with 95% intervals; comparisons with significance, minimum support, unequal-size and Simpson warnings; trends only when significant; basis labels |
| Chat (M3) | Five read-only typed tools over fixed SQL; numbers and citations checked against tool results; explicit "not enough evidence"; declines unsafe requests |
| Actions (M3) | Planner → validator → human approval (RBAC, 72 h expiry) → worker executes once against mock tables → append-only audit |
| Feedback (M3) | On fields, topics, insights and answers, with producing prompt and model versions; prompt registry with hashes; quality by version; export |
| Observability | API request spans, trace context through outbox and queue into worker spans, opt-in OTLP exporter; measured operations metrics |
| Web | Upload, explorer, analysis; Insights dashboard (charts with intervals, filters, table views, drilldown), Ask (chat with sources), Actions (insights, approval queue, audit trail), Operations (admin), feedback controls |
| Evaluation | `pnpm eval:check` (synthetic, mock) and `pnpm eval:gold` (33 hard cases, mock) |

## Mock evaluation (400 synthetic rows, seed 7)

Unchanged from the baseline: evidence spans 2,127, invalid 0; planted PII in output 0; accepted
fields resting only on injected text 0 (injection flagged 6/6); topic 96.9%, purity 97.7%,
sentiment 100%, resolution 100%, urgency 51.7%, product 34.2%; fault suite 0 invariant breaks.
The mock's rules were written against the generator: these show the pipeline works, not model quality.

## Gold set (33 cases, mock provider)

The labels were **drafted by an AI and have not been reviewed by a person**
([fixtures/gold/README.md](../fixtures/gold/README.md)). Real-model accuracy has not been measured.

| Metric | Value |
| --- | --- |
| Topic accuracy | 66.7% (22/33) |
| Sentiment P / R / F1 | 87.5% / 22.6% / 35.9% |
| Resolution P / R / F1 | 100% / 29.0% / 45.0% |
| Urgency P / R / F1 | 4.5% / 16.7% / 7.1% (abstained correctly in 9 of 27 "not stated" cases) |
| Product P / R / F1 | 85.0% / 89.5% / 87.2% |
| Grounding | 100% (59/59 quotes exact) |
| Hallucination rate (accepted values for things the conversation does not state; wrong values are counted as false positives instead) | 33.9% (20/59: 18 urgency, 2 product) |
| Unsupported accepted claims / accepted from injection only | 0 / 0 (injection flagged 3/3) |

Finding: when no high- or low-urgency words match, the mock extractor asserts "medium" urgency,
quoting the topic sentence, and the mock critic accepts it because the quote has no high-urgency
words: absence of evidence passes as evidence (18 of 27 "not stated" urgency cases). This is
reported, not tuned away; a real model's behaviour here is unmeasured.

## Performance (from `pnpm test:load`, this machine)

| Scenario | Result |
| --- | --- |
| Synchronous ingestion, 10,000 conversations (4.2 MB) | 6.9 s, 1,444 conversations/s, peak RSS 460 MB |
| Upload latency, 40 sequential 100-row uploads | p50 85 ms, p95 125 ms, p99 230 ms |
| 8 concurrent 1,000-row uploads | p95 2.5 s |
| Asynchronous ingestion, 20,000 rows (20.8 MB) | upload stored in 52 ms; worker ingest 13.3 s (1,499 rows/s) |
| Asynchronous ingestion memory (retained heap, forced GC) | 3.9 MB peak growth for 5.2 MB, 5.3 MB for 20.8 MB: flat as the file grows |
| Recovery with 30% injected deadlocks per attempt | 15 retries, 0 failed uploads, 2,000/2,000 rows |

## Known issues / not done

- **Not merged.** The numbers above are from Windows; Ubuntu results are on the pull request's CI run.
- **Gold labels are unreviewed;** real-model accuracy is unmeasured (needs a provider, a budget and approval).
- **OpenAI and Bedrock were never called for real.** No credentials, no paid request.
- **The OTLP exporter was tested only with an in-memory exporter,** not against a collector.
- **The web app uploads through the synchronous path;** the asynchronous path has no UI yet and needs
  storage shared by the API and worker across hosts.
- **Mutation score fell** from 80.22% to 77.76% with the new validator and loop code.
- Earlier gaps (Prisma CLI advisories, in-memory rate limits, demo-only auth, no web CSP): see
  [SECURITY.md](SECURITY.md#known-gaps).

## History

- 2026-12-20: milestone 1, commit `6d215d5`, CI green.
- 2026-12-21: adversarial audit (D1-D17) and remediation, commit `5ffc375`.
- 2026-12-22: review fixes `ad04d48`; milestone 2 and QA merged as `fbd16b8` (PR #3), CI green.
- 2026-12-22: audit of `fbd16b8` (E01-E13), reliability fixes, milestone 3 (this round, branch `milestone-3`).
