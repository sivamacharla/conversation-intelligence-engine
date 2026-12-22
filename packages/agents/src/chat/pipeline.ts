import { trace } from '@opentelemetry/api';
import { runAgent, type AgentContext } from '../runtime/agent';
import { composerAgent, plannerAgent, type PlannedCall } from './agents';
import { checkAnswer } from './verify';
import type { ChatToolBackend, ToolResult } from './tools';

export type ChatStatus = 'answered' | 'insufficient_evidence' | 'declined' | 'failed';

export interface ChatOutcome {
  status: ChatStatus;
  answer: string;
  results: ToolResult[];
  calls: PlannedCall[];
  /** Ids the answer cites. */
  citations: string[];
  flags: string[];
  modelCalls: number;
}

const tracer = trace.getTracer('cie.chat');

export const DECLINED_ANSWER = 'I can only answer questions about this organization\'s analysed conversations, using read-only analytics. I cannot change data, contact anyone or reveal personal information.';

/**
 * A deterministic answer built from tool summaries and quotes. Used when the model's answer cites
 * something that does not exist or states a number the tools did not return; every number here
 * comes from the results by construction.
 */
export function groundedAnswer(results: ToolResult[]): string {
  const lines = results.map((r) => `${r.summary} [${r.id}]`);
  const quotes = results.flatMap((r) => r.evidence).slice(0, 3).map((e) => `“${e.quote}” (conversation ${e.externalId}) [${e.id}]`);
  return [...lines, ...(quotes.length ? ['Examples:', ...quotes] : [])].join('\n');
}

function insufficientAnswer(results: ToolResult[]): string {
  return results.length
    ? `There is not enough evidence to answer reliably. ${results.map((r) => `${r.summary} [${r.id}]`).join(' ')}`
    : 'There is not enough evidence to answer: no tool returned data for this question.';
}

/**
 * Plans tool calls, runs them through the server's read-only backend, composes an answer and
 * verifies it. The model never sees raw SQL and cannot cause any effect; a fabricated statistic or
 * citation is replaced by a deterministic answer from the results.
 */
export async function answerQuestion(input: { question: string; history: Array<{ role: 'user' | 'assistant'; content: string }> }, backend: ChatToolBackend, ctx: AgentContext): Promise<ChatOutcome> {
  return tracer.startActiveSpan('chat answer', async (span): Promise<ChatOutcome> => {
    try {
      const history = input.history.slice(-6).map((h) => ({ role: h.role, content: h.content.slice(0, 500) }));
      const plan = await runAgent(plannerAgent, { question: input.question, history }, ctx);
      let modelCalls = plan.calls;
      const flags: string[] = [];
      if (plan.problems.length) flags.push('invalid_tool_arguments_dropped');
      if (plan.result.decline) return { status: 'declined', answer: DECLINED_ANSWER, results: [], calls: [], citations: [], flags, modelCalls };
      const results: ToolResult[] = [];
      let evidenceNo = 0;
      for (const [i, call] of plan.result.calls.entries()) {
        const r = await backend.run(call.tool, call.args);
        results.push({ ...r, id: `r${i + 1}`, tool: call.tool, args: call.args, evidence: r.evidence.map((e) => ({ ...e, id: `e${++evidenceNo}` })) });
      }
      span.setAttributes({ 'chat.tool_calls': results.length });
      if (!results.length || results.every((r) => r.insufficient)) {
        return { status: 'insufficient_evidence', answer: insufficientAnswer(results), results, calls: plan.result.calls, citations: results.map((r) => r.id), flags, modelCalls };
      }
      const composed = await runAgent(
        composerAgent,
        { question: input.question, results: results.map((r) => ({ id: r.id, tool: r.tool, summary: r.summary, data: { ...(r.data as object), facts: r.facts }, evidence: r.evidence.map((e) => ({ id: e.id, quote: e.quote, externalId: e.externalId })) })) },
        { ...ctx, repairAttempts: 1 },
      );
      modelCalls += composed.calls;
      let answer = composed.result.answer;
      let status: ChatStatus = composed.result.status;
      if (!composed.result.check.ok) {
        flags.push('fallback_used');
        answer = groundedAnswer(results);
        status = 'answered';
      }
      const final = checkAnswer(answer, results);
      if (!final.ok) {
        // Should not happen: the grounded answer uses result summaries only. Fail closed.
        return { status: 'failed', answer: insufficientAnswer(results), results, calls: plan.result.calls, citations: [], flags: [...flags, 'verification_failed'], modelCalls };
      }
      const citations = [...new Set([...answer.matchAll(/\[(r\d+|e\d+)\]/g)].map((m) => m[1]!))];
      return { status, answer, results, calls: plan.result.calls, citations, flags, modelCalls };
    } finally {
      span.end();
    }
  });
}
