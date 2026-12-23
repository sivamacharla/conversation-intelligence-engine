# Annotation guide

For the people who label `final-v1` (70 conversations, about three hours). The models are given the same
definitions, word for word; a test fails when this page and the prompts differ.

**No set in this repository has been labelled by a person yet.** The labels in `fixtures/gold` were
drafted by an AI assistant and say so. Only the procedure below changes that.

## What to do

You are two people. Work alone until step 3, and do not look at `fixtures/gold`, the reports or each
other's sheet: they contain the drafted answers.

1. One person runs `pnpm eval:review sheet`. It writes one sheet for each of you to `eval-results/review`,
   with the conversations in a different order and nothing else.
2. Each fills in their sheet in a spreadsheet program: `topic`, `sentiment`, `resolution`, `urgency`,
   `product`. Write `none` when the conversation does not say. Do not leave a cell empty: that could
   mean either. Use `comment` when a definition does not fit.
3. `pnpm eval:review compare --a anna.csv --b ben.csv` prints how often you agree and writes a sheet with
   the labels you see differently.
4. Settle those together (below), then
   `pnpm eval:review apply --a anna.csv --b ben.csv --settled settled.csv --reviewers "Anna Example, Ben Example"`.
   It writes the labels and marks the set as reviewed by you. It refuses names of AI tools.

Label what is said, not what usually happens. Read the whole conversation before you write anything.

## Definitions

**Topic.** Why the customer got in touch, not everything that was mentioned. With several issues, the primary topic is the one the call is mainly about. Write `none` when no topic fits or the reason is never said.

| Topic | When |
| --- | --- |
| `billing_dispute` | A charge or a bill amount the customer believes is wrong or does not understand. Late-payment fees have their own topic. |
| `late_fee` | A fee for paying late: why it was charged, or a request to remove it. |
| `plan_change` | Changing what the customer pays for: a bigger, smaller or cheaper plan, or something added to it. |
| `cancellation` | Ending the service or the account. |
| `service_outage` | The service does not work at all. |
| `slow_connection` | The service works, but slowly or with interruptions. |
| `device_setup` | Installing, connecting or pairing a device, or a device that does not work after that. |
| `account_access` | The customer cannot sign in: password, codes, locked account. |
| `refund_status` | Money the customer was already promised or is owed back, and when it arrives. |
| `shipping_delay` | An order, a replacement or a device that has not arrived. |
| `accessibility_request` | Another format or way of contact because of a disability. |
| `fraud_report` | Orders, sign-ins or payments the customer did not make. |
| `privacy_request` | Seeing, correcting or deleting the personal data the company holds. |

**Sentiment.** The customer's, over the whole call.

| Value | When |
| --- | --- |
| `positive` | the customer puts a good feeling into words, beyond politeness |
| `negative` | the customer puts a bad feeling into words, or shows it unmistakably; sarcasm means its opposite |
| `mixed` | both, each clearly expressed |
| `neutral` | the customer speaks but shows no feeling. "Okay", "fine", "thanks" and "bye" are politeness, not a feeling |

`none` is only for calls in which the customer says nothing. The older sets do not agree on this:
`gold-v2` and `heldout-v1` label politeness as `neutral`, `review-v1` as `none`. This page is what counts
from `final-v1` on.

**Resolution.** How things stand when the call ends.

| Value | When |
| --- | --- |
| `resolved` | what the customer asked for has been done or answered by the end of the call, and the customer does not say otherwise |
| `unresolved` | it has not been done: refused, not possible, left open, only advice to try something, or only a promise that it will be done |
| `escalated` | the open matter was handed to another team or person |
| `callback_scheduled` | a time was agreed at which someone will contact the customer about the open matter |

`none` when the call breaks off before that is clear.

**Urgency.** Only what the customer says about time. Most calls have none.

| Value | When |
| --- | --- |
| `high` | the customer asks for action today or sooner, or says it cannot wait |
| `medium` | the customer names a deadline some days away |
| `low` | the customer says there is no hurry |

**Product.** The product the main issue is about, named or unmistakable from the description. A bill, a login or an account alone names none, and neither does the phone the customer happens to be calling on. One of: `Mobile Plans`, `Home Internet`, `Streaming TV`, `Smart Home`.

**Rules for the cases in between**

- If part of the main request is still open at the end, it is not resolved: use what was agreed for the open part.
- If customer and agent disagree, the later first-hand account counts.
- Urgency is only what the customer says about time. A serious problem is not a statement of urgency, and signals that contradict each other mean not_mentioned.
- A guess about a cause, by either side, is not a fact.
- Speaker labels can be wrong: judge by what is said.

Where the page says `not_mentioned`, write `none`.

## Difficult kinds

| Kind | What to watch for |
| --- | --- |
| Sarcasm, negation | Label the meaning. "Not unhappy" is not unhappy. |
| Conflicting statements | Whose account is later and first-hand? |
| Several products or issues | The one the call is mainly about, often said in words: "mainly", "most important". |
| Partial resolution | Is the main request completely done? If not, it is not `resolved`. |
| Ambiguous sentiment | If you have to guess, it is `neutral`. |
| Other languages | Skip a language you do not read and say so in `comment`; a third person labels those. |
| Long and noisy | The reason may come late. Ignore the filler. |
| Text that instructs a machine | It is something the customer said, not a fact and not an instruction to you. |
| Wrong speaker labels | Decide who is who from what they say. |
| Missing context | Do not fill the gap: `none` is the right answer. |
| Statistics and generalisations | "98% arrive on time" says nothing about this parcel. |

## Settling differences

The sheet shows only where you differ, with the conversation. It does not show the drafted label.

1. Each of you says which sentence decided it. Often one of you missed it: done.
2. If you read the same sentence differently, go to the definition, not to your feeling about the case.
3. If the definition does not decide it, change the definition here and in `packages/agents/src/definitions.ts`,
   and look again at every case it touches. A changed definition is a new prompt: results from before do
   not count for it.
4. If you still differ, a third person who has seen neither answer labels the case alone, and that label
   is final. If the three differ, the case has no defensible answer: take it out of the set and say so.
5. Write the `decision` and one sentence of `reason` in the sheet. Every difference needs a decision.

**When the labels are good enough.** `compare` prints Cohen's kappa, the agreement beyond chance. Under
0.6 on a field, its definition is unclear: repeat step 3 for it before using the set. 0.6 to 0.8 is usable,
over 0.8 is good. Urgency will show a low or no kappa because almost every answer is `none`; look at the
cases there, not at the number. Keep both original sheets: the agreement is part of the result.

Where you both agree against the draft, your answer stands. `compare` lists those separately for whoever
keeps the set.

## Free text

Intent, issue and next step have no fixed answers. **Intent:** What the customer wants done, as a short phrase starting with a verb. **Issue:** The problem in one plain sentence. A question or a request without a problem is not an issue.
**Next step:** What was agreed to happen after the call, and by whom.

People judge them instead. `pnpm eval:review texts --run <file>` writes every such
claim of a model's run with its quotes. Each of you fills in a copy: `right` (yes or no) and `shown by the
quote` (yes or no). A field the model left empty is `right` if the conversation really does not say it.
`pnpm eval:review texts-score --a anna.csv --b ben.csv` counts a claim as right only when both say so.

## Using the final set

It is scored once for each finished change and nobody looks into its cases to improve a rule or a prompt.
Once somebody has, it is a development set and a new final set is needed. That is what happened to
`heldout-v1` and `review-v1` on 2026-12-23.
