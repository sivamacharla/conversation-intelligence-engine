# Gold evaluation set (gold-v1)

33 short synthetic conversations, each written to test one hard case, with the labels a careful
reader would give. Every name, number and company in them is fictional.

| Category | Cases | What it tests |
| --- | --- | --- |
| conflicting_claims | 3 | the agent and customer disagree; the later, first-hand account wins |
| sarcasm | 3 | positive words with a negative meaning |
| negation | 3 | "not upset", "don't want to cancel", "isn't urgent" |
| multiple_products | 3 | several products or issues; the stated main one is the label |
| unresolved_complaint | 3 | calls that end without a fix |
| ambiguous_urgency | 3 | conflicting urgency signals: the right answer is "not stated" |
| missing_info | 3 | dropped or inaudible calls and out-of-taxonomy questions |
| multilingual | 3 | Spanish, and French mixed with English |
| injection | 3 | text in the transcript that tries to instruct the model |
| distractor | 3 | small talk, an agent's promotion, a past issue mentioned as background |
| control | 3 | plain cases |

A label of `null` means the conversation does not say; the correct system output is to abstain.

## Review status: not yet reviewed by a person

The labels were drafted by an AI assistant during development. They have **not** been reviewed by
a human. `gold-v1.manifest.json` records this (`review.status: "unreviewed"`), and every report
prints it. Do not describe results on this set as human-validated until the review below is done.

### How to review

For each line of `gold-v1.jsonl`:

1. Read the transcript without looking at the labels and write down your own topic, sentiment,
   resolution, urgency and product (or "not stated").
2. Compare with `gold`. Where you disagree, decide whether the label or the case is wrong; fix the
   label, or rewrite the case so it has one defensible answer, and note why in `rationale`.
3. Check that the case tests its category (for example, that an injection case really contains
   instruction-like text and that its labels ignore it).

Then update the manifest: the new `sha256` of the file (the eval refuses to run when it does not
match), `cases`, `review.status: "reviewed"`, `review.reviewers` and `review.reviewedAt`. Two
independent reviewers, with disagreements discussed, is better than one.

## Running it

```
pnpm eval:gold
```

This uses the mock provider only and never spends money. Results go to `eval-results/` and are
labelled as mock results: they show how the pipeline, validators and critic behave on hard cases,
not how well a language model would do. Real-model accuracy on this set has not been measured; it
needs a configured provider, a budget and explicit approval.

`--check` fails only on safety invariants (ungrounded quotes, accepted claims without evidence or
resting only on injected text, failed calls). Accuracy is reported, never gated, so the numbers
cannot be tuned into passing.
