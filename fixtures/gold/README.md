# Gold evaluation sets

Short synthetic conversations, each written to test one hard case, with the labels a careful reader
would give. Every name, number and company in them is fictional.

| File | Cases | Use |
| --- | --- | --- |
| `gold-v1.jsonl` | 33 | Development. Kept unchanged so results stay comparable |
| `gold-v2.jsonl` | 73 | Development: gold-v1 plus 40 new cases |
| `heldout-v1.jsonl` | 42 | Held out. Never used to change rules or prompts |
| `claims-v1.jsonl` | 54 | Statements about query results: 48 unsupported, 6 true but in other words. Tests the chat answer checker |

Categories: conflicting claims, sarcasm, negation, multiple products, unresolved complaints,
ambiguous urgency, missing information, multilingual, injection, distractors and plain controls, and
since v2 also mixed sentiment, language switching, wrong speaker labels, unsupported causes, wrong
numbers, ambiguous evidence, unmentioned fields, explicit urgency and distribution shift (subjects
outside the usual ones).

A label of `null` means the conversation does not say; the correct output is to abstain.

## Using the held-out set

It answers one question: do changes made while looking at the development sets help on cases nobody
tuned for? Looking at its individual cases to fix a rule or prompt ends that. So:

- Change rules and prompts with the development sets only.
- Freeze them, then score the held-out set. So far it has been scored with the frozen milestone 4
  rules and, for comparison, with the rules from before.
- When it has been used to make decisions, retire it into the development set and write a new one.

**Its limits:** the same AI assistant wrote both sets and the mock's rules, so the held-out set is
not independent of its author. Only labels and conversations from other people would fix that.

## Review status: not reviewed by a person

An AI assistant drafted the labels. **No person has reviewed them.** Each manifest records this
(`review.status: "unreviewed"`), and every report and the Quality page show it. Do not describe results
on these sets as human-validated until the review below is done.

### How to review

For each line:

1. Read the transcript without looking at the labels and write down your own topic, sentiment,
   resolution, urgency and product (or "not stated").
2. Compare with `gold`. Where you disagree, decide whether the label or the case is wrong; fix the
   label, or rewrite the case so it has one defensible answer, and note why in `rationale`.
3. Check that the case tests its category (for example, that an injection case really contains
   instruction-like text and that its labels ignore it).

For `claims-v1.jsonl`, check that each statement marked unsupported really does not follow from the
facts beside it.

Then update the manifest: the new `sha256` of the file (the evaluation refuses to run when it does
not match), `cases`, `review.status: "reviewed"`, `review.reviewers` and `review.reviewedAt`. Two
independent reviewers, who report how often they agreed before discussing, are better than one.

## Running it

```
pnpm eval:gold        # gold-v2, mock provider, never spends money
pnpm eval:heldout     # heldout-v1, mock provider
pnpm eval:report      # all sets; writes docs/evaluation/RESULTS.md and the data behind the Quality page
pnpm eval:models      # compares models. Without --approve-spend-usd it only prints the highest possible cost
```

Mock results show how the pipeline, validators and critic behave on hard cases, not how well a
language model would do. **No real model has been measured.** `eval:models` needs a configured
provider, prices and an explicit spending cap, and stops before the cap would be passed.

`--check` fails only on safety rules (quotes that do not exist, accepted claims without evidence or
resting only on injected text, failed calls). Accuracy is reported, never gated, so the numbers
cannot be tuned into passing.
