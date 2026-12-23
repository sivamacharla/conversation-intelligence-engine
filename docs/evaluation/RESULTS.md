# Evaluation results

<!-- Written by `pnpm eval:report`. Do not edit by hand. -->

Provider: mock (deterministic keyword rules). The rules were revised with the development set in view and never with the held-out set; both sets were written by the same author, so neither shows how rules or models do on real calls. This measures how the pipeline, validators and critic behave; it is not language-model accuracy, which needs a configured provider and your approval to spend money.

The labels were drafted by an AI assistant and have not been reviewed by a person. All cases are synthetic.

| | gold-v1 (development) | gold-v2 (development) | heldout-v1 (held-out) | review-v1 (for-review) |
| --- | --- | --- | --- | --- |
| Cases | 33 | 73 | 42 | 48 |
| Label review | unreviewed | unreviewed | unreviewed | unreviewed |
| All labels right (semantic correctness) | 30.3% (17.4%–47.3%) | 35.6% (25.6%–47.1%) | 7.1% (2.5%–19.0%) | 8.3% (3.3%–19.6%) |
| Topic right | 84.8% (69.1%–93.3%) | 80.8% (70.3%–88.2%) | 35.7% (23.0%–50.8%) | 41.7% (28.8%–55.7%) |
| Sentiment: precision / recall / F1 | 90.5% / 61.3% / 73.1% | 95.9% / 66.2% / 78.3% | 78.6% / 26.8% / 40.0% | 52.4% / 55.0% / 53.7% |
| Resolution: precision / recall / F1 | 100.0% / 54.8% / 70.8% | 97.8% / 65.2% / 78.3% | 100.0% / 40.0% / 57.1% | 66.7% / 18.2% / 28.6% |
| Urgency: precision / recall / F1 | 85.7% / 100.0% / 92.3% | 92.9% / 100.0% / 96.3% | 100.0% / 75.0% / 85.7% | 50.0% / 75.0% / 60.0% |
| Product: precision / recall / F1 | 85.0% / 89.5% / 87.2% | 86.1% / 86.1% / 86.1% | 85.7% / 63.2% / 72.7% | 85.2% / 82.1% / 83.6% |
| Topic: precision / recall / F1 | 86.2% / 83.3% / 84.7% | 91.5% / 79.4% / 85.0% | 85.7% / 30.8% / 45.3% | 89.5% / 37.8% / 53.1% |
| Fields together: precision / recall / F1 | 90.8% / 67.8% / 77.6% | 93.8% / 72.0% / 81.4% | 89.4% / 40.4% / 55.6% | 68.2% / 46.9% / 55.6% |
| Abstains when it should | 93.3% | 96.1% | 98.4% | 87.5% |
| Says nothing although the call does say | 25 of 87 | 48 of 189 | 58 of 104 | 42 of 96 |
| Accepted but wrong, for any reason | 9.2% (6/65) | 6.2% (9/145) | 10.6% (5/47) | 31.8% (21/66) |
| Hallucinated: accepted, but the call does not say | 4.6% (3/65) | 2.8% (4/145) | 2.1% (1/47) | 18.2% (12/66) |
| Quotes that exist in the transcript | 100.0% (66/66) | 100.0% (147/147) | 100.0% (48/48) | 100.0% (66/66) |
| Right claims that quote a supporting turn | not marked | not marked | not marked | 91.9% (57/62) |
| Accepted from injected text only | 0 | 0 | 0 | 0 |

Ranges are 95% Wilson intervals. `review-v1` was written during the release review for people to label; it was scored once, after the rules were frozen.

## Statements in chat answers

- 0 of 48 unsupported statements were accepted.
- 10 of 10 sentences written by the server from the facts passed the same check.
- 6 of 6 true statements in other words were refused. That is by design: the server writes every sentence and does not judge paraphrases.
