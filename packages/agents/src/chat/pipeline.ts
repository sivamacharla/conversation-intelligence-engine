import type { VerifiedStatement } from '@cie/contracts';
import { LIMITATIONS } from '@cie/contracts';
import { trace } from '@opentelemetry/api';
import { runAgent, type AgentContext } from '../runtime/agent';
import { composerAgent, plannerAgent, type PlannedCall } from './agents';
import { renderAnswer, renderStatement, scopeStatement, supportedClaims } from './statements';
import type { ChatToolBackend, ToolResult } from './tools';
import { checkAnswer, INSUFFICIENT_INTRO, NO_RESULT_ANSWER, verifyClaims } from './verify';

export type ChatStatus = 'answered' | 'insufficient_evidence' | 'declined' | 'failed';

export interface ChatOutcome {
  status: ChatStatus;
  answer: string;
  /** Each sentence of the answer with the facts or quote behind it. */
  statements: VerifiedStatement[];
  results: ToolResult[];
  calls: PlannedCall[];
  /** Ids the answer cites. */
  citations: string[];
  flags: string[];
  modelCalls: number;
}

const tracer = trace.getTracer('cie.chat');

export const DECLINED_ANSWER = 'I can only answer questions about this organization\'s analysed conversations, using read-only analytics. I cannot change data, contact anyone or reveal personal information.';

const CAUSAL_QUESTION = /\b(why|reasons?|cause[sd]?|because|due to|driv(?:e|es|en|ing)|explain|lead(?:s|ing)? to)\b/i;
const FALLBACK_LINES = 8;

const limitation = (code: keyof typeof LIMITATIONS): VerifiedStatement => ({ type: 'limitation', text: LIMITATIONS[code], citation: null, facts: [], evidence: null });

/** Puts the period and coverage of every cited result first, so no number is read without them. */
function withScope(statements: VerifiedStatement[], results: readonly ToolResult[]): VerifiedStatement[] {
  const cited = new Set(statements.map((s) => s.citation));
  const scopes = results.filter((r) => cited.has(r.id)).flatMap((r) => scopeStatement(r) ?? []);
  return [...scopes, ...statements];
}

/** A deterministic answer from the results alone, used when a model's claims do not verify. */
export function groundedStatements(results: readonly ToolResult[]): VerifiedStatement[] {
  const claims = results.filter((r) => !r.insufficient).flatMap((r) => supportedClaims(r).slice(0, FALLBACK_LINES));
  return withScope(verifyClaims(claims, results).statements.slice(0, FALLBACK_LINES), results);
}
export const groundedAnswer = (results: readonly ToolResult[]): string => renderAnswer(groundedStatements(results)) || NO_RESULT_ANSWER;

function insufficient(results: readonly ToolResult[]): { answer: string; statements: VerifiedStatement[] } {
  const statements = results.flatMap((r) => scopeStatement(r) ?? []);
  return statements.length ? { answer: [INSUFFICIENT_INTRO, renderAnswer(statements)].join('\n'), statements } : { answer: NO_RESULT_ANSWER, statements: [] };
}

/**
 * Plans tool calls, runs them through the server's read-only backend, lets the model choose which
 * verified facts answer the question, and writes the answer from those facts. The model never sees
 * SQL, never writes a number or a sentence, and cannot cause any effect.
 */
export async function answerQuestion(input: { question: string; history: Array<{ role: 'user' | 'assistant'; content: string }> }, backend: ChatToolBackend, ctx: AgentContext): Promise<ChatOutcome> {
  return tracer.startActiveSpan('chat answer', async (span): Promise<ChatOutcome> => {
    try {
      const history = input.history.slice(-6).map((h) => ({ role: h.role, content: h.content.slice(0, 500) }));
      const plan = await runAgent(plannerAgent, { question: input.question, history }, ctx);
      let modelCalls = plan.calls;
      const flags: string[] = [];
      if (plan.problems.length) flags.push('invalid_tool_arguments_dropped');
      if (plan.result.decline) return { status: 'declined', answer: DECLINED_ANSWER, statements: [], results: [], calls: [], citations: [], flags, modelCalls };
      const results: ToolResult[] = [];
      let evidenceNo = 0;
      for (const [i, call] of plan.result.calls.entries()) {
        ctx.signal?.throwIfAborted();
        const r = await backend.run(call.tool, call.args);
        results.push({ ...r, id: `r${i + 1}`, tool: call.tool, args: call.args, evidence: r.evidence.map((e) => ({ ...e, id: `e${++evidenceNo}` })) });
      }
      // Quotes are checked once more against the stored transcript of the caller's organization.
      const rejected = new Set(evidenceNo ? await backend.rejectEvidence(results.flatMap((r) => r.evidence)) : []);
      if (rejected.size) {
        flags.push('evidence_rejected');
        for (const r of results) r.evidence = r.evidence.filter((e) => !rejected.has(e.id));
      }
      span.setAttributes({ 'chat.tool_calls': results.length });
      const base = { results, calls: plan.result.calls };
      const finish = (status: ChatStatus, answer: string, statements: VerifiedStatement[]): ChatOutcome => ({ status, answer, statements, ...base, citations: [...new Set(statements.flatMap((s) => s.citation ?? []))], flags, modelCalls });
      if (!results.length || results.every((r) => r.insufficient)) {
        const i = insufficient(results);
        return finish('insufficient_evidence', i.answer, i.statements);
      }
      const composed = await runAgent(composerAgent, { question: input.question, results }, { ...ctx, repairAttempts: 1 });
      modelCalls += composed.calls;
      let statements: VerifiedStatement[];
      if (composed.result.ok && composed.result.status === 'insufficient_evidence') {
        const i = insufficient(results);
        return finish('insufficient_evidence', i.answer, i.statements);
      }
      if (composed.result.ok) statements = withScope(composed.result.statements, results);
      else {
        flags.push('fallback_used');
        statements = groundedStatements(results);
      }
      // A question about causes gets the facts plus a plain statement that they do not show a cause.
      if (CAUSAL_QUESTION.test(input.question) && !statements.some((s) => s.text === LIMITATIONS.causation)) statements.push(limitation('causation'));
      const answer = renderAnswer(statements);
      if (!checkAnswer(answer, results).ok) {
        // Cannot happen by construction; if it does, show nothing rather than something unverified.
        flags.push('verification_failed');
        return finish('failed', INSUFFICIENT_INTRO, []);
      }
      return finish('answered', answer, statements);
    } finally {
      span.end();
    }
  });
}

export { renderStatement };
