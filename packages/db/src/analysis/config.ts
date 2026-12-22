import { z } from 'zod';

/** What a run was asked to do, stored in agent_runs.config when it is created. */
export const RunConfig = z.object({
  requestHash: z.string(),
  conversationIds: z.array(z.uuid()).min(1),
  taxonomyVersionId: z.uuid().nullable(),
  options: z.object({ sampleSize: z.number().int(), maxTopics: z.number().int(), criticRounds: z.number().int(), seed: z.number().int() }),
  budget: z.object({ maxRequests: z.number().int(), maxTokens: z.number().int(), maxCostUsd: z.number().positive().optional() }),
  /** The provider the run was created for. A worker configured differently refuses it. */
  provider: z.enum(['mock', 'openai', 'bedrock']),
  model: z.string(),
  /** Prompt versions and hashes used by this run (absent on runs created before they were recorded). */
  prompts: z.array(z.object({ agent: z.string(), version: z.string(), sha256: z.string() })).optional(),
});
export type RunConfig = z.infer<typeof RunConfig>;

export const DiscoverInput = z.object({}).strict();
export const ExtractInput = z.object({ conversationIds: z.array(z.uuid()).min(1), taxonomyVersionId: z.uuid() }).strict();
export type ExtractInput = z.infer<typeof ExtractInput>;

export const STAGES = ['discover', 'extract'] as const;
export type Stage = (typeof STAGES)[number];

export const TASK_TOPIC = 'agent_task.ready';
export const ANALYSIS_KIND = 'analysis';
export const ANALYSIS_SCHEMA_VERSION = 'analysis.v1';
