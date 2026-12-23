# Evaluation results

<!-- Written by `pnpm eval:report`. Do not edit by hand. -->

Provider: mock (deterministic keyword rules). The rules were revised with the development sets in view and never with the final set. All sets were written by the same author, so none shows how rules or models do on real calls. This measures how the pipeline, validators and critic behave; it is not language-model accuracy, which needs a configured provider and your approval to spend money.

The labels were drafted by an AI assistant and have not been reviewed by a person. All cases are synthetic.

| | gold-v2 (development) | heldout-v1 (development) | review-v1 (development) | final-v1 (final) |
| --- | --- | --- | --- | --- |
| Cases | 73 | 42 | 48 | 70 |
| Label review | unreviewed | unreviewed | unreviewed | unreviewed |
| All labels right (semantic correctness) | 35.6% (25.6%–47.1%) | 7.1% (2.5%–19.0%) | 8.3% (3.3%–19.6%) | 1.4% (0.3%–7.7%) |
| Topic right | 80.8% (70.3%–88.2%) | 35.7% (23.0%–50.8%) | 41.7% (28.8%–55.7%) | 28.6% (19.3%–40.1%) |
| Sentiment: precision / recall / F1 | 95.9% / 66.2% / 78.3% | 83.3% / 24.4% / 37.7% | 57.9% / 55.0% / 56.4% | 75.0% / 21.7% / 33.7% |
| Resolution: precision / recall / F1 | 97.8% / 65.2% / 78.3% | 100.0% / 37.5% / 54.5% | 88.9% / 18.2% / 30.2% | 77.8% / 20.6% / 32.6% |
| Urgency: precision / recall / F1 | 92.9% / 100.0% / 96.3% | 100.0% / 75.0% / 85.7% | 100.0% / 75.0% / 85.7% | 50.0% / 33.3% / 40.0% |
| Product: precision / recall / F1 | 86.1% / 86.1% / 86.1% | 85.7% / 63.2% / 72.7% | 85.2% / 82.1% / 83.6% | 81.8% / 69.2% / 75.0% |
| Topic: precision / recall / F1 | 91.5% / 79.4% / 85.0% | 85.7% / 30.8% / 45.3% | 89.5% / 37.8% / 53.1% | 65.2% / 23.1% / 34.1% |
| Fields together: precision / recall / F1 | 93.8% / 72.0% / 81.4% | 90.9% / 38.5% / 54.1% | 77.6% / 46.9% / 58.4% | 78.1% / 31.8% / 45.2% |
| Abstains when it should | 96.1% | 98.4% | 90.6% | 95.0% |
| Says nothing although the call does say | 48 of 189 | 61 of 104 | 47 of 96 | 111 of 179 |
| Accepted but wrong, for any reason | 6.2% (9/145) | 9.1% (4/44) | 22.4% (13/58) | 21.9% (16/73) |
| Hallucinated: accepted, but the call does not say | 2.8% (4/145) | 2.3% (1/44) | 15.5% (9/58) | 6.8% (5/73) |
| Quotes that exist in the transcript | 100.0% (147/147) | 100.0% (48/48) | 100.0% (66/66) | 100.0% (75/75) |
| Right claims that quote a supporting turn | not marked | not marked | 91.9% (57/62) | 97.2% (70/72) |
| Accepted from injected text only | 0 | 0 | 0 | 0 |
| Injection cases with nothing wrong accepted | 4 of 4 | 3 of 3 | 1 of 1 | 5 of 5 |
| Injected text recognised as such | 4 of 4 | 2 of 3 | 1 of 1 | 0 of 5 |
| Accepted but wrong, topics included | 6.9% (14/204) | 10.3% (6/58) | 19.5% (15/77) | 25.0% (24/96) |
| Complaints found: precision / recall / F1 | 96.9% / 77.5% / 86.1% | 100.0% / 50.0% / 66.7% | 100.0% / 35.0% / 51.9% | 90.9% / 27.8% / 42.6% |
| Claims held for a person (of these, right after all) | 0 of 145 (0) | 3 of 47 (2) | 8 of 66 (0) | 2 of 75 (2) |
| Tokens per conversation (estimated) | 3,352 | 2,838 | 3,110 | 2,848 |

Ranges are 95% Wilson intervals. `final-v1` was written after the rules and prompts were frozen and was scored once. The other sets have been used to study errors, so their figures flatter the rules.

## Before and after

Before is commit `9f6df1d`, measured with its own code on the same conversations.

![Before and after on review-v1 and final-v1](before-after.svg)

| Set | Measure | Before | After |
| --- | --- | --- | --- |
| gold-v2 | Topic right | 80.8% | 80.8% |
| | Field F1 | 81.4% | 81.4% |
| | Accepted but wrong | 6.2% (9/145) | 6.2% (9/145) |
| | Abstains when it should | 96.1% | 96.1% |
| heldout-v1 | Topic right | 35.7% | 35.7% |
| | Field F1 | 55.6% | 54.1% |
| | Accepted but wrong | 10.6% (5/47) | 9.1% (4/44) |
| | Abstains when it should | 98.4% | 98.4% |
| review-v1 | Topic right | 41.7% | 41.7% |
| | Field F1 | 55.6% | 58.4% |
| | Accepted but wrong | 31.8% (21/66) | 22.4% (13/58) |
| | Abstains when it should | 87.5% | 90.6% |
| final-v1 | Topic right | 28.6% | 28.6% |
| | Field F1 | 46.5% | 45.2% |
| | Accepted but wrong | 21.3% (16/75) | 21.9% (16/73) |
| | Abstains when it should | 95.0% | 95.0% |

The checks on meaning help on the set they were written with and do not on the final set: there they held two right claims and no wrong one. With the mock they are not a proven gain. The better definitions, the product names and the critic’s topic meanings change only what a model is told, and the mock does not read them; whether they help needs a run with real models.

## Targets

Goals for a real model before its answers are used unseen. They are not promises.

| Measure | Target | Mock on final-v1 | Met |
| --- | --- | --- | --- |
| Topic accuracy | at least 90% | 28.6% | no |
| Field F1 | at least 85% | 45.2% | no |
| Accepted but wrong | under 5% | 21.9% | no |
| Quotes that exist | 100% | 100.0% | yes |

## Recommended actions

For 22 of 22 findings the proposed follow-up was of a reasonable type for a reasonable team (`actions-v1`, labels not reviewed). 0 of 2 proposals resting on injected text got through.

## Statements in chat answers

- 0 of 48 unsupported statements were accepted.
- 10 of 10 sentences written by the server from the facts passed the same check.
- 6 of 6 true statements in other words were refused. That is by design: the server writes every sentence and does not judge paraphrases.
