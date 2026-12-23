/** Every answer this system asks for can be held to its schema by both paid providers. */
import { strictSchema } from '@cie/providers';
import { describe, expect, it } from 'vitest';
import { actionPlannerAgent, composerAgent, criticAgent, discoveryAgent, extractionAgent, mockHandlers, plannerAgent } from '../src';

const plannerAnswer = async (question: string) => mockHandlers['chat.plan']!({ question, history: [] }, { fault: undefined } as never);
const agents = [discoveryAgent, extractionAgent, criticAgent, plannerAgent, composerAgent, actionPlannerAgent];

describe.each(agents.map((a) => [a.name, a.asks ?? a.output] as const))('%s', (_name, asked) => {
  it.each(['openai', 'bedrock'] as const)('%s', (target) => {
    const schema = strictSchema(asked, target);
    expect(schema).not.toBeNull();
    const text = JSON.stringify(schema!.json);
    expect(text).not.toMatch(/"(?:oneOf|allOf|not|\$ref|\$schema|default)":/);
    if (target === 'bedrock') expect(text).not.toMatch(/"(?:min|max|exclusiveM|multipleOf)\w*":/);
    // Bedrock's limits for one schema on models before Claude 5.6.
    expect(text.split('"anyOf"').length - 1).toBeLessThanOrEqual(16);
  });
});

it('what the mock answers fits what is asked for, so asking more exactly loses nothing', async () => {
  const plan = (await plannerAnswer('Which product has the highest unresolved rate?')) as { calls: unknown[] };
  expect(plan.calls.length).toBeGreaterThan(0);
  expect(plannerAgent.asks!.safeParse(plan).success).toBe(true);
  expect(plannerAgent.asks!.safeParse({ ...plan, calls: [{ tool: 'topic_overview', args: { sql: 'select 1' } }] }).success).toBe(false);
});
