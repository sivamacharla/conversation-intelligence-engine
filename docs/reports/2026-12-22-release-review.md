# Release review: last edge cases, privacy under load, evaluation

Reviewed commit: `525eaa7` (`main`, milestone 4 merged). The changes described here are on the branch
`release-hardening`. No new features; two small tools for evaluation were added because the review asked for them.
All data is synthetic. No paid service was called, and nothing was deployed.

**Read this first**

- 99 of the 117 new test cases failed on the reviewed commit. All pass now.
- The most serious findings were about deletion: a customer's words could survive or come back when other work
  was running at the same moment.
- One figure in earlier reports had the wrong name. "Accepted but wrong: 2.1%" counted only invented values. With
  wrong ones it is **10.6%** on the held-out set.
- The model in all measurements is a set of keyword rules. **How a language model would do is unknown.**

## 1. The reviewed commit

CI on Ubuntu had passed on `525eaa7` (run 51165160076): 852 unit, 300 integration (1 skipped) and 31 browser tests, the
evaluation checks, the build, and the production containers with their smoke test and faults. The dependency
audit step reported 2 high advisories and is not allowed to fail the run.

## 2. The ten edge cases

"Defect" means wrong results or a limit that did not hold. "Latent" means the same, but nothing in the app could reach
it: another check stood in front. "Validation" means the old behaviour was on purpose or harmless, and stricter is better.

| | Before | Kind | Now |
| --- | --- | --- | --- |
| N401 WAV: wrong RIFF length | Accepted. Only the audio chunk was measured, so the duration was right, but bytes outside the RIFF chunk would have been sent to a transcription service unseen | Validation | Refused unless it is the length of the file |
| N402 WAV: byte rate contradicts the sample rate | Accepted. An 8 kHz recording labelled 48 kHz was measured, checked against the limits and priced as if it were six times shorter | **Defect** | Refused |
| N403 WAV: last sample incomplete | Accepted; the rest was rounded away on purpose | Validation | Refused: the file was cut off |
| N404 MP3: last frame incomplete | Accepted, although a WAV cut off the same way was refused. The end of the call was silently missing | **Defect** | Refused |
| N405 Call uses more than was reserved | Charged in full, and the next call refused: correct. But the reservation left out the output schema and counted ids as words, so it was too low as a rule, and an absurd count overflowed the run's counters | **Defect** in the estimate | The whole request is counted, densely; absurd counts are charged at 50 million tokens |
| N406 Budget without one of its limits | No limit at all: every comparison with nothing is false | Latent | Refused, as is an unknown limit name |
| N407 Price multiplies to infinity | `Infinity`, and `NaN` in the totals after the call ended | Latent (configuration caps prices) | Cost is "unknown": refused where a limit applies |
| N408 HTTP 500 without usage | Free, by an earlier decision | Policy changed | Charged at the worst case, like a timeout. Only answers that say the model did not run are free: 400, 401, 403, 404, 413, 422, 429 |
| N409 Facts that contradict themselves | A sentence was written from them, and the checker accepted it | Validation (our SQL never produces such facts) | Percentage, interval and trend are recomputed from the counts; no sentence without agreement |
| N410 Sample size 2.5, -1, NaN, infinite | 3 items, none, none reported as "NaN", all | Latent (the API accepts 5 to 200) | Refused |

## 3. Privacy and reliability

| | What happened on `525eaa7` | Now |
| --- | --- | --- |
| P401 Deletion during analysis | One deleted conversation failed the whole task on a foreign key. The retry paid for the other nine again, and the run ended as "failed" | The deleted one is left out; the run succeeds and says how many were deleted |
| P402 Deletion while an answer is written | The answer was saved with the deleted quote | The answer is refused, or the deletion removes it |
| P403 Deletion while an insight is written | The same | The same |
| P404 Feedback about a deleted conversation | Corrections and notes stayed, in people's own words | Deleted, or cleared where the rated output stays |
| P405 Quotes in proposed actions | A model could copy a customer's words into a ticket, where no deletion would find them. The mock never does | Refused from seven words in a row, and the text is not stored |
| P406 Several people delete an organization; workers keep writing | One succeeded, the others got a 500. With writers active the deletion itself failed | Done once; the others get 404; nothing is left |
| P407 Crash between commit and removing the file | The raw recording or transcript stayed on disk for good, even after the organization was deleted | Workers find and remove it |
| P408 Late work after a deletion | A recording whose worker had died was transcribed, **paid for** and stored again. A resumed upload stored the deleted conversation again | Left out, with a reason; no second payment |
| P409 Stale upload worker | Could reopen or fail a job that another worker had finished, and delete the file under it. A file that could not be removed turned a finished upload into a failed one | Every write checks the attempt number |
| P410 Storage away for a moment | Counted as "file lost": the job failed at once and gave the file up. Uploading answered 500 | The job waits up to an hour; uploading answers 503 |
| P411 Call reports after its reservation expired | Ignored, so a call that cost more than assumed was never charged for it. Transcriptions may run longer than the 15 minutes | Corrected once, up or down |
| P412 "Highest rate" with more than ten groups | The highest among the ten largest groups, presented as the highest. With 25 products the answer was wrong | Both ends of the ranking are kept, with the true number of groups |
| P413 Long recordings | More than 2,000 turns: refused **after** paying. An answer of any size was read into memory | 20,000 turns; 32 MB at most |
| P414 Overlapping speakers | Every pair compared: 2.2 s for 20,000 turns, during which the worker could not renew its lease | Two passes, a few milliseconds; checked against the pair-by-pair definition with random turns |

The races (P402, P403) are tested with the bad order forced by a query hook, so the tests do not depend on luck.

**Object storage** does not exist in this project. What was tested is the shared folder it has.

## 4. Found along the way

- **A metric with the wrong name** (see the top). Reports, the Quality page and the talking points are corrected.
- **Two critical advisories in the test runner** that earlier reports missed, because they looked at production
  dependencies only.
- **The cost estimate for real models was too low.** It assumed 8 calls per case at most; it can be 24. The spending cap would have
  held, but the announced maximum was wrong.
- The Bedrock adapter dropped the reported usage of answers that failed validation.
- The benchmark divided by 1,000 conversations when 975 had been analysed.
- The upload page said recordings were "planned for milestone 4", and showed codes instead of reasons for failed recordings.
- `docs/API.md` promised that a damaged recording is refused with 422 at once. The worker does that check, later.

Precautions without a reproduced failure: deletions are retried if PostgreSQL stops one of two that clear the same
rows, and a recording refused because its conversation was deleted loses its file name and external id.

## 5. Evaluation

**No rule or prompt was changed.** The checksums of the rule files are the same as before milestone 4's held-out
run. The held-out set was scored again only to fill in the corrected rows; its figures did not move.

**A third set, `review-v1`:** 48 calls, longer and more ordinary than the older ones, written without looking at the rules.
Each label names the turns that support it. It is meant for two people to label from blind sheets
([how](../../fixtures/gold/README.md#two-people-blind)). **Until they have, its labels are an AI's opinion**, like
those of the other sets.

Mock rules, not a language model:

| | Development (73) | Held-out (42) | For review (48) |
| --- | --- | --- | --- |
| All labels right | 35.6% | 7.1% | 8.3% |
| Topic right | 80.8% | 35.7% | 41.7% |
| Fields: precision / recall / F1 | 93.8 / 72.0 / 81.4% | 89.4 / 40.4 / 55.6% | 68.2 / 46.9 / 55.6% |
| Accepted but wrong | 6.2% (9/145) | 10.6% (5/47) | **31.8% (21/66)** |
| of those, invented | 4 | 1 | 12 |
| Abstains when it should | 96.1% | 98.4% | 87.5% |
| Quotes that exist | 100% | 100% | 100% |
| Right claims quoting a supporting turn | not marked | not marked | 91.9% (57/62) |

The last set shows what short, pointed cases hid: on ordinary calls the rules accept wrong values, and their critic,
which is made of the same kind of rules, does not catch them. An exact quote proves that something was said, not that it was
understood.

**The harness for real models** was only run against fakes. New in it:

- One case without a usable answer counts as wrong and no longer ends the run and loses what was paid. Wrong
  credentials or an unknown model stop it after one call.
- Answers are kept, so a run that stops is continued and nothing is paid for twice.
- `--limit 8` for a first look; an estimate of the usual and of the highest possible cost, from the real requests.
- Tokens as the provider reports them, apart from estimated ones, per step; latency per call and per case; how
  often a call used more than was reserved for it.

At assumed prices of $1 and $4 per million tokens (an example, not a quote), all 48 cases of `review-v1` would cost
about $0.81 and never more than $15.96; the first 8, about $0.14.

## 6. Security and production

| Asked for | Result |
| --- | --- |
| Dependency advisories | `pnpm audit:deps` finds nothing (2 high before). Narrow overrides replaced the two packages the Prisma tool pins. Including development tools: 3 left (2 moderate, 1 low); before, 14, two of them critical. The test runner moved from Vitest 3 to 4 for that; no test had to change for it, one configuration line did. The audit step in CI now fails the run; it used to report only |
| Latest Ubuntu CI | Passed on `525eaa7`. **Not run on the changes described here**: that needs a push |
| Production stack from a clean environment | A copy of the repository's files only, new secrets and certificate, no volumes, images built without cache: 34 of 34 checks |
| Backup and restore | Restored into a new database with identical content; the restricted role can use it; overwriting is refused |
| PostgreSQL, Redis and worker restarts | A run finished without repeats after a killed worker and restarts of both, in containers; also `redis-restart.test.ts` and `CIE_DB_RESTART_TEST=1` |
| Tenant isolation | In containers: another organization's administrator gets 404 for a conversation, its deletion, both kinds of jobs and a chat. In tests: `tenancy-auth`, and the new deletion markers |
| Distributed rate limits | In containers: two API processes behind nginx let 20 of 60 sign-ins through together |
| Authentication and authorization | In containers: single-use invitation, cookie attributes, cross-site refusal, a viewer refused deletion, export and members. In tests: `accounts`, `tenancy-auth` |
| Deletion and retention | Section 3; in containers: a deleted conversation and the stored answer that quoted it are gone |
| Budgets and limits | N405-N408 and P411, in memory and on PostgreSQL |

Image scan (grype 0.124.0): no critical finding, no npm package, nothing with a fix. `api`, `worker` and `migrate` have 10 high
findings in Debian's own libraries, `web` none.

## 7. Commands

Machine: Windows 11 Home (10.0.26300), Intel Core i7-1355U (12 threads), 16 GB, Node 24.18.0, pnpm 10.34.10; PostgreSQL 17 and
Redis 7.4 in Docker (8 GB).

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
| `pnpm benchmark:mock --repeat 100 --plans` at 1,000, 10,000 and 100,000 | 0 | [BENCHMARKS.md](../BENCHMARKS.md) |

The new cases, on the reviewed commit and now:

| File | Cases | Failed on `525eaa7` | Now |
| --- | --- | --- | --- |
| `packages/transcription/test/n-cases.test.ts` | 32 | 26 | all pass |
| `packages/providers/test/n-cases.test.ts` | 17 | 13 | all pass |
| `packages/agents/test/n-cases.test.ts` | 37 | 34 | all pass |
| `apps/api/test/integration/release-cases.test.ts` | 17 | 14 | all pass |
| `apps/worker/test/integration/release-cases.test.ts` | 14 | 12 | all pass |
| **Together** | **117** | **99** | **all pass** |

Three existing tests were changed because they asserted the old rule of N408, one because it asserted the old rule of P411,
one because it pinned the outdated text about recordings, and one lists all migrations. Two fixtures described trends whose
interval did not belong to their numbers; they are now computed. The comparison test follows the new, higher cost estimate. No test was removed, skipped or loosened.

**What went wrong on the way.** The first mutation run was distorted by the laptop going to sleep twice: 16 mutants counted
as caught only because time ran out. They and their files were run again; 3 of the 16 had really survived. The fuzz run
first hit the 5-second limit of three tests with 11 suites running at once; it passed with a longer limit. My first
version of the bulk update in P413 used a reserved SQL word, and the new tests caught it.

## 8. Mutation testing

Stryker on `packages/agents`: change the code in small ways and see whether a test notices.

| | Milestone 4 | Now |
| --- | --- | --- |
| All seven files | 93.02% | **93.32%** (1,188 of 1,273) |
| The answer writer (`statements.ts`), which this review changed most | 97.81% | 98.41% |
| The five files measured since milestone 2 | 90.51% | 90.53% |

Survivors in the changed code were read. Three were checks that could have been removed without a test noticing; they have
tests now. The others are texts of prompts and errors, or change nothing a caller can see.

## 9. Benchmark

**Synthetic data and a model that answers instantly. This is not the speed of a language model, and not customer traffic.**

| | 1,000 | 10,000 | 100,000 |
| --- | --- | --- | --- |
| Conversations stored | 975 | 9,750 | 97,500 |
| **Conversations analysed** | **975** | **5,000** | **5,000** |
| Rows ingested per second | 537 | 396 | 547 |
| Analysed per second | 67 | 56 | 110 |
| Failed tasks | 0 | 0 | 0 |

Of the 97,500 conversations stored in the largest run, **5,000 were analysed**. The other 92,500 were only stored and searched.

## 10. Results by category

**Passed.** Every command above with exit 0; N401-N410; P401-P414.

**Failed.** Nothing at the end. Section 7 says what failed on the way.

**Skipped.** The test that restarts Redis, in the plain run; it ran separately. 1,000,000 conversations.

**Blocked, waiting for the owner.**

- Two people to label `review-v1`.
- A real model or transcription service: a provider, a key and a spending limit.
- CI on Ubuntu for these changes: a push.
- Any deployment.

**Not implemented.** Object storage; single sign-on, second factor, password reset; masking of names and addresses; alerts; scheduled
backups; repeating deletions automatically after a restore; tested downgrades.

**Not independently verified.**

- The same AI assistant wrote the code, the tests, the evaluation cases, their labels and this report. Nobody has checked any of it.
- "0 of 48 unsupported statements accepted": statements and checker have the same author.
- The paid adapters have only talked to fakes. How many tokens a real provider counts was not compared with the new reservation.
- `deepmerge-ts` 8 is a version the Prisma 6 tool does not officially support. Generating, migrating and all tests work with it.

## 11. Remaining limits

- A spending limit can be passed by the amount calls in flight use beyond their reservation. The next call is refused.
- Repeated server errors now use up a budget although they may have cost nothing. That is the safe side of an unknown.
- A deletion does not find what people typed themselves: questions, chat titles, decision notes. It does not reach older backups.
- The 30-day marker stops earlier work from restoring a conversation, not a person who uploads it again.
- An MP3 cut exactly between two frames cannot be told from a complete one.
- A real recorder may write a wrong RIFF length in an otherwise good file. Such a file is refused now and has to be exported again.
