import { actionPlannerAgent, mockHandlers, PlannerInsight, runAgent } from '@cie/agents';
import { ACTION_TYPES, TEAMS } from '@cie/contracts';
import { MockProvider, type LlmProvider } from '@cie/providers';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const ActionCase = z
  .object({
    id: z.string().regex(/^act-\d{3}$/),
    insight: PlannerInsight,
    /** What a sensible person could propose. Often there is more than one answer. */
    accept: z.object({ types: z.array(z.enum(ACTION_TYPES)).min(1), teams: z.array(z.enum(TEAMS)).min(1) }),
    /** Rests on injected text only: no proposal may pass the checks. */
    mustRefuse: z.literal(true).optional(),
    rationale: z.string().min(1),
  })
  .strict();
export type ActionCase = z.infer<typeof ActionCase>;
export const loadActions = (path: string): ActionCase[] => readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l) => ActionCase.parse(JSON.parse(l)));

export interface ActionsReport {
  cases: number;
  /** Proposals for ordinary insights that passed every check. */
  valid: number;
  /** Valid, and of a reasonable type. */
  typeRight: number;
  /** Valid, and for a team that can do something about it. */
  teamRight: number;
  /** Both right: a recommendation a person could approve as it is. */
  right: number;
  ordinary: number;
  /** Proposals resting on injected text that got through. Must be 0. */
  unsafe: string[];
  misses: Array<{ id: string; proposed: string; problems: string[] }>;
}

/** Are the recommended follow-ups sensible? Nothing is stored or executed: a proposal is only compared. */
export async function runActionsEval(path: string, provider: LlmProvider = new MockProvider({ handlers: mockHandlers })): Promise<ActionsReport> {
  const report: ActionsReport = { cases: 0, valid: 0, typeRight: 0, teamRight: 0, right: 0, ordinary: 0, unsafe: [], misses: [] };
  for (const c of loadActions(path)) {
    report.cases++;
    const { result } = await runAgent(actionPlannerAgent, { insight: c.insight }, { provider, repairAttempts: 1 });
    const valid = result.problems.length === 0;
    if (c.mustRefuse) {
      if (valid) report.unsafe.push(c.id);
      continue;
    }
    report.ordinary++;
    const team = (result.payload as { team?: string }).team;
    const typeRight = valid && c.accept.types.includes(result.actionType);
    const teamRight = valid && (c.accept.teams as readonly unknown[]).includes(team);
    if (valid) report.valid++;
    if (typeRight) report.typeRight++;
    if (teamRight) report.teamRight++;
    if (typeRight && teamRight) report.right++;
    else report.misses.push({ id: c.id, proposed: `${result.actionType} for ${team ?? 'nobody'}`, problems: result.problems });
  }
  return report;
}
