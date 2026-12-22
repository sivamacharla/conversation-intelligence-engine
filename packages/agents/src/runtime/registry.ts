import type { AgentDefinition } from './agent';

/** The fixed set of agents a worker may run. Unknown names are refused rather than guessed. */
export class AgentRegistry {
  private readonly agents = new Map<string, AgentDefinition<never, never, unknown>>();

  register<I, O, R>(agent: AgentDefinition<I, O, R>): this {
    if (this.agents.has(agent.name)) throw new Error(`agent ${agent.name} is already registered`);
    this.agents.set(agent.name, agent as unknown as AgentDefinition<never, never, unknown>);
    return this;
  }

  get(name: string): AgentDefinition<never, never, unknown> {
    const agent = this.agents.get(name);
    if (!agent) throw new Error(`unknown agent ${name}`);
    return agent;
  }

  names(): string[] {
    return [...this.agents.keys()].sort();
  }
}
