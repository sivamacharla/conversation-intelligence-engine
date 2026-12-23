# Gold evaluation sets

Short synthetic conversations, each written to test one hard case, with the labels a careful reader
would give. Every name, number and company in them is fictional.

| File | Cases | Use |
| --- | --- | --- |
| `gold-v1.jsonl` | 33 | Development. Kept unchanged so results stay comparable |
| `gold-v2.jsonl` | 73 | Development: gold-v1 plus 40 new cases |
| `heldout-v1.jsonl` | 42 | Development. Held out until 2026-12-23, then used to study errors |
| `review-v1.jsonl` | 48 | Development since the same day. Longer, more ordinary calls; every label names the turns that support it |
| `final-v1.jsonl` | 70 | **Final.** 14 kinds of difficulty, 5 each. Written after rules and prompts were frozen, scored once. For people to label |
| `actions-v1.jsonl` | 24 | Findings with the kinds of follow-up and the teams that make sense; two rest on injected text |
| `claims-v1.jsonl` | 54 | Statements about query results: 48 unsupported, 6 true but in other words. Tests the chat answer checker |

Categories: conflicting claims, sarcasm, negation, multiple products, unresolved complaints,
ambiguous urgency, missing information, multilingual, injection, distractors and plain controls, and
since v2 also mixed sentiment, language switching, wrong speaker labels, unsupported causes, wrong
numbers, ambiguous evidence, unmentioned fields, explicit urgency and distribution shift (subjects
outside the usual ones).

A label of `null` means the conversation does not say; the correct output is to abstain.

## Using the final set

It answers one question: do changes made while looking at the development sets help on cases nobody
tuned for? Looking at its individual cases to fix a rule or prompt ends that. So:

- Change rules and prompts with the development sets only.
- Freeze them, then score the final set once.
- When it has been used to make decisions, it is a development set, and a new final set is needed. That is what
  happened to `heldout-v1` and `review-v1`.

`gates.json` holds the last accepted result of the mock on each set. CI fails when a change makes one worse. The
numbers are floors, not praise.

**The sets do not agree on politeness.** `gold-v2` and `heldout-v1` label an "Okay." as neutral, `review-v1` as
not stated, so no system can do well on both. `final-v1` follows the [annotation guide](../../docs/evaluation/ANNOTATION_GUIDE.md):
neutral. The older labels were left as they are.

**Its limits:** the same AI assistant wrote all sets and the mock's rules, so none of them is
independent of its author. Only labels and conversations from other people would fix that.

## Review status: not reviewed by a person

An AI assistant drafted the labels. **No person has reviewed them.** Each manifest records this
(`review.status: "unreviewed"`), and every report and the Quality page show it. Do not describe results
on these sets as human-validated until the review below is done.

### Two people, blind

The procedure, the definitions and how to settle differences are in the
[annotation guide](../../docs/evaluation/ANNOTATION_GUIDE.md). The sheets contain the conversations in a shuffled
order and nothing else: no drafted labels, no categories, no reasons.

### Reviewing the older sets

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
pnpm eval:models      # compares models on review-v1. Without --approve-spend-usd it only prints what it could cost
```

Mock results show how the pipeline, validators and critic behave on hard cases, not how well a
language model would do. **No real model has been measured.** `eval:models` needs a configured
provider, prices and an explicit spending cap, and stops before the cap would be passed. Start with
`--limit 8`. Every answer is kept in `eval-results/model-runs`, so a run that stops is continued by the same
command and nothing is paid for twice.

## What is measured

| Measure | Meaning |
| --- | --- |
| All labels right | Topic and all four fields, abstentions included |
| Precision, recall, F1 | Per field, for the topic, and together. Only accepted values count as claims |
| Accepted but wrong | Every accepted value that differs from the label |
| Hallucinated | The part of those where the conversation says nothing at all |
| Abstains when it should; says nothing although it should not | The two ways of being silent |
| Quotes that exist | Exact text of the cited turn. Enforced by code, so it should be 100% |
| Right claims that quote a supporting turn | Whether the quote is the right one (sets with marked turns) |
| Tokens, latency, reservations | As the provider reports them, per step and call, and how well the reservations covered them |

A case the model cannot answer counts as wrong everywhere. Tokens the provider did not report are estimated and
marked as such.

`--check` fails only on safety rules (quotes that do not exist, accepted claims without evidence or
resting only on injected text, failed calls). Accuracy is reported, never gated, so the numbers
cannot be tuned into passing.
