# ADR 0008: Checks on meaning hold a claim, they never correct it

- Status: accepted
- Date: 2026-12-23

## Context

Every accepted claim has an exact quote, and on `review-v1` a third of the accepted values were still wrong. "I can ask for it to
be waived" was quoted as proof that a matter was resolved. The quote was real; it did not say that.

## Decision

Code looks for quotes that cannot carry their claim: a promise as an outcome, politeness as a feeling, somebody else's words as the
customer's, and a few more (`packages/agents/src/semantics.ts`). It works on any model's answer. Such a claim is held for a person
with the reason. Its value is not changed, nothing is accepted because of these checks, and the critic still judges it.

## Why not

- **Correct the value.** The check knows that a quote proves nothing. It does not know what is true.
- **Reject the claim.** The value may be right and only the quote badly chosen. A person sees both.
- **A second model as the only judge.** The critic does that too, but it can be wrong in the same way as the first, and it costs
  money. Rules are free, the same every time, and can be read.
- **More rules.** Each one also holds right claims. The evaluation counts, for every reason, how many right and wrong claims it
  held; one that holds more right ones goes.

## Consequences

People see more claims. On the final set, scored once after the rules were frozen, the checks held two right claims and no
wrong one, so with the mock they are not a proven gain. They read English only. A run with real models decides which stay.
