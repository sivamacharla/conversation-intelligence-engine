import { createHash } from 'node:crypto';
import { actionPlannerAgent } from './actions';
import { composerAgent, plannerAgent } from './chat/agents';
import { criticAgent } from './agents/critic';
import { discoveryAgent } from './agents/discovery';
import { extractionAgent } from './agents/extraction';

export interface PromptVersion {
  agent: string;
  version: string;
  /** SHA-256 of the system prompt, the fixed rules and the output schema name: any edit to them changes it. */
  sha256: string;
  maxOutputTokens: number;
}

/** Every prompt this system can send, with a content hash, for traceability of outputs and feedback. */
export function promptRegistry(): PromptVersion[] {
  return [discoveryAgent, extractionAgent, criticAgent, plannerAgent, composerAgent, actionPlannerAgent].map((a) => ({
    agent: a.name,
    version: a.version,
    sha256: createHash('sha256').update([a.system, a.outputName, ...(a.rules ? [a.rules] : [])].join('\u0000')).digest('hex'),
    maxOutputTokens: a.maxOutputTokens,
  }));
}
