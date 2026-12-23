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
      milestone 3 round, web app since milestone 4).
- [x] API: `POST /v1/analysis/runs`, run detail with stage counts and errors, taxonomies, topics, extractions.
- [x] OpenTelemetry: API request spans, trace context through the outbox and queue into worker job
      spans, agent and LLM spans; opt-in trace SDK with an OTLP/HTTP exporter (done in the milestone 3 round).
- [x] Mock evaluation (`pnpm eval:check`), AI-security and adversarial tests, property tests, fuzzing,
      mutation testing (Stryker, agents package).

### Milestone 3: Intelligence and product (merged as `bad1d6b`)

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
- [~] Gold evaluation set: 33 hard cases (extended in milestone 4) with labels and metrics (`pnpm eval:gold`). Labels are
      AI-drafted and **not yet reviewed by a person**; real-model accuracy is not measured.

### Milestone 4: Grounding, recovery and production readiness (implemented locally, in review)

- [x] Audit of `bad1d6b`; every claimed defect reproduced with a failing test before it was fixed (M301-M316, R301-R315).
- [x] Chat answers built from claims: code writes and checks every sentence; corrections for many comparisons.
- [x] Leases, heartbeats, fencing, bounded attempts, cancellation and reconciliation for every kind of
      background work; dead letters; tests that stop the process between the steps and with real kills.
- [x] Audio transcription behind a provider interface: deterministic mock by default, one opt-in adapter
      (tested against a fake server only).
- [x] Evaluation: development set of 73 cases, separate held-out set of 42, 54 statement checks, a
      comparison harness for real models that cannot spend without an explicit cap.
- [x] Spending limits per organization and day/month, reserved before each call; model routes by purpose.
- [x] Password accounts, invitations, members, audit trail, retention, export and deletion; rate limits
      shared through Redis; content security policy.
- [x] Benchmarks up to 100,000 conversations, with query plans and the indexes they led to.
- [x] Production containers for every process, backup and restore, a smoke test with faults, an AWS design.
- [ ] **Human review of the evaluation labels** (needs people; prepared in `fixtures/gold/README.md`).
- [ ] **Any real-model or real-transcription measurement** (needs approval and a budget).
- [ ] **A public or cloud deployment** (needs authorisation).
- [x] Release review of `525eaa7`: N401-N410 and P401-P414 reproduced and fixed, a third evaluation set with a blind
      review tool, resumable model comparison, no known vulnerability in production dependencies.
- [ ] Prisma 7 upgrade, single sign-on and a second factor, object storage for uploads, scheduled
      off-site backups, an outside security review.

## Entities by milestone

| Milestone | Entities |
| --- | --- |
| 1 | Organization, User, Membership, Session, IngestionBatch, IngestionRejection, Conversation, TranscriptSegment, AgentRun, AgentTask |
| 2 | TaxonomyVersion, Topic, TopicAssignment, Extraction, EvidenceSpan, LlmCall, EvaluationResult, OutboxEvent |
| 3 | Insight, ActionProposal (approval recorded on the proposal), ActionExecution, MockTicket, AuditEvent, Feedback, ChatThread, ChatMessage, IngestionJob |
| 4 | OrganizationLimits, OrganizationUsage, LlmReservation, Invitation, AudioJob, DeletionMarker |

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
| `pnpm eval:heldout`, `pnpm eval:report`, `pnpm eval:models`, `pnpm benchmark:mock` | M4 |
| `node scripts/smoke-prod.mjs`, `scripts/backup.mjs`, `scripts/restore.mjs` | M4 |
