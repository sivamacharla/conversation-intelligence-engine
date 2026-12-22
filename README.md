# Conversation Intelligence Engine

An open-source TypeScript system that turns customer-conversation transcripts into evidence-backed
intelligence. Milestone 1 (secure ingestion of CSV/JSONL transcripts with PII masking, deduplication,
tenant isolation and a conversation explorer) and milestone 2 (a custom agent runtime that discovers
topics and extracts evidence-backed facts, run by a durable Redis/BullMQ worker) are built.
Milestone 3 (exact analytics, evidence-backed chat, human-approved actions and feedback) is
built and in review; production readiness is milestone 4
(see [docs/PLAN.md](docs/PLAN.md)).

> **Independent portfolio project.** It is not made by, endorsed by, or connected to any company.
> Every transcript, person, phone number and company in this repository is synthetic.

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
  are opt-in behind the same interface, with per-run budgets enforced across workers.
- **Insights with honest statistics (milestone 3).** Topic trends, sentiment, complaint and resolution
  rates by product and region, computed from exact SQL counts. Every rate shows its numerator,
  denominator and 95% interval; groups below a minimum support are not compared; differences are
  tested for significance, with warnings for unequal group sizes and Simpson's paradox. Facts,
  critic-verified claims and unverified classifications are labelled apart.
- **Chat that cites its data.** Questions are answered with five read-only, typed tools over fixed SQL
  (no model-written SQL). Every number in an answer must match a figure the tools returned and every
  citation must point to a real result or transcript quote; otherwise the answer says so.
- **Actions need a person.** An agent proposes a follow-up (mock ticket, internal task or coaching note);
  code validates it (no money, no instruction-like text); only an approver can approve; the worker runs
  it once; every step is in an append-only audit trail.
- **Feedback and versions.** Feedback on fields, insights and answers is stored with the prompt and model
  version that produced them; quality per version is reported. Nothing retrains automatically.
- **Operations.** Measured model calls, tokens, cost, latency, task throughput and queue depth; optional
  OpenTelemetry traces from the API through the queue into the worker; large uploads can go through
  the worker (`POST /v1/ingestion/jobs`).
- **Seeded synthetic data.** A deterministic generator produces 100/1,000/10,000-row datasets with
  ground-truth labels and planted edge cases (prompt injection, noise, multilingual text, duplicates,
  invalid rows, and a planted billing trend).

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
pnpm eval:gold            # 33-case gold set (mock provider); precision/recall/F1, grounding, abstention; labels not yet human-reviewed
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
| `apps/worker` | Outbox relay, BullMQ consumer, task runner, reconciler, graceful shutdown |
| `packages/agents` | Agent runtime, discovery/extraction/critic agents, chat planner and composer, action planner and validator, generator-critic loop, mock rules |
| `packages/providers` | Provider interface, mock, OpenAI and Bedrock adapters, retries, budgets, call metadata |
| `packages/contracts` | Zod DTOs, error codes, state machines (shared by API and web) |
| `packages/ingestion` | Format detection, streaming parsers, normalisation, segmentation, redaction |
| `packages/db` | Prisma schema, SQL migrations, tenant-scoped queries, ingestion sink, seed |
| `packages/observability` | pino logger with credential redaction and PII scrubbing, trace context helpers, opt-in OpenTelemetry SDK setup, request metrics |
| `packages/evals` | Seeded synthetic dataset generator, the mock evaluation harness and the gold-set evaluator |
| `fixtures/` | Committed synthetic smoke dataset and the gold evaluation set (see [fixtures/README.md](fixtures/README.md), [fixtures/gold/README.md](fixtures/gold/README.md)) |
| `docs/` | Plan, status, architecture, security, API, ADRs |


## Docs

- [docs/STATUS.md](docs/STATUS.md): what is built and verified, with real command output.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): data flow, schema and key decisions.
- [docs/SECURITY.md](docs/SECURITY.md): threat model, redaction limits and known gaps.
- [docs/API.md](docs/API.md): endpoints and error format.
- [docs/ADRs](docs/ADRs): architecture decision records.
- [docs/audit](docs/audit): the milestone 1 adversarial audit and its remediation report.
- [docs/reports](docs/reports): engineering and QA reports for each round.

## License

MIT. See [LICENSE](LICENSE).
