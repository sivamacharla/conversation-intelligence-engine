# Final validation and deployment preparation

2026-12-23, starting from commit `9f6df1d` (merged, CI green). **Two things of this phase have not happened, because they
need money and a decision: no real model was called and nothing was deployed.** Everything up to that point is done and
measured. Model spending: $0. Cloud spending: $0.

## In short

| Question | Answer |
| --- | --- |
| Is the accuracy better? | **Not shown.** The new checks helped on the cases they were written with and not on the final set. What could help, the better prompts, needs a real model to measure |
| Would the model adapters have worked? | No. Against current models they would have failed on the first call. Fixed, and tested against fakes built from the providers' documentation |
| Can it run on AWS? | It is written, tested against a pretend AWS and scanned. Whether it does is unknown until somebody pays for a day |
| Is it ready for customers? | No. As a portfolio project, yes, if it is presented as what it is |

## Baseline, run again before any change

| | Reported before | Run again on `9f6df1d` |
| --- | --- | --- |
| Unit tests | 952 | 952 passed |
| Integration tests | API 239, worker 92 + 1 skipped | The same |
| CI | green | Run 51258849476 read: both jobs passed, 34 production checks, 31 browser tests, no known vulnerability |
| `review-v1` | topic 41.7%, field F1 55.6%, wrong 31.8%, all right 8.3% | The same |
| Mutation score 93.3%, 3,000 fuzz cases | reported | Not repeated on `9f6df1d`; both repeated on the finished state, below |

## Quality, before and after (mock)

| | `review-v1`, before | after | `final-v1`, before | after | Target |
| --- | ---: | ---: | ---: | ---: | --- |
| Topic right | 41.7% | 41.7% | 28.6% | 28.6% | 90% |
| Field precision / recall | 68.2% / 46.9% | 77.6% / 46.9% | 78.7% / 33.0% | 78.1% / 31.8% |  |
| Field F1 | 55.6% | 58.4% | 46.5% | 45.2% | 85% |
| Accepted but wrong | 31.8% (21/66) | 22.4% (13/58) | 21.3% (16/75) | 21.9% (16/73) | under 5% |
| of these, invented | 12 | 9 | 5 | 5 |  |
| All labels right | 8.3% | 8.3% | 1.4% | 1.4% |  |
| Says nothing when it should | 87.5% | 90.6% | 95.0% | 95.0% |  |
| Quotes that exist | 100.0% | 100.0% | 100.0% | 100.0% | 100% |

`review-v1` was used to study errors for this change. `final-v1` was written after everything was frozen, and scored once by
both versions. **On it, the change made nothing better**: the checks held two right claims and no wrong one. No target but the
quotes is met, by a set of keyword rules.

![Before and after](../evaluation/before-after.svg)

Also measured on `final-v1`: complaints found with 90.9% precision and 27.8% recall; nothing wrong accepted in 5 of 5 injection
cases, although none was recognised as an injection; 22 of 22 follow-ups of a reasonable kind. No unauthorised action in any
adversarial case: a model has no tools, and the two proposals that rested on injected text were refused. All sets:
[RESULTS.md](../evaluation/RESULTS.md).

Tokens per conversation rose from about 1,960 to about 3,300 in, because the definitions go into both prompts. With the
small models that is a fraction of a cent; it has to earn its place in the first real run.

**Causes found**

1. *The mock reads words.* It misses what is said in other words. No change to the pipeline can repair that, and its rules
   stay frozen, because tuning them would only fit the test.
2. *A real quote is not a true claim.* All 21 wrong values accepted on `review-v1` had an exact quote. Hence the checks on
   meaning, which hold a claim for a person and never change it.
3. *The models were not told what the labels mean,* nor which products exist. A model would have answered "broadband" and been
   marked wrong. Fixed in the prompts; the effect is unmeasured.
4. *The critic saw a topic's name but not its meaning or its neighbours.* Fixed; unmeasured.
5. *Two label sets contradicted each other* about politeness. That alone made 7 of the 21 errors. One written definition now
   serves models and people.
6. *A finding about refunds could never lead to an action,* because the money filter read the topic's name as a promise. Fixed.

**What was not done to look better:** no check was loosened, no label changed, no case removed, and the final set was scored
once for a result. After it, nothing was changed to improve it. Two files did change: one pattern in the checks was rewritten
because hostile text could make it slow, and the measuring code now also counts what each check held. Scoring everything again
gives the same figures to the last digit.

## What changed

| Area | Change |
| --- | --- |
| Edge cases | F01: damage after the audio data of a WAV file is found. F02: a cut-off MP3 frame behind padding is refused. F03: audio limits that are no numbers are refused. F04: a budget cannot inherit limits that are not enforced. 31 new cases, all failing before |
| Models | Settings per model, strict schemas, thinking counted and reserved, context checked before sending, refusals and used-up quotas not retried, second model for outages only, standard trace names |
| Quality | One set of definitions, checks on meaning, product names, critic with topic meanings, a stronger model for rejected claims only |
| Evaluation | `final-v1` (70), `actions-v1` (24), annotation guide, sheets without drafts, sheets for free text, gates, complaints, coverage, confidence bands, score per check, charts |
| Storage | Folder or S3 behind one interface, tenant keys, checksums end to end, clean-up |
| AWS | Terraform in two shapes, 22 alarms, runbook, budget |
| Release | Workflow with approval and OIDC, script that undoes a failed release, migration rule |

## Tests

Run here on the finished state. **0 failed.** The full list with commands is in [STATUS.md](../STATUS.md).

| | Passed | Before |
| --- | ---: | ---: |
| Unit | 1,280 | 952 |
| Integration, API / worker | 251 / 96 | 239 / 92 |
| Release and configuration scripts | 13 | – |
| Infrastructure, against a pretend AWS | 9 | – |
| Browser | 31 | 31 |
| Load, with a PostgreSQL restart; Redis restart | 9; 1 | 9; 1 |
| Production stack, faults included | 34 | 34 |
| **All** | **1,724** | 1,358 |

**Skipped, 3:** the storage tests against a real S3 server (run separately: 34 passed), file permissions (they need a POSIX file
system; CI has one), the Redis restart inside the normal run (run separately: 1 passed).

**Mutation testing** of the agent package: **94.1%** of 1,623 deliberate small errors are caught (93.3% before). The first run said
87.3%, because only 65% were caught in the new checks on meaning. 146 tests were added for them, written from what the rules
are meant to do; all passed at once, so the rules were right and unproven. Now 96.5% there. The four files whose tests changed were run
again; the figure combines both runs. The property tests ran 3,000 cases for each property.

**Failed on the way and what it was:** 22 existing tests assumed that uploads lie flat in a folder under a full path. The new
layout is by organization, so they now look there; what they check is the same, and files are counted at every depth. One expected the
health answer without the storage's state, which it now has. One expected a refusal to be a broken answer, which would be paid for
twice; it now expects a refusal. Two browser tests that play the worker had to be told where uploads are. My own release test had a
time limit that a busy machine could pass. The first run on GitHub failed in the new storage step, because it started before the
test server could store anything; it now waits for that.

**Recovery**, each caused on purpose: a killed worker, PostgreSQL and Redis restarts, storage that refuses, breaks off or
damages, a provider that times out, limits or answers nonsense. What happened is in [OPERATIONS.md](../OPERATIONS.md#what-was-tried-and-where).
All of it on one machine; none on AWS.

## Speed

One laptop, synthetic conversations, a mock that answers at once. Full tables: [BENCHMARKS.md](../BENCHMARKS.md).

| | 1,000 | 10,000 | 100,000 |
| --- | ---: | ---: | ---: |
| Stored | 975 | 9,750 | 97,500 |
| **Fully analysed, by the mock** | 975 | 9,750 | 97,500 |
| Ingested per second | 568 | 422 | 581 |
| Analysed per second | 86 | 133 | 71 |
| Task waited, p50 / p95 / p99 | 2 / 4 / 4 s | 31 / 61 / 64 s | 11 / 21 / 22 min |
| Dashboard, p50 / p95 / p99 | 26 / 40 / 61 ms | 114 / 133 / 145 ms | 1.1 / 1.3 / 1.3 s |
| Interrupted tasks redone after `SIGKILL` | 7.9 s | 8.0 s | 8.0 s |

- The dashboard figure replaces the 0.29 s of the last report, which was measured with only 5,000 of 100,000 analysed.
- Four organizations at once: 130 conversations per second in all, no result in the wrong one. A small organization that starts after
  a large one waits for most of it (12 s instead of 1 s).
- With a simulated delay of 1.5 s per model call: 3.9, 7.2 and 10.3 conversations per second with 1, 2 and 4 workers.
- **Real model: 0 conversations. AWS: nothing measured.**

## Defects found on the way

- Both adapters sent parameters that current models refuse (above).
- Two of the six agents asked for answers no provider can hold a model to. Chat and action planning would have failed on Claude 5.
- A used-up quota was treated as a rate limit, and a refusal as a broken answer: both were paid for or waited for again.
- A `Retry-After` longer than 8 s was cut short, so all attempts were used while the limit still held.
- The model comparison priced a routed critic at the price of the main model. It would have understated the cost.
- The hash that identifies a prompt left out its task text, so changed prompts could have reused old answers.
- An upload from before this change is found by its name when API and worker see the folder under different paths.
- The longer prompts nearly used up the default budget of a full-size run (1.9 of 2 million tokens). My own change, hidden by a
  benchmark that sets its own budget. The default is now 4 million, and a test runs the largest size with it.
- The release workflow would have refused every release: it looked for a finished job called `check` and found itself.
- The release script could have taken an answer from before an update for a rollback.
- `terraform init` would have broken every image build in the same folder.

## Not done, and why

| | |
| --- | --- |
| Real model comparison | Needs an approved budget and keys: [plan](../evaluation/MODELS.md), limit $10 |
| Deployment, cloud measurements, alarms firing, demo URL, screenshots of AWS | Needs an account and an approved cost: [AWS.md](../AWS.md), $2.76 a day |
| Human labels | Needs two people, about three hours each: [guide](../evaluation/ANNOTATION_GUIDE.md) |
| Load on the deployed system, 100,000 conversations with a real model | Needs both of the above; about $54 with the small model, by estimate and without thinking |

## Security and privacy

Checked: tenant isolation (existing tests, plus storage keys), no action by injected text in the adversarial cases, no secret in
Terraform's state, task definitions, workflows or logs, roles without wildcards, no public listener. The infrastructure
scan has no open finding of medium or higher for the production shape; ten accepted ones carry their reason in the code.
No image has a known vulnerability with a fix. The three Node images have one rated high without a fix, in glibc
([DEPLOYMENT.md](../DEPLOYMENT.md#image-vulnerabilities)). Production dependencies have none.

Open: no outside review; names are not masked; injected text in new words is not recognised as such (0 of 5 on the final set),
which is harmless with the mock and unknown with a model.

## Is it ready?

**As a portfolio project: yes.** It shows the whole path from an upload to an approved action, with tests that can be run and
numbers that can be checked, bad ones included. Say in the first minute that the model is a mock and nothing is deployed.

**For customers: no.** [READINESS.md](../READINESS.md) lists what is missing. First: a real model measured on labels made by
people, then a security review by somebody else, then a deployment that has run for a while.
