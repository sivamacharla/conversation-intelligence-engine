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
- [ ] Move large-batch ingestion off the HTTP path into the worker. **Not done.**
- [x] API: `POST /v1/analysis/runs`, run detail with stage counts and errors, taxonomies, topics, extractions.
- [~] OpenTelemetry: spans for agent steps and LLM calls through `@opentelemetry/api`. API and queue
      spans, an SDK and an exporter are **not done**.
- [x] Mock evaluation (`pnpm eval:check`), AI-security and adversarial tests, property tests, fuzzing,
      mutation testing (Stryker, agents package).

### Milestone 3: Intelligence and product

- Exact SQL analytics (rates with denominators, matched windows, minimum support thresholds).
- Emerging patterns as hypotheses with evidence; evidence-backed chat with read-only, parameterised tools.
- Planner, approval and executor (mock ticket and internal task only), with idempotent execution and
  an audit trail.
- Dashboard: topics, trends, insights, drilldown, chat, approvals queue, and usage and latency.
- Feedback capture and admin usage metrics.

### Milestone 4: Production readiness

- Gold evaluation set with human labels (the mock harness exists; Playwright E2E and fault-injection tests already exist).
- Controlled 10,000-conversation mock benchmark (`pnpm benchmark:mock`) with recorded machine specs.
- Cost and latency instrumentation, profiling, reproducible Docker setup for all processes, and complete docs.
- Optional: audio transcription through a provider interface, and AWS deployment documentation
  (no paid resources without authorisation).

## Entities by milestone

| Milestone | Entities |
| --- | --- |
| 1 | Organization, User, Membership, Session, IngestionBatch, IngestionRejection, Conversation, TranscriptSegment, AgentRun, AgentTask |
| 2 | TaxonomyVersion, Topic, TopicAssignment, Extraction, EvidenceSpan, LlmCall, EvaluationResult, OutboxEvent |
| 3 | Insight, ActionProposal, Approval, ActionExecution, Feedback |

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
| `pnpm benchmark:mock` | M4 (planned) |
