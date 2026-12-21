/**
 * Small, explicit finite-state machines for durable status columns.
 *
 * The database layer uses `allowedFrom(to)` to perform compare-and-set updates
 * (`UPDATE ... WHERE status IN (allowedFrom)`), so an illegal or concurrent transition
 * changes zero rows instead of silently overwriting state.
 */
export interface StateMachineDefinition<S extends string> {
  readonly name: string;
  readonly states: readonly S[];
  readonly initial: S;
  readonly transitions: { readonly [K in S]: readonly S[] };
  readonly terminal: readonly S[];
}

export interface StateMachine<S extends string> extends StateMachineDefinition<S> {
  canTransition(from: S, to: S): boolean;
  assertTransition(from: S, to: S): void;
  allowedFrom(to: S): S[];
  isTerminal(state: S): boolean;
}

export class IllegalTransitionError extends Error {
  constructor(
    readonly machine: string,
    readonly from: string,
    readonly to: string,
  ) {
    super(`${machine}: illegal transition ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
  }
}

export function defineStateMachine<S extends string>(def: StateMachineDefinition<S>): StateMachine<S> {
  for (const state of def.states) {
    if (!(state in def.transitions)) throw new Error(`${def.name}: missing transitions for ${state}`);
  }
  for (const terminal of def.terminal) {
    if (def.transitions[terminal].length > 0) {
      throw new Error(`${def.name}: terminal state ${terminal} must not have outgoing transitions`);
    }
  }
  return {
    ...def,
    canTransition: (from, to) => def.transitions[from].includes(to),
    assertTransition(from, to) {
      if (!def.transitions[from].includes(to)) throw new IllegalTransitionError(def.name, from, to);
    },
    allowedFrom: (to) => def.states.filter((s) => def.transitions[s].includes(to)),
    isTerminal: (state) => def.terminal.includes(state),
  };
}

export const INGESTION_BATCH_STATUSES = [
  'received',
  'processing',
  'completed',
  'completed_with_errors',
  'failed',
] as const;
export type IngestionBatchStatus = (typeof INGESTION_BATCH_STATUSES)[number];

export const ingestionBatchMachine = defineStateMachine<IngestionBatchStatus>({
  name: 'IngestionBatch',
  states: INGESTION_BATCH_STATUSES,
  initial: 'received',
  transitions: {
    received: ['processing', 'failed'],
    processing: ['completed', 'completed_with_errors', 'failed'],
    completed: [],
    completed_with_errors: [],
    failed: [],
  },
  terminal: ['completed', 'completed_with_errors', 'failed'],
});

export const AGENT_RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

/** Cancellation stops new tasks from starting; it does not undo effects that already completed. */
export const agentRunMachine = defineStateMachine<AgentRunStatus>({
  name: 'AgentRun',
  states: AGENT_RUN_STATUSES,
  initial: 'queued',
  transitions: {
    queued: ['running', 'cancelled'],
    running: ['succeeded', 'failed', 'cancelled'],
    succeeded: [],
    failed: [],
    cancelled: [],
  },
  terminal: ['succeeded', 'failed', 'cancelled'],
});

export const AGENT_TASK_STATUSES = [
  'pending',
  'leased',
  'running',
  'succeeded',
  'failed_retryable',
  'failed_permanent',
  'dead_lettered',
  'cancelled',
  'skipped',
] as const;
export type AgentTaskStatus = (typeof AGENT_TASK_STATUSES)[number];

/**
 * `dead_lettered` is parked rather than terminal: an operator may replay it back to `pending`.
 * `leased -> pending` covers an expired lease (worker crashed before starting).
 */
export const agentTaskMachine = defineStateMachine<AgentTaskStatus>({
  name: 'AgentTask',
  states: AGENT_TASK_STATUSES,
  initial: 'pending',
  transitions: {
    pending: ['leased', 'cancelled', 'skipped'],
    leased: ['running', 'pending', 'cancelled'],
    running: ['succeeded', 'failed_retryable', 'failed_permanent', 'cancelled'],
    failed_retryable: ['pending', 'dead_lettered'],
    dead_lettered: ['pending'],
    succeeded: [],
    failed_permanent: [],
    cancelled: [],
    skipped: [],
  },
  terminal: ['succeeded', 'failed_permanent', 'cancelled', 'skipped'],
});
