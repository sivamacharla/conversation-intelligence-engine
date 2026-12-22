import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { agentRunMachine, agentTaskMachine, ingestionBatchMachine, IllegalTransitionError, type StateMachine } from '../src';

const RUNS = Number(process.env.CIE_FUZZ_RUNS ?? 200);

async function check<S extends string>(machine: StateMachine<S>) {
  await fc.assert(
    fc.property(fc.array(fc.constantFrom(...machine.states), { maxLength: 30 }), (attempts) => {
      let state = machine.initial;
      for (const to of attempts) {
        const allowed = machine.canTransition(state, to);
        expect(machine.allowedFrom(to).includes(state)).toBe(allowed);
        if (allowed) state = to;
        else expect(() => machine.assertTransition(state, to)).toThrow(IllegalTransitionError);
        if (machine.isTerminal(state)) expect(machine.states.some((s) => machine.canTransition(state, s))).toBe(false);
      }
    }),
    { numRuns: RUNS },
  );
}

describe('property: state machines', () => {
  it('random walks agree between canTransition, allowedFrom and assertTransition; terminal states stay put', async () => {
    await check(ingestionBatchMachine);
    await check(agentRunMachine);
    await check(agentTaskMachine);
  });

  it('every task state can reach a terminal state, so no task can be stranded', async () => {
    for (const start of agentTaskMachine.states) {
      const seen = new Set([start]);
      const queue = [start];
      while (queue.length) {
        for (const next of agentTaskMachine.transitions[queue.shift()!]) {
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
      expect([...seen].some((s) => agentTaskMachine.isTerminal(s)), start).toBe(true);
    }
  });
});
