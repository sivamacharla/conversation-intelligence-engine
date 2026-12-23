# Talking points: founding AI engineer

*Conversation Intelligence Engine: Multi-Agent AI Platform for Voice Analytics, Business Intelligence & Workflow
Automation.*

Notes for talking about this project. Say the uncomfortable parts first; they are the most convincing.

## In one minute

"Companies have thousands of customer calls and no way to trust what an AI says about them. I built a
system in which the model never has the last word. It extracts facts, but each one needs an exact
quote. It answers questions, but code writes the sentences from SQL results. It proposes actions, but a
person approves. And it keeps going when workers, Redis or PostgreSQL are killed halfway."

## Decisions worth defending

**The model points, code speaks.** My first version checked that every number in an answer existed in
the data. An audit showed the hole: the right number about the wrong product passed. I could have
added patterns or a second model as judge. Instead I removed free text from the model's output
altogether ([ADR 0007](ADRs/0007-claims-instead-of-prose.md)). The cost: plain answers, and true
paraphrases are refused. For analytics I would make that trade again; for a writing assistant I would not.

**No agent framework.** Three agents, two stages, a bounded loop. What was hard was not calling models but
state, budgets and recovery, and those needed to be in my database transactions
([ADR 0002](ADRs/0002-custom-agent-runtime.md)).

**PostgreSQL is the truth, Redis is a doorbell.** A job is a row; the queue message only says "look at
this". So a lost queue costs seconds, not data, and duplicates are harmless. The price is more writes:
the benchmark's ceiling is one budget row that every model call updates.

**Reserve before you spend.** Checking the balance and then calling lets fifty parallel calls pass the
limit together. Every call reserves its worst case with the limit in the `WHERE` clause.

## Stories

**The metric that measured nothing.** My synthetic check reported urgency at about 52%. The generator's
urgency label did not depend on the text, so nothing could have done better than chance. I noticed
because a much better rule did not move it. Lesson: test the test.

**The held-out set hurt.** I improved the rules from 47% to 81% on the topics of my development cases. On
cases I had not tuned for: 14% to 36%. Without the held-out set I would have reported 81%. What did
carry over was the restraint: values claimed although the call says nothing about them fell from 21% to 2%
there too.

**An improvement that was none.** Every wrong claim my rules accepted had a real quote behind it, so I wrote checks on what a
quote can prove: a promise is no resolution, *okay* is no feeling. On the calls I had studied, wrong accepted values fell
from 32% to 22%. Then I froze everything, wrote 70 new calls and scored them once: 21.3% before, 21.9% after. The checks had
held two right claims and no wrong one. I report both numbers, kept the checks because they only ever ask a person, and
made the tool count for each check how often it is right. A real model will decide which stay.

**Two of my own label sets contradicted each other.** One called a polite *okay* neutral, the other *not stated*. No system
could have done well on both, and seven "errors" were only that. People label by one written guide now, and the models get the
same sentences.

**The adapter that would have failed on its first call.** It sent `temperature: 0` and forced a tool call, as every example
did when I wrote it. Current models refuse both. My tests passed, because my fake server accepted what my code sent. I found it
by reading the providers' documentation line by line, not by testing. Lesson: a fake proves what you believed, not what is.

**My own report misled.** That last figure used to stand here, and in the evaluation report, as "accepted but
wrong". It only counted invented values, not wrong ones; with both it is 11% on the held-out set and 32% on
a third set I wrote later. The number was right and its name was not. Lesson: check what a metric is
called as carefully as how it is computed.

**A right to be forgotten that forgot.** Deleting a conversation removed its text everywhere, in a test that did one
thing at a time. With an answer, an insight or an upload in progress, a copy could be written a moment later, and a
recording whose worker had died was transcribed again, paid for again, and stored again. Now a deletion and
every writer of a quote lock the same row, and work from before a deletion cannot undo it.

**"It retries" was not true.** After the milestone 3 report was written I found four ways for work to hang
or repeat, among them approved actions stuck forever when a worker died at the wrong moment. I now write
the crash test first, one for each step between "claimed" and "committed", and one with a real
`SIGKILL`.

**Green tests, broken product.** The app's own suggested question, "Show me evidence of billing
complaints", returned an overview without a quote. Hundreds of tests passed. I found it by using the app.

**The benchmark that hid a failure.** Dashboards took 24 ms in my benchmark and timed out for a brand-new
customer. PostgreSQL had no statistics about the new rows, expected one, and chose a plan with cubic cost.
My benchmark ran `ANALYZE` first, so it never saw this; a full browser run did. Lesson: benchmark the state your
users are in, not the state that is easy to measure.

## Numbers, with their conditions

| Number | Condition |
| --- | --- |
| 0 of 48 unsupported statements accepted | Statements written by the same author as the checker |
| 100% of quotes exist in the transcript | Enforced by code, so it should be 100% |
| Topic 81% on the development set, 29% on the final set | Keyword rules, unreviewed labels |
| Accepted but wrong: 6% and 22% on the same sets | The same. The final set was written after the rules were frozen |
| $84 and $424 a month on AWS | List prices, computed, nothing deployed |
| Throughput and latency in [BENCHMARKS.md](BENCHMARKS.md) | Instant mock model, one laptop |

Never say: "81% accurate", "tested in production", "deployed on AWS", "handles 100,000 customers", or "analysed 100,000
conversations" without adding "with a mock that answers instantly".

## Likely questions

- **"How would it do with a real model?"** Unknown. I have the harness with a spending cap; it needs a
  budget. I expect recall to rise a lot and the critic to matter more.
- **"Is it deployed?"** No. The configuration, the release workflow and the alarms are written and tested against a pretend AWS. What
  only a real account can show, I list in [AWS.md](AWS.md#not-known-until-it-runs).
- **"Why Fargate and not Kubernetes?"** Two services and a one-off task. A cluster would cost more to run than they do.
- **"What breaks first at 100 times the volume?"** The provider's rate limits. Then the budget row, which I would
  split into shares per worker. Then dashboard queries, which I would precompute per day.
- **"Prompt injection?"** Assume it succeeds. The model has no tools, cannot write a sentence to the user,
  and cannot approve anything. Detection is an extra, not the defence.
- **"Why not a vector database?"** Nothing here needed one yet. Counting is SQL, and evidence is found by topic and
  text. I would add embeddings when a measured question fails without them.
- **"What would you do in your first month here?"** Put real, consented conversations through it with two people
  labelling, find out which errors customers care about, and only then tune.
- **"How much of this did an AI write?"** Say it as it is: built with an AI coding assistant, including the test
  labels. Be ready to explain any file, and which decisions were yours.
