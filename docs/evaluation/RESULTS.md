# Evaluation results

<!-- Written by `pnpm eval:report`. Do not edit by hand. -->

Provider: mock (deterministic keyword rules). The rules were revised with the development set in view and never with the held-out set; both sets were written by the same author, so neither shows how rules or models do on real calls. This measures how the pipeline, validators and critic behave; it is not language-model accuracy, which needs a configured provider and your approval to spend money.

The labels were drafted by an AI assistant and have not been reviewed by a person. All cases are synthetic.

| | gold-v1 (development) | gold-v2 (development) | heldout-v1 (held-out) |
| --- | --- | --- | --- |
| Cases | 33 | 73 | 42 |
| Label review | unreviewed | unreviewed | unreviewed |
| All labels right (semantic correctness) | 30.3% (17.4%–47.3%) | 35.6% (25.6%–47.1%) | 7.1% (2.5%–19.0%) |
| Topic right | 84.8% (69.1%–93.3%) | 80.8% (70.3%–88.2%) | 35.7% (23.0%–50.8%) |
| Sentiment: precision / recall / F1 | 90.5% / 61.3% / 73.1% | 95.9% / 66.2% / 78.3% | 78.6% / 26.8% / 40.0% |
| Resolution: precision / recall / F1 | 100.0% / 54.8% / 70.8% | 97.8% / 65.2% / 78.3% | 100.0% / 40.0% / 57.1% |
| Urgency: precision / recall / F1 | 85.7% / 100.0% / 92.3% | 92.9% / 100.0% / 96.3% | 100.0% / 75.0% / 85.7% |
| Product: precision / recall / F1 | 85.0% / 89.5% / 87.2% | 86.1% / 86.1% / 86.1% | 85.7% / 63.2% / 72.7% |
| Fields together: F1 | 77.6% | 81.4% | 55.6% |
| Abstains when it should | 93.3% | 96.1% | 98.4% |
| False positives | 6 | 9 | 5 |
| Accepted but wrong (hallucination) | 4.6% (3/65) | 2.8% (4/145) | 2.1% (1/47) |
| Quotes that exist in the transcript | 100.0% (66/66) | 100.0% (147/147) | 100.0% (48/48) |
| Accepted from injected text only | 0 | 0 | 0 |

Ranges are 95% Wilson intervals.

## Statements in chat answers

- 0 of 48 unsupported statements were accepted.
- 10 of 10 sentences written by the server from the facts passed the same check.
- 6 of 6 true statements in other words were refused. That is by design: the server writes every sentence and does not judge paraphrases.
