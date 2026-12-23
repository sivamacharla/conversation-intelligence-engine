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
page so results are ready. Keep a second browser window signed in as the **approver**, and have
`fixtures/synthetic/smoke-100.jsonl` at hand.

## Script

| Time | Part | Show | Say |
| --- | --- | --- | --- |
| 0:00 | Ingestion | Upload `smoke-100.jsonl`: the counts say duplicates and rejected rows. Open a conversation with `[PHONE]` or `[EMAIL]` in it | "Files or recordings come in, row by row. A bad row is reported, not guessed. The same file again adds nothing. Personal data is masked before anything is stored, so it is not in the database, the logs or a prompt." |
| 0:45 | Agents | Analysis: the finished run, then one conversation's extraction | "One agent proposes the topics, one extracts fields, a critic tries to knock them down. Every value has an exact quote. If there is none, it says *not mentioned* or goes to review." |
| 1:30 | Statistics | Insights: a rate with its interval; a small group without a comparison | "Every number is counted in SQL and shows its denominator. Small groups are not compared, and differences are corrected for how many are on the page." |
| 2:05 | Grounded chat | Ask: "Show me evidence of billing complaints." Then "Why did cancellations increase?" | "The model never writes the sentence. It points at results, code checks and writes. Asked for a cause, it gives the counts and says they do not show one." |
| 2:50 | Approval | Actions: propose from an insight; approve it in the other window; open the audit trail | "An agent can only propose. A person with the right role approves, the worker runs it once against a mock system, and the trail cannot be edited." |
| 3:30 | Recovery | Terminal: start a run, stop the worker with Ctrl+C, start it again; the run page finishes | "Work is leased in PostgreSQL. Redis only says *look at this*. I tested this with real kills, and with Redis and PostgreSQL restarting mid-run. And if a customer is deleted while all this runs, nothing brings them back." |
| 4:15 | Evaluation | Quality page: the four sets side by side | "This is the honest part. My rules get 81% of topics right where I tuned them, 36 and 42% where I did not, and a third of what they accept on ordinary calls is wrong. The quotes are always real. Nobody has reviewed the labels yet and no real model has been measured; the harness for both is ready." |

## If something goes wrong

- The upload shows 100 duplicates: the demo data was seeded from the same file. That is the point; use a file from
  `pnpm fixtures:generate` to add new conversations.
- Results are empty: the worker is not running. `pnpm worker:drain` processes what is waiting.
- Redis is down: `pnpm worker:drain` works without it.
- A question gets "not enough evidence": that is a feature; show the sources below it.

## Questions to expect

See [INTERVIEW.md](INTERVIEW.md).
