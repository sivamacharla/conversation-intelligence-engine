# Implementation plan

This is the working plan for `conversation-intelligence-engine`. It is a plan, not a record of
completed work: see [STATUS.md](STATUS.md) for what is actually built and verified.

The project is an independent portfolio project. It is not made by, endorsed by, or connected to any
company. All transcript data is synthetic.

## Guiding rules

- Build one working vertical slice first, then deepen it. Never advance past a failing blocking check.
- Every number shown in the UI or docs comes from a computation over persisted data, or from a
  command whose output is recorded. Nothing is hardcoded or estimated.
- Mock provider by default. Real providers are opt-in and budget-capped, and are never used silently.
- Transcript text is untrusted data. It is redacted before it is stored, and it is never treated as
  instructions.
- Every tenant-owned row carries `organization_id`, and every query filters on it.

## Milestones

### Milestone 1: Foundation (vertical slice: upload, persist, view)

- [x] Inspect the toolchain; bootstrap a pnpm workspace (pinned versions, committed lockfile).
- [x] `packages/contracts`: shared Zod DTOs, error codes, and state machines for batch, run and task status.
- [x] `packages/observability`: pino logger with header redaction, PII scrubbing and correlation IDs.
- [x] `packages/ingestion`: format detection, streaming CSV and JSONL parsing, validation, UTC
      normalisation, speaker normalisation, segmentation with offsets, redaction, hashing.
- [x] `packages/evals`: seeded synthetic fixture generator (100/1,000/10,000) with ground-truth labels.
- [x] `packages/db`: Prisma schema and SQL migrations (the pgvector extension is enabled in milestone 2,
      when embeddings arrive), tenant-scoped ingestion sink, compare-and-set status transitions, idempotent seed.
- [x] `apps/api`: Fastify with demo session auth, role and tenant guards, ingestion and conversation
      endpoints, consistent errors, rate limits and CORS.
- [x] `apps/web`: demo login, ingestion drop zone, batch list and detail, conversation explorer and detail.
- [x] Tests: malformed input, duplicates and replay, conflicts, tenant isolation, PII absence
      (database, API responses, logs), state transitions, fresh-database migration.
- [x] CI workflow file (lint, typecheck, unit, integration with Postgres, build). Passed on GitHub for `6d215d5`.

### Milestone 2: Custom AI engine

- [x] Provider contract plus a deterministic mock provider (clearly labelled), with an opt-in OpenAI adapter
      and an optional Bedrock adapter behind the same contract. Hard budgets, and no secrets in logs.
      (The OpenAI and Bedrock adapters are tested against fakes only.)
- [x] Agent runtime: typed agent definitions, a registry, deterministic review, bounded repair; a fixed
      two-stage workflow over persisted runs and tasks.
- [x] Discovery agent (stratified sampling, bounded batches, deterministic topic merge, versioned taxonomy).
- [x] Extraction agent (schema-validated fields with exact evidence spans).
- [x] Critic (deterministic span verification plus pass/fail/uncertain, bounded re-extraction).
- [x] Redis and BullMQ worker, a transactional outbox, idempotency keys, leases, and a dead-letter state
      with replay.
- [x] Move large-batch ingestion off the HTTP path into the worker (`POST /v1/ingestion/jobs`, done in the
      milestone 3 round; the web app still uses the synchronous path).
- [x] API: `POST /v1/analysis/runs`, run detail with stage counts and errors, taxonomies, topics, extractions.
- [x] OpenTelemetry: API request spans, trace context through the outbox and queue into worker job
      spans, agent and LLM spans; opt-in trace SDK with an OTLP/HTTP exporter (done in the milestone 3 round).
- [x] Mock evaluation (`pnpm eval:check`), AI-security and adversarial tests, property tests, fuzzing,
      mutation testing (Stryker, agents package).

### Milestone 3: Intelligence and product (built, in review on `milestone-3`)

- [x] Exact SQL analytics: topic frequency and trends, sentiment, product complaints, resolution rates,
      regional and product comparisons, time-window comparison, minimum support, Wilson intervals,
      Newcombe differences with z-tests, warnings for unequal groups and Simpson's paradox;
      denominators, window and coverage on every number; facts, verified claims and unverified
      classifications labelled apart.
- [x] Insights (rising topics, low resolution) marked confirmed only when significant; hypotheses otherwise.
- [x] Evidence-backed chat: five typed read-only tools, fixed SQL, organization-scoped, timeouts and
      limits, answer checking for numbers and citations, explicit "not enough evidence", declines unsafe
      requests, bounded context.
- [x] Planner → validator → human approval → executor (mock ticket, internal task, coaching note) → audit,
      with RBAC, expiry, idempotent single execution, duplicate prevention, retry and cancellation.
- [x] Feedback on fields, topics, insights and answers with prompt and model versions; prompt registry
      with hashes; quality by version; feedback export for evaluation sets; no automatic retraining.
- [x] Dashboard: insights page (trend charts, filters, drilldown, table views), chat, actions and approval
      queue with audit trail, feedback controls, operations page (cost, tokens, latency, queue).
- [x] Measured operations metrics; every model call (runs, chat, actions) in one ledger.
- [~] Gold evaluation set: 33 hard cases with labels and metrics (`pnpm eval:gold`). Labels are
      AI-drafted and **not yet reviewed by a person**; real-model accuracy is not measured.

### Milestone 4: Production readiness

- Human review of the gold set (two reviewers), then a budgeted real-model evaluation with your approval.
- Controlled 10,000-conversation mock benchmark (`pnpm benchmark:mock`) with recorded machine specs.
- Cost and latency instrumentation, profiling, reproducible Docker setup for all processes, and complete docs.
- Optional: audio transcription through a provider interface, and AWS deployment documentation
  (no paid resources without authorisation).

## Entities by milestone

| Milestone | Entities |
| --- | --- |
| 1 | Organization, User, Membership, Session, IngestionBatch, IngestionRejection, Conversation, TranscriptSegment, AgentRun, AgentTask |
| 2 | TaxonomyVersion, Topic, TopicAssignment, Extraction, EvidenceSpan, LlmCall, EvaluationResult, OutboxEvent |
| 3 | Insight, ActionProposal (approval recorded on the proposal), ActionExecution, MockTicket, AuditEvent, Feedback, ChatThread, ChatMessage, IngestionJob |

Entities arrive with the milestone that uses them, so every table has code and tests behind it.
`AgentRun` and `AgentTask` exist in milestone 1 because the durable state machine is part of the
foundation. The worker that drives them arrives in milestone 2.

## Verification commands

| Command | Available from |
| --- | --- |
| `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` | M1 |
| `pnpm test:integration` (needs Docker Postgres) | M1 |
| `pnpm audit:deps` | M1 |
| `pnpm test:e2e` | M1 remediation |
| `pnpm eval`, `pnpm eval:check`, `pnpm worker`, `pnpm worker:drain`, `pnpm --filter @cie/agents mutation` | M2 |
| `pnpm eval:gold` (gold set, mock provider) | M3 |
| `pnpm benchmark:mock` | M4 (planned) |
