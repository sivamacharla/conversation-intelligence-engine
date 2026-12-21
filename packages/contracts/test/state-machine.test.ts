import { describe, expect, it } from 'vitest';
import {
  agentRunMachine,
  agentTaskMachine,
  defineStateMachine,
  IllegalTransitionError,
  ingestionBatchMachine,
} from '../src/state-machine';

describe('ingestionBatchMachine', () => {
  it('allows the happy path and failure from any non-terminal state', () => {
    expect(ingestionBatchMachine.canTransition('received', 'processing')).toBe(true);
    expect(ingestionBatchMachine.canTransition('processing', 'completed')).toBe(true);
    expect(ingestionBatchMachine.canTransition('processing', 'completed_with_errors')).toBe(true);
    expect(ingestionBatchMachine.canTransition('received', 'failed')).toBe(true);
    expect(ingestionBatchMachine.canTransition('processing', 'failed')).toBe(true);
  });

  it('never leaves a terminal state', () => {
    for (const terminal of ingestionBatchMachine.terminal) {
      for (const to of ingestionBatchMachine.states) {
        expect(ingestionBatchMachine.canTransition(terminal, to)).toBe(false);
      }
    }
  });

  it('cannot skip processing', () => {
    expect(ingestionBatchMachine.canTransition('received', 'completed')).toBe(false);
    expect(() => ingestionBatchMachine.assertTransition('received', 'completed')).toThrow(IllegalTransitionError);
  });

  it('computes the compare-and-set source states for a target', () => {
    expect(ingestionBatchMachine.allowedFrom('failed').sort()).toEqual(['processing', 'received']);
    expect(ingestionBatchMachine.allowedFrom('received')).toEqual([]);
  });
});

describe('agentRunMachine', () => {
  it('lets a queued run be cancelled before it starts', () => {
    expect(agentRunMachine.canTransition('queued', 'cancelled')).toBe(true);
    expect(agentRunMachine.canTransition('cancelled', 'running')).toBe(false);
  });
});

describe('agentTaskMachine', () => {
  it('bounds retries through failed_retryable and parks exhausted tasks in dead_lettered', () => {
    expect(agentTaskMachine.canTransition('running', 'failed_retryable')).toBe(true);
    expect(agentTaskMachine.canTransition('failed_retryable', 'pending')).toBe(true);
    expect(agentTaskMachine.canTransition('failed_retryable', 'dead_lettered')).toBe(true);
    expect(agentTaskMachine.isTerminal('dead_lettered')).toBe(false);
    expect(agentTaskMachine.canTransition('dead_lettered', 'pending')).toBe(true);
  });

  it('returns an expired lease to pending but never re-runs a succeeded task', () => {
    expect(agentTaskMachine.canTransition('leased', 'pending')).toBe(true);
    expect(agentTaskMachine.canTransition('succeeded', 'pending')).toBe(false);
  });
});

describe('defineStateMachine', () => {
  it('rejects definitions where a terminal state has outgoing transitions', () => {
    expect(() =>
      defineStateMachine<'a' | 'b'>({
        name: 'bad',
        states: ['a', 'b'],
        initial: 'a',
        transitions: { a: ['b'], b: ['a'] },
        terminal: ['b'],
      }),
    ).toThrow(/terminal state b/);
  });
});
