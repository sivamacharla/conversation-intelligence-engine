# Final implementation and QA report

Date: 2026-12-22. Base: commit `ad04d48` (`main`, CI green). Everything described here is in the
working tree and **not committed or pushed**. Independent portfolio project on synthetic data; it is
not affiliated with any company, and no accuracy claim below applies to real conversations.

Machine: Windows 11, 16 GB RAM, Node 24.18.0, pnpm 10.34.10 (Corepack), Docker 29.10.1, PostgreSQL 17,
Redis 7.4. Database tests ran in throwaway `cie_test_*` databases; afterwards only `cie` and
`cie_test` exist. Queue tests used a unique Redis key prefix per run and deleted only those keys.

## 1. Results at a glance

| Check | Result |
| --- | --- |
| Lint, typecheck, build | exit 0 |
| Unit tests | **509 passed**, 0 failed (366 at the milestone 1 gate + 143 new) |
| Integration | API **124 passed**, worker **17 passed** (+1 opt-in test run separately and passed) |
| Browser (Playwright) | **19 passed** |
| Load and resilience | **8 passed** incl. PostgreSQL restart; Redis restart test passed |
| Mock evaluation | all invariants hold; 0 invalid evidence, 0 PII leaks, 0 injected claims accepted |
| Property and fuzz tests | 13 properties plus a reachability check; 200 cases each by default, also run at 3,000 cases each: all pass |
| Targeted mutants (database and worker safeguards) | **7 of 7 killed** |
| Stryker mutation score (agent validators, extraction, critic, loop, sampling) | **80.59%** (436 killed, 4 timeouts, 105 survived, 1 without coverage) |
| Dependency audit | the same 2 Prisma CLI advisories as before; nothing new |

In the final gate run, 2 API integration tests failed because they list the exact committed
migrations and did not include the new milestone 2 migration. They were updated (section 10) and the
suite re-ran green. Nothing else failed.

## 2. Phase A: review findings N01-N13

All 13 were first reproduced with failing tests (26 failing assertions), then fixed.

| Finding | Fix |
| --- | --- |
| N01 aliases of one role ("Customer", "Caller") were different speakers for cross-turn masking | `speakerIdentity`: a recognised role is the identity; numbered speakers stay distinct |
| N02 phone numbers split at irregular positions survived | NANP check with a cue word for irregular grouping |
| N03 unrelated numbers answered to different questions were merged into a card | a piece links only to the next turn, or the same speaker's later turn across at most 2 acknowledgement turns |
| N04-N07 separators and digit forms inside one turn (repeated spaces, spaced dashes, dots, astral digits, invisible characters) | index-mapped Unicode fold (`foldWithMap`) and widened separators |
| N08 a continuation phrase before the rest of a split number | continuation-phrase pattern in cross-turn linking |
| N09 stack-frame injection through an error message | stack trusted only after the exact `name: message` header; frames reduced to function and file name |
| N10 driver messages logged as free text | only a category is logged (`pool_timeout`, `connection_error`, …) |
| N11 invalid dates threw in the UI | `formatDateTime` returns "—"; invalid time zone falls back |
| N12 impossible calendar dates accepted | `dayToIso` checks the UTC components round-trip |
| N13 inconsistent mask spans broke highlighting | spans validated (bounds, type, text); overlaps ignored |

## 3. Phase B: edge cases, privacy, database and frontend

New test files: ingestion (detection, empty input, limits, encodings, JSON structure, roles, time
zones, privacy, linear-time redaction, false-positive guards), observability (log depth, request
IDs), db (file names), API integration (14 tests: shared-prefix identity, extensions, lost response,
crash before the first fingerprint, slow transactions, lease taken mid-transaction, slow client,
reconciler database failure, session expiry, pagination during inserts, re-redaction, migration over
a populated milestone 1 schema, client disconnect), and 7 browser tests (409 then Retry, malformed
counters, lost response, network failure, refresh mid-upload, sign-out during upload, tenant switch
with a request in flight).

Defects found and fixed in this phase:

- **API process crash** when a client disconnected after a complete upload but before the pipeline's
  first read: `PassThrough.destroy(error)` with no `error` listener. The deterministic regression test
  (a 2 s trigger on `ingestion_batches` INSERT) fails on the old route and passes on the fixed one;
  it also fails fast if the child process exits.
- **Email regex** took 6,874 ms on 100,000 letters (backtracking); bounded quantifiers: 32 ms.
- **Flaky reconciler stop**: `stop()` now awaits the run in flight.
- Smaller: whitespace before the first byte broke format sniffing; files with no data rows; segments
  whose speaker and role disagree; logs deeper than the depth limit; request IDs that look like
  personal data; file names truncated inside a grapheme; re-redaction of stored conversations
  (`pnpm db:reredact`, idempotent, keeps content hashes).

Policy documented in tests: `+05:00` offsets are accepted when they match the zone; session expiry
does not stop an upload that started while valid.

## 4. Phase C: performance

Cross-turn masking (one speaker, all-digit turns), before → after:

| Turns | Before | After |
| --- | --- | --- |
| 100 | 16 ms | 7 ms |
| 200 | 80 ms | 10 ms |
| 400 | 601 ms | 10 ms |
| 800 | 4,192 ms | 16 ms |
| 2,000 | did not finish in 60 s | 24 ms |

Dictation shape (digit turns alternating with "ok"): 800 turns 558 → 10 ms; 2,000 turns 7,597 → 16 ms;
10,000 turns 43 ms after.

Ingestion through the real API and PostgreSQL (final gate run; an earlier run of the same test took
10,674 ms for 10,000 conversations, so expect roughly ±20% between runs):

| Scenario | Result |
| --- | --- |
| 100 / 1,000 / 10,000 conversations | 142 ms / 806 ms / **8,451 ms** (1,183 conversations/s, 7,100 segments/s), CPU 5,671 ms, peak RSS 454 MB, event-loop delay p99 28 ms |
| 10 transcripts × 200,000 characters | 919 ms; event-loop p99 96 ms (601 ms before the ingestion loop yielded every 15 ms) |
| 40 sequential 100-row uploads | p50 110 ms, p95 217 ms, p99 221 ms |
| 8 concurrent 1,000-row uploads | p50 2,045 ms, p95/p99 2,140 ms |
| 4.17 MB file | median 7,471 ms (1,339 rows/s) |
| 30% injected deadlocks, 40 uploads | 16 transaction retries, 0 failed uploads, 2,000 of 2,000 rows stored exactly once |
| PostgreSQL restart mid-upload | batch failed as `ingestion_interrupted` with exact counters; retry recovered (250 duplicates, 350 new) |

Analysis (mock provider, no network latency, so this measures overhead only): the evaluation runs
390 conversations (783 mock calls) in about 0.3 s in-process; the worker integration test takes 60
synthetic rows through outbox, Redis and worker to a finished run in about 1.8 s.

## 5. Milestone 1 release gate

Run twice. The first run found the crash and the flaky reconciler test above (both fixed); the second
passed every step: lint, typecheck, 366 unit, 116 integration, 16 browser tests, build, 8 load tests
(audit: the known 2 advisories). Milestone 2 started only after that.

## 6. Milestone 2: what was built

**Providers** (`packages/providers`): one `LlmProvider` interface returning schema-validated output,
usage, latency and request ID. Mock by default (deterministic keyword rules, 12 fault modes). OpenAI
(Chat Completions, JSON-schema response format, `fetch`) and Bedrock (Converse, one forced tool) are
opt-in and were tested only against a local fake server and a fake SDK client. Wrappers: retries
(exponential backoff, full jitter, `Retry-After`, invalid output retried), budgets (worst case held
before each request, corrected after), instrumentation (`llm_calls` metadata, OpenTelemetry spans).
Configuration never falls back silently and never prints a key.

**Agent runtime** (`packages/agents`): typed agent definitions with Zod input and output schemas, a
prompt that keeps instructions and data apart, and a deterministic `review`. The model gets **no
tools**: it returns one JSON object; code does everything else. Agents: discovery (stratified sample by
product, region and month; chunks of 25; deterministic merge), extraction (seven fields, each
`present`, `not_mentioned` or `explicitly_none`, with exact evidence), critic (verdict and reason code
per claim). The generator-critic loop regenerates only failed fields, at most `criticRounds` (0-3)
times; anything still failing is held for review.

**Worker** (`apps/worker`): outbox relay, BullMQ consumer, compare-and-set claims, leases renewed by a
heartbeat, fenced commits that lock the run row first, delayed retries, dead-letter, cancellation,
reconciler (expired leases, lost messages), run budgets enforced in one atomic SQL update across
workers, graceful shutdown, a provider/model check per task, and a Redis-free `drain` for local use.
Design recorded in ADR 0005.

**Database**: migration `20261223000000_analysis` with taxonomy versions, topics, extractions,
evidence spans, topic assignments, LLM call metadata, evaluation results and the outbox; composite
tenant keys everywhere and CHECK constraints for every range.

**API**: `/v1/analysis/*` with permissions `analysis:run` (admin, analyst), `analysis:read` (all
roles), `analysis:admin` (admin). Runs need an `Idempotency-Key`, are rate-limited, and on a paid
provider must state a budget.

**Web**: Analysis page, live run page, topic explorer, and an evidence panel on each conversation;
choosing a quote highlights it in the transcript. Checked by Playwright and by hand in the browser
pane against a throwaway database (screenshots taken; the database was dropped afterwards).

**Evaluation** (`pnpm eval`, `pnpm eval:check`): synthetic data through the real ingestion code, the
whole workflow in mock mode, metrics with numerators and denominators, a fault suite, and a JSON
report. The check fails on any invariant break or if nothing was evaluated.

## 7. AI security and adversarial testing

- **Prompt injection.** Ten hostile inputs (instruction overrides, fake roles, data-marker breaking,
  JSON breaking, links, base64, full-width text, template syntax) stay inside one escaped data block.
  A mock that obeys injected text gets its claims held for review or failed by the critic; no claim
  resting only on injected text was accepted in any test or in the eval fault suite (in that case,
  18 fields across the 6 injected conversations were held or rejected).
- **Fabricated and foreign evidence** is rejected; cross-tenant segment IDs never validate.
- **Model-written text** is redacted and stripped of links before storage.
- **Schema abuse** (oversized values, too many topics, SQL/HTML/path-shaped topic keys, extra keys) is
  refused or stripped.
- **Concurrency**: 10 simultaneous claims of one task → exactly 1 wins; 24 simultaneous budget holds
  against a limit of 5 → exactly 5; 8 racing run creations with one key → 1 run, 1 task, 1 outbox event.
- **Tenancy**: a task tampered to include another tenant's conversations reads and writes none of
  them and reports them as `not_found`.
- **Failure modes**: lease takeover (nothing committed, recovered once), worker crash after claim,
  provider outage (retried after delay), persistent failure (dead-letter, run fails, partial results
  kept), budget exhaustion (exactly the limit sent), cancellation mid-task (results discarded), provider
  mismatch (refused, no calls), lost Redis data (re-announced), Redis down at publish time (event kept),
  Redis restart mid-run (finished, each conversation once), graceful stop (running task finishes).
- **Known limit**: injection detection is a heuristic and misses encoded or paraphrased text (tested
  and documented). Safety does not depend on it, because no model output can cause an action.

## 8. Advanced QA

- **Property tests** (fast-check 5.0.1): card numbers in any common format, formatted SSNs and emails
  never survive redaction; redaction spans are sorted, in bounds and idempotent on arbitrary text; a
  card dictated across turns never survives; accepted evidence is always an exact whole-character
  slice; no data value can break the prompt's data block; stratified sampling sizes and proportions;
  long-conversation fitting; state-machine random walks; every task state can reach a terminal state.
- **Fuzzing**: random bytes as CSV and JSONL, structured JSONL with random types, CSV with quotes,
  newlines, BOMs and control characters. The ingestion pipeline always returns consistent counts or a
  file-level error, never anything else.
- **A defect in my own new tests, caught by lint**: in fast-check 5 `assert` always returns a promise,
  and the first version did not await it, so a failing property would only have produced an unhandled
  rejection. All property tests now await it; a deliberately false property and a broken Luhn check
  both make the tests fail, and the card property asserts it ran every generated case.
- **Targeted mutants** (break one safeguard, run its test, restore): lease fencing, compare-and-set
  claim, budget limit, tenant scope, cancellation check, provider check, retry re-announcement: 7 of 7
  killed.
- **Stryker**: 60.41% at first. The survivors showed real gaps (surrogate boundaries, each injection
  pattern, critic review branches, loop bookkeeping, sampler reproducibility); 32 targeted tests later
  it is 80.59%. Most remaining survivors are prompt-wording strings and equivalent regex variants.

## 9. CI

`ci.yml`: Redis service, worker integration tests, `pnpm eval:check` with the report uploaded, timeout
30 minutes. New `resilience.yml` (manual and weekly: load tests, PostgreSQL and Redis restarts with
named compose containers, long fuzz runs) and `mutation.yml` (manual). CI never holds provider
credentials and runs mock only. None of these have run on GitHub yet.

## 10. Changes to existing tests

Each change follows a deliberate behaviour or schema change; no test was weakened.

| Test | Change | Why |
| --- | --- | --- |
| `ingestion/test/remediation.test.ts` (offsets case) | the agent's turn in between is now a pure "go on", the email moved into the customer turn | N03 policy: numbers are joined only across acknowledgement turns |
| `observability/test/safe-error.test.ts` | asserts message categories instead of text | N10: driver text is never logged |
| `api/test/integration/conversations-state.test.ts` | migration list gained `20261222000000_received_fingerprint` (earlier) and `20261223000000_analysis` | new migrations; the list is still exact |
| `api/test/unit/config.test.ts` | rate-limit object includes `analysisRunsPerMin`; added provider assertions | new setting; every default still asserted |
| `api/test/integration/helpers.ts` | test app sets `RATE_LIMIT_ANALYSIS_RUNS_PER_MIN` high, like the other limits | the new limit (10/min) throttled tests; a dedicated test checks the limit |
| `api/test/integration/phase-b.test.ts` (this round's own test) | migration count → the committed migration list; checks the new tables after upgrade | it hard-coded 5 migrations |

## 11. Not done, limits and risks

- Not done from milestone 2: large-batch ingestion in the worker; API and queue tracing, OpenTelemetry
  SDK and exporter; pgvector embeddings.
- OpenAI and Bedrock adapters are unverified against the live services. A paid evaluation needs your
  approval and a budget.
- The mock's scores say nothing about model quality. Urgency (51.7%) and product (34.2%) show where the
  mock's rules cannot recover labels that are not in the text.
- "Emerging" is a simple doubling rule and is noisy on small runs.
- Replay of dead-lettered tasks works only while their run is still running.
- The worker imports the AWS SDK's Bedrock client at startup even in mock mode (its credential-provider
  code loads only when Bedrock is used); a lazy import would trim startup.
- Two high advisories remain in Prisma CLI tooling until the Prisma 7 upgrade.

## 12. Needs your decision

- Commit this round (suggested split: phase A-C fixes and tests; milestone 2; QA and CI; docs) and push
  to the private repository, then watch CI, including the new Redis and eval steps.
- Whether to run the resilience and mutation workflows on GitHub.
- Whether to authorise a small paid evaluation (provider, model and budget) to measure real accuracy.
