# ADR 0002: Custom agent runtime instead of LangChain or LangGraph

- Status: accepted. Implemented in milestone 2 (`packages/agents`, `apps/worker`). Differences from
  the plan below: agents have no tools or capabilities at all (the model returns one JSON object per
  step), and the critic's bound is `criticRounds` (0-3) of regeneration for failed fields only.
- Date: 2026-12-20

## Context

The pipeline (discovery, extraction, critic, analytics, planner and executor) needs:

- per-task budgets, timeouts and bounded retries;
- durable state that survives worker crashes;
- idempotent side effects;
- strict tenant scoping;
- an auditable record of every model call.

General-purpose agent frameworks give flexible graphs and tool loops. Their defaults favour open-ended
agent-to-agent execution and in-memory state, and they add a large dependency surface.

## Decision

Build a small, typed runtime:

- **Agents:** `Agent<I, O>` declares a version, input and output Zod schemas, allowed capabilities,
  a timeout, a budget and a retry policy.
- **Context:** `AgentContext` carries the tenant, run and task IDs, source references, an
  `AbortSignal`, a trace logger and read-only data access.
- **Orchestration:** a fixed DAG over persisted `AgentRun` and `AgentTask` rows, using the
  compare-and-set transitions defined in `@cie/contracts`. Agents never call other agents directly.
  The critic can ask for at most N re-extractions (configurable); after that the field is marked uncertain.
- **Providers:** a provider returns validated structured output, token usage, model metadata and an
  error class (transient, permanent or policy).

## Consequences

- More code to own, but every loop bound, retry and state transition is explicit and unit-testable.
- No hidden prompt templates or tool loops. Each prompt and schema has a version that goes into cache keys.
- We give up framework integrations (vector stores, tracing UIs) and add the ones we need ourselves.
