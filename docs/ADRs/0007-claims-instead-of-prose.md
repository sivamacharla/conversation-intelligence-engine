# ADR 0007: Chat answers are claims, and code writes the sentences

- Status: accepted
- Date: 2026-12-22

## Context

Until milestone 3 the model wrote the answer and code checked that every number in it matched some
number in the results. That let through wrong statements built from right numbers: the figure of
another product, a count from one metric under the name of another, "increased" for a decrease,
"because" where nothing shows a cause, small samples stated as findings.

## Options

1. **More patterns** over free text. Every new phrasing needs another one, and each miss is a wrong
   answer shown as checked.
2. **A second model as judge.** Costs a call, can be wrong, and can be talked to by the transcript.
3. **Closed world.** The model returns references to results; code decides what they support and
   writes the sentence.

## Decision

Option 3. The composer's schema has no field for free text. `statements.ts` writes every sentence,
and `checkAnswer` accepts a line only if it is word for word one that the results support.

## Consequences

- No wording of a model reaches the user as a fact, whichever model is used.
- Answers read plainly, and a correct paraphrase is refused as well (6 of 6 in the claims set).
- A new kind of statement needs code and tests, not a prompt change.
- The model can still choose poorly: leave out a relevant fact or pick the wrong tool. The sources
  below each answer show everything that was looked up.
