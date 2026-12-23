# Conversation Intelligence Engine

**Multi-Agent AI Platform for Voice Analytics, Business Intelligence & Workflow Automation**

An open-source TypeScript system that turns customer conversations into intelligence you can check:
every extracted fact has an exact quote, every number has a denominator, and every sentence in a chat
answer is written by code from query results, not by a model.

It covers the whole path: transcripts or recordings in, personal data masked before storage, topics
and facts extracted by a small custom agent runtime, statistics in SQL, questions answered with
sources, and follow-up actions that only a person can approve. It runs on durable workers that
survive kills and restarts, with spending limits that cannot be passed.

**Start here:** the [five-minute demo](docs/DEMO.md), the [architecture](docs/ARCHITECTURE.md#the-system-at-a-glance),
the [evaluation](docs/evaluation/RESULTS.md), the [AWS configuration](docs/AWS.md) and [what is not ready](docs/READINESS.md).
There is no public demo: nothing is deployed.

> **Independent portfolio project.** It is not made by, endorsed by, or connected to any company.
> Every transcript, person, phone number and company in this repository is synthetic. The default
> "model" is a set of deterministic keyword rules; no real model has been measured, and the evaluation
> labels have not been reviewed by a person.

What is real today is listed in [docs/STATUS.md](docs/STATUS.md), with the commands that verified it.

## What works now

- **Upload → persist → explore.** Drop a CSV or JSONL file in the web app. Rows are streamed, validated,
  normalised to UTC, segmented by speaker with character offsets, masked for PII, hashed, and stored
  in PostgreSQL. You can then browse, filter, search and open conversations with their provenance.
- **Redact before store.** Emails, card numbers (Luhn-checked), SSNs, dates of birth, phone numbers,
  IPs, account numbers and spoken digit runs are replaced with typed placeholders such as `[EMAIL]` before
  anything is written. The limits are documented in [docs/SECURITY.md](docs/SECURITY.md).
- **Duplicate-safe.** Same `external_id` and content → duplicate. Same `external_id` and different
  content → rejected as a conflict. An `Idempotency-Key` replays the original batch. Concurrent
  uploads never store a conversation twice.
- **Row-level rejections.** Bad rows are reported by row number and reason, and never echoed back.
  Whole-file problems (binary, audio, wrong type, too large) fail the batch with a clear error.
- **Multi-tenant.** Every row carries `organization_id`. Composite foreign keys make cross-tenant
  references impossible in the database itself. Another tenant's IDs return 404.
- **Durable state.** Batch, run and task status move by compare-and-set transitions over explicit state machines.
- **Topic discovery (milestone 2).** A run samples conversations by product, region and month,
  proposes a taxonomy from the sample, and stores it as a new immutable version.
- **Evidence-backed extraction.** Every conversation gets intent, product, issue, sentiment, urgency,
  resolution and next step. Each value carries exact quotes (segment and offsets) or is marked "not
  mentioned"; a critic checks each claim and failed fields are regenerated a bounded number of times.
  Anything unsupported is held for review, never silently accepted.
- **Safe with untrusted text.** The model gets no tools and its output is validated before anything is
  stored. Claims resting only on instruction-like text ("ignore previous instructions…") are held for
  review. Model-written text is redacted like transcripts.
- **Durable worker.** Transactional outbox, compare-and-set claims, leases with fencing, retries with
  backoff, dead-lettering, cancellation, recovery of lost queue messages and graceful shutdown.
- **Providers.** A deterministic mock by default (no keys, no cost). OpenAI and Amazon Bedrock adapters
  are opt-in behind the same interface: structured answers held to a schema, settings per model, a check of
  the context size, retries, an optional second model for outages, and per-run budgets enforced across
  workers. Tested against fakes that follow the providers' documentation; no live service has been called.
- **A quote is not yet a true claim.** Besides existing, a quote must be able to carry its claim: a promise is no
  resolution, politeness no feeling. Claims that fail go to a person, and people label by the same
  definitions the models are given ([annotation guide](docs/evaluation/ANNOTATION_GUIDE.md)).
- **Insights with honest statistics (milestone 3).** Topic trends, sentiment, complaint and resolution
  rates by product and region, computed from exact SQL counts. Every rate shows its numerator,
  denominator and 95% interval; groups below a minimum support are not compared; differences are
  tested for significance, with warnings for unequal group sizes and Simpson's paradox. Facts,
  critic-verified claims and unverified classifications are labelled apart.
- **Chat that cannot make up a sentence.** Questions are answered with five read-only, typed tools over
  fixed SQL. The model only points at results; code decides what they support and writes each
  sentence with its subject, period, counts and source. Asked for a cause, it says the data shows none.
- **Actions need a person.** An agent proposes a follow-up (mock ticket, internal task or coaching note);
  code validates it (no money, no instruction-like text); only an approver can approve; the worker runs
  it once; every step is in an append-only audit trail.
- **Feedback and versions.** Feedback on fields, insights and answers is stored with the prompt and model
  version that produced them; quality per version is reported. Nothing retrains automatically.
- **Operations.** Measured model calls, tokens, cost, latency, task throughput and queue depth; optional
  OpenTelemetry traces from the API through the queue into the worker; large uploads run in the
  worker, with progress and cancellation.
- **Recovery for every kind of work (milestone 4).** Analysis, uploads, recordings and actions are all
  leased, fenced, limited in attempts and announced again when a message is lost. Tested by stopping
  the process between the steps, by killing real workers, and by restarting Redis and PostgreSQL mid-run.
- **Spending limits.** A paid call needs a price, daily and monthly limits set by an administrator, and
  room in the run's budget. Its worst case is reserved in the database before it is sent.
- **Uploads on a folder or in S3.** Streamed with checksums, kept apart by organization, read back and compared before
  anything is processed or paid for, and removed afterwards.
- **AWS as code.** Terraform for a cheap and a production shape, a release workflow that needs an approval and undoes
  itself, 22 alarms with a runbook. Tested without an account; not deployed.
- **Recordings.** WAV and MP3 through a transcription interface: a marked mock by default, a paid
  adapter only when switched on.
- **Accounts and data rights.** Invitations, roles, account locking, audit trail, retention, export, and
  deletion that also removes quotes from old answers, holds while other work is running, and cannot be undone
  by an upload that started earlier.
- **Seeded synthetic data.** A deterministic generator produces 100/1,000/10,000-row datasets with
  ground-truth labels and planted edge cases (prompt injection, noise, multilingual text, duplicates,
  invalid rows, and a planted billing trend).

## Measured

| | |
| --- | --- |
| Unsupported statements accepted in chat answers | 0 of 48 |
| Extracted quotes that exist in the transcript | 100% on every set |
| All labels right, development set / final set | 35.6% / 1.4% |
| Topic right | 80.8% / 28.6% |
| Accepted values that are wrong | 6.2% / 21.9% |

The last three rows are the keyword rules, and the gap is the point of a set nobody tuned for: the rules do not
generalise, while the first two properties hold everywhere. They say nothing about a language model; none has been
measured. Details: [evaluation](docs/evaluation/RESULTS.md),
[benchmarks](docs/BENCHMARKS.md).

## Run it locally

Requirements: Node 22.12+ (24 recommended), Docker, and Corepack (ships with Node). No API keys are needed.

```bash
corepack enable                 # or prefix the pnpm commands below with "corepack"
cp .env.example .env            # local-only placeholder values
pnpm install
pnpm services:up                # PostgreSQL 17 on 127.0.0.1:5442 and Redis on 127.0.0.1:6390
pnpm db:migrate
pnpm db:seed:demo               # demo tenants + the 100-row synthetic dataset
pnpm dev                        # API on http://127.0.0.1:4010, web on http://localhost:5190
pnpm worker                     # analysis worker (second terminal); mock provider by default
```

Without Redis, `pnpm worker:drain` processes pending analysis tasks once in-process.

Open http://localhost:5190 and sign in as a demo user. The **Harborview analyst** can upload and
start analysis runs (Analysis page), see Insights, ask questions (Ask) and propose actions. The
**approver** decides on proposals (Actions), the **admin** also sees Operations, and the **viewer** can
only read and ask. **Cedar Ridge** is a second tenant that cannot see Harborview's data.

To run it as in production (HTTPS, passwords, containers), see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

To try larger files, run `pnpm fixtures:generate`. It writes the 100/1,000/10,000-row datasets to
`fixtures/generated/`, which you can upload from the Ingestion page.

## Checks

```bash
pnpm lint
pnpm typecheck
pnpm test                 # unit tests in every package
pnpm test:integration     # API + PostgreSQL, and the worker + PostgreSQL + Redis (throwaway database, unique queue prefix)
pnpm test:e2e             # Playwright against its own API, web server and throwaway database (CIE_E2E_BROWSER=msedge|chrome|chromium; default msedge, CI uses chromium)
pnpm test:load            # opt-in load and timing checks; CIE_DB_RESTART_TEST=1 also restarts the local Postgres container
pnpm eval:check           # mock evaluation on synthetic data; fails on broken invariants (report in eval-results/)
pnpm eval:gold            # 73-case development set (mock provider); labels not human-reviewed
pnpm eval:heldout         # 42 cases, held out until 2026-12-23
pnpm eval:gold --set final-v1   # 70 cases written after the rules were frozen; do not look into them
pnpm eval:report          # all sets, written to docs/evaluation
pnpm eval:review sheet    # blind sheets for two people to label the final set (docs/evaluation/ANNOTATION_GUIDE.md)
pnpm eval:models          # compare real models; prints the possible cost and stops unless a limit is approved
pnpm benchmark:mock --size 1000      # throughput, latency, memory and recovery on synthetic data
pnpm benchmark:tenants               # several organizations at once, and a model that takes its time
pnpm test:scripts         # the AWS release against a pretend AWS, the runbook and the migrations
pnpm infra:test           # the Terraform, against a pretend AWS (Terraform or Docker; no account)
pnpm --filter @cie/agents mutation   # Stryker mutation testing of the agent validators and loop
pnpm build
pnpm audit:deps
```

Property and fuzz tests run with `pnpm test`; `CIE_FUZZ_RUNS=3000` runs more cases.

## Layout

| Path | Contents |
| --- | --- |
| `apps/api` | Fastify API: auth, tenant and role guards, ingestion, conversations, analysis, intelligence, chat, actions, feedback, ops metrics, request tracing |
| `apps/web` | React + Vite UI |
| `apps/worker` | Outbox relay, BullMQ consumer, task runner, transcription, reconciler, retention, graceful shutdown, benchmark |
| `packages/agents` | Agent runtime, discovery/extraction/critic agents, chat planner and composer, action planner and validator, generator-critic loop, mock rules |
| `packages/providers` | Provider interface, mock, OpenAI and Bedrock adapters, retries, budgets, call metadata |
| `packages/storage` | Uploads on a folder or in S3: keys per organization, streaming, checksums, one behaviour for both |
| `packages/transcription` | Audio checks, the transcription interface, the mock and one opt-in adapter |
| `packages/contracts` | Zod DTOs, error codes, state machines (shared by API and web) |
| `packages/ingestion` | Format detection, streaming parsers, normalisation, segmentation, redaction |
| `packages/db` | Prisma schema, SQL migrations, tenant-scoped queries, ingestion sink, seed |
| `packages/observability` | pino logger with credential redaction and PII scrubbing, trace context helpers, opt-in OpenTelemetry SDK setup, request metrics |
| `packages/evals` | Seeded synthetic dataset generator, mock evaluation, labelled sets, blind review tools, quality gates, model comparison with a spending cap |
| `infra/`, `scripts/` | Production images and configuration, Terraform for AWS; backup, restore, smoke test and release |
| `fixtures/` | Committed synthetic smoke dataset and the gold evaluation set (see [fixtures/README.md](fixtures/README.md), [fixtures/gold/README.md](fixtures/gold/README.md)) |
| `docs/` | Everything below |


## Docs

- [docs/STATUS.md](docs/STATUS.md): what is built and verified, with real command output.
- [docs/DEMO.md](docs/DEMO.md): a five-minute demo script. [docs/INTERVIEW.md](docs/INTERVIEW.md): talking points.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): diagram, data flow, schema and key decisions.
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): production containers, backup, restore.
- [docs/AWS.md](docs/AWS.md): the AWS configuration and what it costs, not deployed. [docs/OPERATIONS.md](docs/OPERATIONS.md): alarms and what to do.
- [docs/evaluation/RESULTS.md](docs/evaluation/RESULTS.md) and [docs/BENCHMARKS.md](docs/BENCHMARKS.md): measurements.
- [docs/evaluation/MODELS.md](docs/evaluation/MODELS.md): the plan and the cost limit for real models. [docs/evaluation/ANNOTATION_GUIDE.md](docs/evaluation/ANNOTATION_GUIDE.md): how people label.
- [docs/READINESS.md](docs/READINESS.md): production checklist, including what is missing.
- [docs/SECURITY.md](docs/SECURITY.md): threat model, redaction limits and known gaps.
- [docs/API.md](docs/API.md): endpoints and error format.
- [docs/ADRs](docs/ADRs): architecture decision records.
- [docs/audit](docs/audit): the milestone 1 adversarial audit and its remediation report.
- [docs/reports](docs/reports): engineering and QA reports for each round.

## License

MIT. See [LICENSE](LICENSE).
