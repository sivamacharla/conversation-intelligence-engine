import { answerQuestion, CHAT_ANSWER_VERSION, CHAT_PLAN_VERSION, mockHandlers } from '@cie/agents';
import { AppError, Uuid } from '@cie/contracts';
import { createChatToolBackend, createThread, getThread, listThreads, llmCallRecorder, recentHistory, saveExchange, type PrismaClient } from '@cie/db';
import { BudgetTracker, createProvider, withBudget, withInstrumentation, withRetries, type LlmProvider } from '@cie/providers';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';
import type { AppConfig } from '../config';

const IdParams = z.object({ id: z.string() });
const NewThread = z.object({ title: z.string().max(120).optional() }).strict();
const Ask = z.object({ question: z.string().trim().min(1).max(1_000) }).strict();

/** Per question: at most four model requests and a token ceiling, whatever the provider. */
const CHAT_BUDGET = { maxRequests: 4, maxInputTokens: 60_000, maxOutputTokens: 4_000 };

export const chatRoutes: FastifyPluginCallback<{ prisma: PrismaClient; config: AppConfig; provider?: LlmProvider }> = (app, { prisma, config, provider: injected }, done) => {
  const use = requirePermission('chat:use');
  const base = injected ?? createProvider(config.providerConfig, { handlers: mockHandlers });

  const threadId = (params: unknown) => {
    const { id } = IdParams.parse(params);
    if (!Uuid.safeParse(id).success) throw new AppError('not_found', 'Conversation not found.');
    return id;
  };

  app.post('/v1/chat/threads', { preHandler: use }, async (request, reply) => {
    const s = sessionOf(request);
    const body = NewThread.parse(request.body ?? {});
    const t = await createThread(prisma, s.organizationId, s.userId, body.title ?? 'New conversation');
    reply.code(201);
    return { id: t.id, title: t.title, createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString() };
  });

  app.get('/v1/chat/threads', { preHandler: use }, async (request) => {
    const s = sessionOf(request);
    return { items: await listThreads(prisma, s.organizationId, s.userId) };
  });

  app.get('/v1/chat/threads/:id', { preHandler: use }, async (request) => {
    const s = sessionOf(request);
    const thread = await getThread(prisma, s.organizationId, s.userId, threadId(request.params));
    if (!thread) throw new AppError('not_found', 'Conversation not found.');
    return thread;
  });

  app.post(
    '/v1/chat/threads/:id/messages',
    { preHandler: use, config: { rateLimit: { max: config.rateLimit.chatPerMin, timeWindow: '1 minute' } } },
    async (request) => {
      const s = sessionOf(request);
      const id = threadId(request.params);
      // Only the owner's thread, in the caller's organization.
      if (!(await getThread(prisma, s.organizationId, s.userId, id))) throw new AppError('not_found', 'Conversation not found.');
      const { question } = Ask.parse(request.body ?? {});
      const history = await recentHistory(prisma, s.organizationId, id);
      const budget = new BudgetTracker(CHAT_BUDGET, config.prices);
      // Every attempt goes in the call ledger (tokens, latency, failures, cost), like analysis calls.
      const recorder = llmCallRecorder(prisma, { organizationId: s.organizationId, runId: null, id: null }, { prices: config.prices, onLost: (n) => request.log.warn({ count: n }, 'model call records lost') });
      const provider = withRetries(withBudget(withInstrumentation(base, recorder.record), budget), { maxAttempts: 2 });
      const controller = new AbortController();
      request.raw.on('close', () => {
        if (!request.raw.complete) controller.abort();
      });
      const outcome = await answerQuestion({ question, history }, createChatToolBackend(prisma, s.organizationId), { provider, signal: controller.signal, timeoutMs: 30_000 }).finally(() => recorder.flush());
      const message = await saveExchange(prisma, {
        organizationId: s.organizationId,
        threadId: id,
        question,
        answer: outcome.answer,
        status: outcome.status,
        toolResults: outcome.results.map((r) => ({ id: r.id, tool: r.tool, args: r.args, summary: r.summary, insufficient: r.insufficient, data: r.data, facts: r.facts, evidence: r.evidence })) as never,
        citations: outcome.citations,
        flags: outcome.flags,
        provider: base.name,
        model: base.model,
        promptVersion: `${CHAT_PLAN_VERSION}+${CHAT_ANSWER_VERSION}`,
        modelCalls: outcome.modelCalls,
      });
      return { message, usage: { requests: budget.used.requests, inputTokens: budget.used.inputTokens, outputTokens: budget.used.outputTokens, estimated: base.name === 'mock' } };
    },
  );
  done();
};
