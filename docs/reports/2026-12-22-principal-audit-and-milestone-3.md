# Principal audit, reliability fixes and milestone 3

Audited commit: `fbd16b8` ("Agentic", `main`). The changes are on the branch
`milestone-3`, not merged. All data is synthetic. No paid AI service and no
real external service was used: the mock provider ran everything.

Machine: Windows 11 Home (10.0.26300), Intel Core i7-1355U (10 cores, 12 threads), 15.7 GB RAM,
Node 24.18.0, pnpm 10.34.10 (Corepack), PostgreSQL 17 and Redis 7.4 in Docker. Linux was not run
locally; Ubuntu results are on the pull request's CI run, which started after this was written.

## 1. Baseline on `fbd16b8`

Measured in a separate worktree of `fbd16b8` before any change (logs kept outside the repository).

| Step | Result |
| --- | --- |
| install, lint, typecheck | exit 0 |
| `pnpm -r --no-bail test` | exit 0, 509 passed (observability 26, contracts 14, providers 36, ingestion 297, agents 83, db 6, evals 10, worker 5, web 27, api 5) |
| `pnpm test:integration` | exit 0: API 124 passed; worker 17 passed, 1 skipped (opt-in Redis restart) |
| Redis restart test (opt-in) | exit 0, 1 passed |
| `pnpm test:e2e` | exit 0, 19 passed |
| `CIE_DB_RESTART_TEST=1 pnpm test:load` | exit 0, 8 passed |
| `pnpm eval:check` | exit 0 (mock: topic 96.9%, purity 97.7%, sentiment 100%, resolution 100%, urgency 51.7%, product 34.2%; 2,127 spans, 0 invalid, 0 PII leaks, injection flagged 6/6) |
| `pnpm build` | exit 0 |
| `pnpm audit:deps` | exit 1: 2 high advisories in Prisma CLI tooling (`effect`, `deepmerge-ts`), unchanged |
| Stryker (agents) | 80.22% mutation score (the previous round reported 80.59%) |

The baseline passed every gate it had. The defects below were found by new tests, not by the
existing suite.

## 2. Defects E01-E13 (present in `fbd16b8`)

Each was reproduced first: the new tests were run against `fbd16b8` (copied into the baseline
worktree), then the code was fixed and the same tests rerun.

**Reproduction on `fbd16b8`:** `packages/providers/test/e-cases.test.ts` 27 of 37 failed (every
E04-E08 case and the opening-only and closing-only E09 cases; 7 of the E05 failures are because the
normaliser did not exist). `packages/agents/test/e-cases.test.ts` 18 of 25 failed; the 7 that passed
are controls and the "safety holds without detection" check. After the fixes both files pass.

| ID | Expected | Actual on `fbd16b8` | Root cause | Fix (files) |
| --- | --- | --- | --- | --- |
| E01 | Topic, product and region counts are numbers for every key | Keys such as `constructor` or `toString` produced strings like `"function Object() {…}1"` | Count bags were plain objects, so keys hit inherited `Object.prototype` members | Null-prototype `countBag()` and a `CountRecord` schema (`contracts/src/common.ts`, `agents/src/aggregate.ts`) |
| E02 | A product called `__proto__` is counted like any other | It vanished, and could change the bag's prototype; Zod's `z.record` also drops the key | Same as E01, plus Zod record parsing | Same; `CountRecord` keeps every key |
| E03 | Conversations with identical timestamps never produce an "emerging" trend | A zero-length window was split in half and could report a trend | No minimum window length | `MIN_TREND_WINDOW_MS` (24 h) and `trendAvailable` in the summary (`agents/src/aggregate.ts`, `contracts/src/analysis.ts`) |
| E04 | Settling a budget hold twice charges once | Usage was counted twice | `settle` was not idempotent | Idempotent `BudgetHold.settle` (`providers/src/budget.ts`, also the DB gate in `db/src/analysis/tasks.ts`) |
| E05 | Malformed usage (NaN, negative, infinite, fractional) is handled conservatively | Such values went straight into budgets and the call ledger | Provider usage was trusted | `normalizeUsage`: finite non-negative integers, fractions rounded up, otherwise a conservative estimate marked `estimated` (`providers/src/types.ts`, `openai.ts`, `bedrock.ts`) |
| E06 | An already-aborted request reaches no provider and holds no budget | It held budget and called the provider | No abort check before the hold | Abort check in `withBudget`, OpenAI and Bedrock adapters |
| E07 | Retry sleeps clean up their timers and abort listeners | Listeners and timers stayed registered | `defaultSleep` never removed them | `{ once: true }` listeners and cleanup; abort check before the first attempt (`providers/src/retry.ts`, `mock.ts`) |
| E08 | Model output with duplicate JSON keys is rejected | The last value silently won | `JSON.parse` semantics | Duplicate-key detection in `parseStructured` (`providers/src/json.ts`) |
| E09 | Code fences must be complete and match | Opening-only or closing-only fences were accepted | Lenient fence stripping | Strict `unwrapJson` (`providers/src/json.ts`) |
| E10 | Truncation keeps whole characters and grapheme clusters | Surrogate pairs and combining sequences were cut | Truncation by UTF-16 index | Grapheme-safe `truncateSafely`, `sliceGraphemes` (`agents/src/validators.ts`) |
| E11 | A redaction placeholder is never split | `[EMAIL]` could become `[EMA` | Same | `truncateSafely` never splits a placeholder |
| E12 | A quote with wrong offsets that occurs more than once is refused | It was re-anchored to the first occurrence, possibly the wrong context | The fallback search took the first match | `checkEvidence` returns `ambiguous_quote` (`agents/src/validators.ts`) |
| E13 | Injection is detected through zero-width characters, full-width text and instructions split across turns, without flagging innocent neighbours | Missed | Detection ran on raw text, one segment at a time | `normalizeForDetection` (NFKC, strip format characters, collapse spaces) and `suspectedInjectionSegmentIds`, which flags adjacent pairs only when neither turn matches alone (`agents/src/validators.ts`, extraction and discovery agents) |

## 3. Architecture and reliability fixes (Phase 3)

Found by new transactional and concurrent tests against real PostgreSQL and Redis
(`apps/worker/test/integration/reliability.test.ts`, 13 tests; `packages/providers/test/reliability.test.ts`;
`packages/agents/test/reliability.test.ts`, 12 tests).

| Problem | Fix |
| --- | --- |
| A worker whose lease had expired could still heartbeat and commit | Heartbeat and commit checks require `lease_expires_at > now()` (`db/src/analysis/tasks.ts`) |
| Budget could be held for a run that was queued, cancelled or finished | The hold requires `status = 'running'`; otherwise the call is refused as `aborted` |
| A cost limit with no configured price was not enforced | Fails closed: a run with `maxCostUsd` and no price is refused (`422`), and so is a hold |
| Cost was charged under the model the response named, not the priced model | Charged under the configured provider model (`providers/src/budget.ts`) |
| Losing call-ledger rows could fail a task | The recorder retries, never throws, and counts lost rows (logged) |
| Evidence could cite a segment of another conversation | Composite FK `(segment_id, conversation_id)` in migration `20261224000000_reliability` |
| Topic assignments had no evidence | Topics need 1-3 exact quotes (`extraction.v2`); secondary topics are marked `needs_review`; conversations with no quotable topic get an explicit `unclassified` assignment |
| Conflicting critic verdicts for one claim were resolved arbitrarily | Conflicts become `uncertain` (`conflicting_verdicts`); identical duplicates give a warning |
| Discovery sampled empty and system-only conversations and could call the model with nothing | They are excluded (`excludedFromSample`); no model call when nothing is usable |
| Coverage did not use the real population | Coverage = classified / population |

## 4. Defects found during this round (not in `fbd16b8`)

These were introduced by or surfaced during this round's own work and caught before the gate
finished. They are listed so nothing is hidden.

| Defect | How it was found | Fix |
| --- | --- | --- |
| A stored upload that cannot be opened emitted a stream `error` with no listener: an uncaught exception that would crash the worker process | New worker test deleting the stored file | Open the file explicitly first; a missing file fails that one job (`upload_missing`); a listener on the stream (`db/src/ingestion-jobs.ts`) |
| An invalid `LLM_PRICES` was recorded as a problem but did not stop the API from starting | Existing integration test (`analysis.test.ts`) | `loadConfig` throws on any reported problem (`apps/api/src/config.ts`) |
| Chat answers and action proposals called the model without writing to the call ledger, so their tokens and cost were invisible | Reading the operations page during the browser check | `llm_calls.run_id` nullable (migration `20261224000200`); chat and actions record every attempt |
| The audit trail credited the move to `pending_approval` to the agent | Browser check of the audit trail | The person requests, the agent drafts (`proposed`), the validator checks, the system queues |
| Threads kept the title "New conversation"; region insights said "about South"; the insight list showed an unlabelled rate next to a difference of a different rate | Browser check | Thread titled from the first question; region wording; labelled "resolution rate" and "vs the rest" |
| Weekly charts did not say that the first and last weeks can be partial | Browser check | Noted on the chart |

Test-side mistakes found and corrected while writing tests (the implementation was right): a
fast-check predicate returned an assertion value; a load test used `console.log` (lint);
an end-to-end test signed in twice without signing out; two tests assumed fixture details. The gate's
first run caught one stale existing test (`mock handlers exist for exactly the registered purposes`),
updated to include the three new agents.

## 5. Milestone 3

| Area | What was built | Tests |
| --- | --- | --- |
| Analytics | One grouped read-only SQL query per window (topic × product × region × week); Wilson intervals, Newcombe differences, pooled z-tests, Simpson checks, minimum support, unequal-size warnings; basis labels (metadata / verified / all extractions); trends only when significant with support in both windows | `contracts/test/stats.test.ts` (9), `stats.property.test.ts` (5 properties), `api/test/integration/intelligence.test.ts` (7) |
| Chat | Planner (≤3 typed tool calls) → five read-only tools → composer → `checkAnswer`; declines unsafe and out-of-scope requests; context limited to recent turns; per-question budget; ledger | `agents/test/chat.test.ts` (9), `api/test/integration/chat.test.ts` (14) |
| Actions | Insights → planner → validator → approval (RBAC, expiry) → worker executor (once) → append-only audit | `agents/test/actions.test.ts` (7), worker `actions.test.ts` (8), API `actions.test.ts` (6) |
| Feedback | Feedback with producing versions, prompt registry with hashes, runs record prompt versions, summary by version, export | API `actions.test.ts` (feedback and versions) |
| Async ingestion | Stored upload → job → worker; backpressure, heartbeat, recovery, revocation check | API `ingestion-jobs.test.ts` (7), worker `ingestion-jobs.test.ts` (4) |
| Tracing and metrics | API spans, traceparent through outbox and queue, worker job spans, opt-in OTLP exporter; `/v1/ops/metrics` | API and worker tests with an in-memory exporter |
| Frontend | Insights dashboard (filters, topic shift with intervals, weekly small multiples, rate lists with reference line, table views, drilldown), chat with sources, actions and approval queue with audit trail, feedback controls, operations page | `apps/web/test` (30), `e2e/m3-intelligence.spec.ts` (4), browser check on the dev stack |
| Gold set | 33 hard cases, evaluator (precision, recall, F1, topic accuracy, grounding, hallucination, unsupported claims, abstention, cost, latency) | `evals/test/gold.test.ts` (3), `pnpm eval:gold` |

Charts use one validated hue (checked with a palette validator on both surfaces: lightness band,
chroma floor, ≥3:1 contrast), text in text colours, intervals as whiskers, tooltips on hover and
keyboard focus, and a table view for every chart.

## 6. Files

71 files modified, 1 renamed (`json-keys.ts` moved from ingestion to contracts; ingestion re-exports
it), 52 new files or folders (`git status`). New source: `contracts/src/{stats,intelligence,actions,chat,feedback}.ts`;
`agents/src/{actions,registry-info}.ts`, `agents/src/chat/`; `db/src/intelligence/{analytics,chat,actions,feedback}.ts`,
`db/src/{ingestion-jobs,ops-metrics}.ts`, three migrations; `observability/src/{tracing,otel,metrics}.ts`;
`api/src/routes/{intelligence,chat,actions,feedback,ingestion-jobs,ops}.ts`, `api/src/tracing.ts`;
`web/src/pages/{Insights,Chat,Actions,Ops}.tsx`, `web/src/components/{Charts,Feedback}.tsx`;
`evals/src/eval/{gold,gold-cli}.ts`; `fixtures/gold/`. New dependencies (exact versions):
`@opentelemetry/sdk-trace` 3.2.0, `@opentelemetry/context-async-hooks` 3.2.0,
`@opentelemetry/exporter-trace-otlp-http` 0.303.0, `@opentelemetry/resources` 3.2.0 (observability),
`zod` 4.6.7 (evals), `@opentelemetry/api` 1.10.0 (api, observability). The audit found no new advisory.

## 7. Regression tests

| Area | New tests |
| --- | --- |
| E01-E13 | `providers/test/e-cases.test.ts` (37), `agents/test/e-cases.test.ts` (25) |
| Reliability | `providers/test/reliability.test.ts`, `agents/test/reliability.test.ts` (12), `worker/test/integration/reliability.test.ts` (13) |
| Statistics | `contracts/test/stats.test.ts` (9), `contracts/test/stats.property.test.ts` (5 properties, also run with 2,000 cases) |
| Chat, actions, feedback, analytics, async ingestion, tracing, metrics | see section 5 |
| Web | 3 formatting tests (citations, rates, points) and `e2e/m3-intelligence.spec.ts` (4) |
| Load | `api/test/load/async-ingestion-load.test.ts` (memory at two file sizes, with forced GC) |
| Gold | `evals/test/gold.test.ts` (3) |

Net change: unit 509 → 629, API integration 124 → 159, worker integration 17 (+1 opt-in) → 43,
e2e 19 → 23, load 8 → 9.

### Existing tests changed, and why

| Test | Change | Reason |
| --- | --- | --- |
| `agents/test/agents.test.ts` "mock handlers exist for exactly the registered purposes" | lists six agents instead of three | three agents were added; the check still forbids stray handlers |
| `agents/test/{agents,security,mutation-gaps}.test.ts` | `extraction.v2`/`critic.v2` schema versions; topics carry evidence; one critic test follows the new conflicting-verdict rule, plus a duplicate-versus-conflict test | the output contract changed on purpose (topics need evidence; conflicting verdicts become `uncertain`) |
| `api/test/unit/config.test.ts` | rate limits include `chatPerMin: 20` | new setting |
| `api/test/integration/conversations-state.test.ts` | migration list includes the three new migrations | the test lists every applied migration |
| `api/test/integration/helpers.ts` | `RATE_LIMIT_CHAT_PER_MIN` raised for tests | like the other limits |
| `worker/test/integration/worker.test.ts` concurrent budget test | sets the run to `running` first | holds now require a running run (fail closed) |

No test was weakened, skipped or deleted.

## 8. Final counts and exit codes

| Command | Exit | Result |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | 0 | |
| `pnpm lint` | 1 → 0 | gate run: 1 error (`console.log` in the new load test); fixed and rerun |
| `pnpm typecheck` | 0 | |
| `pnpm -r --no-bail test` | 1 → 0 | gate run: 1 failure (the handler-list test above); updated and rerun: 629 passed |
| `CIE_REDIS_RESTART_TEST=1 pnpm test:integration` | 0 | API 159; worker 43 (with a real Redis restart) |
| `pnpm test:e2e` | 1 → 0 | gate run: 1 failure (sign-in race in the new spec's helper); fixed, full suite rerun: 23 passed; new spec 12/12 over three repeats (two more test-isolation issues fixed on the way) |
| `CIE_DB_RESTART_TEST=1 pnpm test:load` | 0 | 9 passed, with a real PostgreSQL restart |
| `pnpm eval:check` | 0 | invariants hold |
| `pnpm eval:gold` | 0 | safety invariants hold |
| `pnpm build` | 0 | |
| `pnpm audit:deps` | 1 | 2 known high advisories (Prisma CLI tooling); not new |
| `pnpm --filter @cie/agents mutation` | 0 | 77.76% (566 killed, 4 timeouts, 151 survived, 12 without coverage) |

After the gate started, only tests and documentation changed, so the integration, load, build and
eval results apply to the final code.

## 9. Performance (this machine)

From `pnpm test:load` in the gate:

| Scenario | Result |
| --- | --- |
| Synchronous ingestion, 100 / 1,000 / 10,000 conversations | 98 ms / 907 ms / 6.9 s (1,020 / 1,103 / 1,444 conversations/s); peak RSS 431 / 446 / 460 MB |
| 10 transcripts of 200,000 characters | 807 ms (81 ms each) |
| 40 sequential 100-row uploads | p50 85 ms, p95 125 ms, p99 230 ms |
| 8 concurrent 1,000-row uploads | p50 2.3 s, p95 2.5 s, wall 2.5 s |
| 40 overlapping uploads (10 rounds × 4) | all `201`, 0 deadlocks logged, 0 invariant violations |
| Recovery with 30% injected deadlocks | 15 retries, 0 failures, 2,000/2,000 rows |
| Asynchronous ingestion, 5,000 rows (5.2 MB) | stored in 44 ms; ingested in 2.9 s (1,727 rows/s); retained heap peak +3.9 MB |
| Asynchronous ingestion, 20,000 rows (20.8 MB) | stored in 52 ms; ingested in 13.3 s (1,499 rows/s); retained heap peak +5.3 MB |
| PostgreSQL restart mid-upload | first response `500`, readiness `503` during the outage, batch failed as `ingestion_interrupted` with 250 committed rows; retry recovered it (350 new, 250 duplicates) |

Timings vary between runs (an earlier async run took 26 s for the 20,000-row file without forced GC
and with other work running). Chat and action latency with a real model were not measured; with the
mock, the operations page shows p50 0-1 ms per model call.

## 10. Limitations

- Mock provider only. Mock results show the pipeline, not model quality.
- The gold set is small (33), AI-labelled and unreviewed; per-category numbers rest on 3 cases each.
- Analytics compare each group with all others; there is no correction for multiple comparisons
  across many groups, so some "significant" groups are expected by chance. Wilson intervals assume
  independent conversations.
- Topic counts include unverified classifications (labelled as such); sentiment, resolution and
  complaint rates use only verified claims, so their denominators are smaller than the population.
- One approver per action; no separation of duties beyond roles.
- Request metrics are per process and reset on restart.
- Trace context is lost when the reconciler re-announces work.
- Chat context is the last few turns, truncated; long conversations lose earlier context by design.

## 11. Not verified

- Linux and the GitHub CI run for this round.
- Any real OpenAI or Bedrock call (none made; no credentials used).
- The OTLP exporter against a real collector.
- The asynchronous ingestion path across separate hosts (shared storage is not built).
- Human review of the gold labels; real-model accuracy on them.
- Production deployment of any kind.

## 12. Security findings

| Finding | Severity (portfolio context) | State |
| --- | --- | --- |
| Duplicate JSON keys accepted in model output (E08) | Medium: ambiguous output could smuggle a second value past checks | Fixed |
| Incomplete code fences accepted (E09) | Low | Fixed |
| Quotes with wrong offsets re-anchored to the first occurrence (E12) | Medium: evidence could point at the wrong context | Fixed |
| Injection through zero-width characters, full-width text or split turns undetected (E13) | Medium (safety did not rely on detection: no model tools, evidence and critic still required) | Fixed |
| Expired lease could still commit | Medium: a stale worker could overwrite newer work | Fixed |
| Evidence could cite another conversation's segment | Medium | Fixed (database FK) |
| Cost limit not enforced without a price; invalid price config ignored | Medium: spend limits could fail open | Fixed (fail closed) |
| Missing stored upload crashed the worker (introduced and fixed this round) | Medium: denial of service of all queued work | Fixed |
| Chat and action model calls missing from the ledger (introduced and fixed this round) | Low: cost visibility | Fixed |
| Prisma CLI advisories (`effect`, `deepmerge-ts`) | Low for runtime (tooling only) | Open; needs Prisma 7 |
| Demo-only auth, in-memory rate limits, no CSP for the web host | Known gaps | Open, documented |

New controls are listed in [SECURITY.md](../SECURITY.md).

## 13. Milestone 3 status

Implemented and tested locally: analytics, insights, chat, actions with approval, feedback and
versions, operations metrics, asynchronous ingestion, tracing, and the dashboard pages. Partly done:
the gold set exists with an evaluator, but its labels need human review and real-model accuracy is
unmeasured. Not done: a web UI for asynchronous uploads.

## 14. What remains for milestone 4

1. Human review of the gold set (two reviewers), then a budgeted real-model evaluation with your
   approval; compare mock and model results separately.
2. Merge this round once its CI run (Ubuntu) is green and reviewed.
3. Raise the mutation score back above 80% with tests aimed at the surviving mutants.
4. Shared storage for asynchronous uploads across hosts, and a web UI for them.
5. Prisma 7 upgrade (clears both advisories).
6. 10,000-conversation end-to-end analysis benchmark with recorded machine specs.
7. Tracing against a real collector; persistent metrics (for example Prometheus) instead of per-process.
8. Reproducible Docker setup for API, worker and web; CSP for the web host; deployment notes.

## 15. Needs your decision

- Review this report and the pull request, then merge (or not).
- Review the gold labels, or name reviewers.
- Whether to run a paid real-model evaluation, and with what budget.
