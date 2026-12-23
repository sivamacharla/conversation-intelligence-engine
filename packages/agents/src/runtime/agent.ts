import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { LlmProvider } from '@cie/providers';
import type { z } from 'zod';
import { buildMessages } from '../prompts';
import type { Problem } from '../validators';

/**
 * One agent: a typed input, a typed output, a prompt, and deterministic checks. The model is called
 * through `LlmProvider` only; it gets no tools, so it cannot read or write anything itself. All
 * effects (storing results, scheduling work) happen in code after validation.
 */
export interface AgentDefinition<I, O, R = O> {
  name: string;
  version: string;
  /** Key for logs, spans, budgets and the mock's handler table. */
  purpose: string;
  input: z.ZodType<I>;
  output: z.ZodType<O>;
  outputName: string;
  /** What the model is asked for, when `output` accepts more so that review() can drop one bad part instead of losing the answer. */
  asks?: z.ZodType;
  maxOutputTokens: number;
  system: string;
  /** The fixed part of the task: definitions and instructions. Part of the prompt's hash, like `system`. */
  rules?: string;
  task(input: I): string;
  data(input: I): unknown;
  /** Checks the answer against the input and returns the cleaned result with any problems. */
  review(input: I, output: O): { result: R; problems: Problem[] };
}

export interface AgentContext {
  provider: LlmProvider;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** How many times to ask again when the checks find errors (bounded 0-2). */
  repairAttempts?: number;
  /** A more specific name for choosing the model (LLM_ROUTES), such as "extraction.revise". */
  route?: string;
}

export interface AgentOutcome<R> {
  result: R;
  problems: Problem[];
  /** Model calls made by this step (each may include provider-level retries). */
  calls: number;
}

export class AgentInputError extends Error {
  constructor(readonly agent: string, readonly issues: string[]) {
    super(`${agent}: invalid input`);
    this.name = 'AgentInputError';
  }
}

const tracer = trace.getTracer('cie.agents');

/** Repair feedback lists codes and field paths only; it never echoes model or transcript text. */
export function repairNote(problems: Problem[]): string {
  const lines = problems.filter((p) => p.severity === 'error').slice(0, 20).map((p) => `- ${p.path}: ${p.code}`);
  return `Your previous answer failed these checks. Fix them and answer again:\n${lines.join('\n')}`;
}

export async function runAgent<I, O, R>(def: AgentDefinition<I, O, R>, rawInput: unknown, ctx: AgentContext): Promise<AgentOutcome<R>> {
  const parsed = def.input.safeParse(rawInput);
  if (!parsed.success) throw new AgentInputError(def.name, parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.')}: ${i.code}`));
  const input = parsed.data;
  const repairs = Math.min(2, Math.max(0, ctx.repairAttempts ?? 1));
  return tracer.startActiveSpan(`agent ${def.name}`, async (span) => {
    span.setAttributes({ 'agent.name': def.name, 'agent.version': def.version });
    try {
      let note = '';
      for (let call = 1; ; call++) {
        const response = await ctx.provider.generate({
          purpose: def.purpose,
          ...(ctx.route ? { route: ctx.route } : {}),
          messages: buildMessages(def.system, note ? `${def.task(input)}\n\n${note}` : def.task(input), def.data(input)),
          schema: def.output,
          schemaName: def.outputName,
          ...(def.asks ? { asks: def.asks } : {}),
          maxOutputTokens: def.maxOutputTokens,
          temperature: 0,
          timeoutMs: ctx.timeoutMs ?? 60_000,
          signal: ctx.signal,
        });
        const { result, problems } = def.review(input, response.output);
        const errors = problems.filter((p) => p.severity === 'error');
        if (errors.length === 0 || call > repairs) {
          span.setAttributes({ 'agent.calls': call, 'agent.problems': problems.length, 'agent.errors': errors.length });
          return { result, problems, calls: call };
        }
        note = repairNote(errors);
      }
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.name : 'error' });
      throw error;
    } finally {
      span.end();
    }
  });
}
