# Conversation Intelligence Engine

An open-source TypeScript system that turns customer-conversation transcripts into evidence-backed
intelligence. Milestone 1, the foundation, is built: secure ingestion of CSV/JSONL transcripts with
PII masking, deduplication, tenant isolation and a browsable conversation explorer. The custom agent
runtime, analytics and actions come in later milestones (see [docs/PLAN.md](docs/PLAN.md)).

> **Independent portfolio project.** It is not made by, endorsed by, or connected to any company.
> Every transcript, person, phone number and company in this repository is synthetic.

What is real today is listed in [docs/STATUS.md](docs/STATUS.md), with the commands that verified it.

## What works now (milestone 1)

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
- **Seeded synthetic data.** A deterministic generator produces 100/1,000/10,000-row datasets with
  ground-truth labels and planted edge cases (prompt injection, noise, multilingual text, duplicates,
  invalid rows, and a planted billing trend).

## Run it locally

Requirements: Node 22.12+ (24 recommended), Docker, and Corepack (ships with Node). No API keys are needed.

```bash
corepack enable                 # or prefix the pnpm commands below with "corepack"
cp .env.example .env            # local-only placeholder values
pnpm install
pnpm services:up                # PostgreSQL 17 + pgvector on 127.0.0.1:5442
pnpm db:migrate
pnpm db:seed:demo               # demo tenants + the 100-row synthetic dataset
pnpm dev                        # API on http://127.0.0.1:4010, web on http://localhost:5190
```

Open http://localhost:5190 and sign in as a demo user. The **Harborview analyst** can upload. The
**viewer** can only read. **Cedar Ridge** is a second tenant that cannot see Harborview's data.

To try larger files, run `pnpm fixtures:generate`. It writes the 100/1,000/10,000-row datasets to
`fixtures/generated/`, which you can upload from the Ingestion page.

## Checks

```bash
pnpm lint
pnpm typecheck
pnpm test                 # unit tests in every package
pnpm test:integration     # API + real PostgreSQL (creates and drops its own throwaway database)
pnpm test:e2e             # Playwright against its own API, web server and throwaway database (CIE_E2E_BROWSER=msedge|chrome|chromium; default msedge, CI uses chromium)
pnpm test:load            # opt-in load and timing checks; CIE_DB_RESTART_TEST=1 also restarts the local Postgres container
pnpm build
pnpm audit:deps
```

## Layout

| Path | Contents |
| --- | --- |
| `apps/api` | Fastify API: auth, tenant and role guards, ingestion and conversation endpoints |
| `apps/web` | React + Vite UI |
| `packages/contracts` | Zod DTOs, error codes, state machines (shared by API and web) |
| `packages/ingestion` | Format detection, streaming parsers, normalisation, segmentation, redaction |
| `packages/db` | Prisma schema, SQL migrations, tenant-scoped queries, ingestion sink, seed |
| `packages/observability` | pino logger with credential redaction and PII scrubbing |
| `packages/evals` | Seeded synthetic dataset generator (scoring arrives in milestone 4) |
| `fixtures/` | Committed synthetic smoke dataset (see [fixtures/README.md](fixtures/README.md)) |
| `docs/` | Plan, status, architecture, security, API, ADRs |

`apps/worker`, `packages/agents` and `packages/providers` arrive in milestone 2.

## Docs

- [docs/STATUS.md](docs/STATUS.md): what is built and verified, with real command output.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): data flow, schema and key decisions.
- [docs/SECURITY.md](docs/SECURITY.md): threat model, redaction limits and known gaps.
- [docs/API.md](docs/API.md): endpoints and error format.
- [docs/ADRs](docs/ADRs): architecture decision records.
- [docs/audit](docs/audit): the milestone 1 adversarial audit and its remediation report.

## License

MIT. See [LICENSE](LICENSE).
