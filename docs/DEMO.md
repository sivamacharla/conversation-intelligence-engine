# Five-minute demo

Everything shown is synthetic, and the "model" is a set of deterministic keyword rules. Say so at the
start; it is what makes the demo repeatable and free.

## Before

```bash
pnpm services:up && pnpm db:migrate && pnpm db:seed:demo
pnpm dev          # first terminal
pnpm worker       # second terminal
```

Open http://localhost:5190, sign in as the **Harborview analyst**, and start one run on the Analysis
page so results are ready. Keep a second browser window signed in as the **approver**.

## Script

| Time | Show | Say |
| --- | --- | --- |
| 0:00 | Conversations: open one with `[PHONE]` or `[EMAIL]` in it | "Transcripts come in as files or recordings. Personal data is masked before anything is stored, so it is not in the database, the logs or a prompt." |
| 0:40 | Analysis: the finished run, then one conversation's extraction | "One agent proposes the topics, one extracts fields, a critic tries to knock them down. Every value has an exact quote. If there is none, it says *not mentioned* or goes to review. It never guesses." |
| 1:30 | Insights: a rate with its interval; a small group without a comparison | "Every number is counted in SQL and shows its denominator. Small groups are not compared, and differences are corrected for how many are on the page." |
| 2:10 | Ask: "Show me evidence of billing complaints." Then "Why did cancellations increase?" | "The model never writes the sentence. It points at results, code checks and writes. Asked for a cause, it gives the counts and says they do not show one." |
| 3:00 | Actions: propose from an insight; approve it in the other window; open the audit trail | "An agent can only propose. A person with the right role approves, the worker runs it once, and the trail cannot be edited." |
| 3:45 | Terminal: start a run, stop the worker with Ctrl+C, start it again; the run page finishes | "Work is leased in PostgreSQL. Redis only says *look at this*. I tested this with real kills between every step, and with Redis and PostgreSQL restarting mid-run." |
| 4:30 | Quality page: development and held-out results side by side | "This is the honest part: my rules do far better on the cases I tuned on than on the held-out ones. The labels are not human-reviewed yet, and no real model has been measured. The safety properties hold on both." |

## If something goes wrong

- Results are empty: the worker is not running. `pnpm worker:drain` processes what is waiting.
- Redis is down: `pnpm worker:drain` works without it.
- A question gets "not enough evidence": that is a feature; show the sources below it.

## Questions to expect

See [INTERVIEW.md](INTERVIEW.md).
