import { answerQuestion, CHAT_ANSWER_VERSION, CHAT_PLAN_VERSION, mockHandlers } from '@cie/agents';
import { AppError, Uuid } from '@cie/contracts';
import { assertPaidCallsAllowed, claimThread, createChatToolBackend, createThread, DEFAULT_THREAD_TITLE, getThread, listThreads, maskQuestion, recentHistory, releaseThread, saveExchange, type PrismaClient } from '@cie/db';
import { createProvider, type LlmProvider } from '@cie/providers';
import { toSafeErrorLog } from '@cie/observability';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';
import type { AppConfig } from '../config';
import { requestProvider } from '../paid-calls';

const IdParams = z.object({ id: z.string() });
const NewThread = z.object({ title: z.string().max(120).optional() }).strict();
const Ask = z.object({ question: z.string().trim().min(1).max(1_000) }).strict();

/** Pages go back from the newest message; `before` is the previousCursor of the last page. */
const PageQuery = z.object({ before: z.string().min(1).max(200).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).strict();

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
    const t = await createThread(prisma, s.organizationId, s.userId, body.title ?? DEFAULT_THREAD_TITLE);
    reply.code(201);
    return { id: t.id, title: t.title, createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString() };
  });

  app.get('/v1/chat/threads', { preHandler: use }, async (request) => {
    const s = sessionOf(request);
    return { items: await listThreads(prisma, s.organizationId, s.userId) };
  });

  app.get('/v1/chat/threads/:id', { preHandler: use }, async (request) => {
    const s = sessionOf(request);
    const page = PageQuery.parse(request.query);
    const thread = await getThread(prisma, s.organizationId, s.userId, threadId(request.params), page);
    if (!thread) throw new AppError('not_found', 'Conversation not found.');
    return thread;
  });

  app.post(
    '/v1/chat/threads/:id/messages',
    { preHandler: use, config: { rateLimit: { max: config.rateLimit.chatPerMin, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const s = sessionOf(request);
      const id = threadId(request.params);
      // Only the owner's thread, in the caller's organization.
      if (!(await getThread(prisma, s.organizationId, s.userId, id, { limit: 1 }))) throw new AppError('not_found', 'Conversation not found.');
      const question = maskQuestion(Ask.parse(request.body ?? {}).question);
      if (!question) throw new AppError('validation_failed', 'Ask a question.');
      await assertPaidCallsAllowed(prisma, s.organizationId, base.name, base.model, config.prices);
      const claim = await claimThread(prisma, s.organizationId, s.userId, id);
      if (!claim) throw new AppError('conflict', 'A question in this conversation is still being answered. Wait for it, then ask again.');
      // The response closing before it was sent means the client is gone, whether or not its request
      // body had arrived: stop the model call and store nothing (R310).
      const controller = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      reply.raw.once('close', onClose);
      let saved = false;
      const { provider, budget, recorder } = requestProvider(prisma, config, base, request, s.organizationId, CHAT_BUDGET);
      try {
        const history = await recentHistory(prisma, s.organizationId, id);
        const outcome = await answerQuestion({ question, history }, createChatToolBackend(prisma, s.organizationId), { provider, signal: controller.signal, timeoutMs: 30_000 });
        controller.signal.throwIfAborted();
        const message = await saveExchange(prisma, {
          organizationId: s.organizationId,
          threadId: id,
          claim,
          question,
          answer: outcome.answer,
          status: outcome.status,
          toolResults: outcome.results,
          statements: outcome.statements,
          citations: outcome.citations,
          flags: outcome.flags,
          provider: base.name,
          model: base.model,
          promptVersion: `${CHAT_PLAN_VERSION}+${CHAT_ANSWER_VERSION}`,
          modelCalls: outcome.modelCalls,
        });
        saved = true;
        return { message, usage: { requests: budget.used.requests, inputTokens: budget.used.inputTokens, outputTokens: budget.used.outputTokens, estimated: base.name === 'mock' } };
      } finally {
        reply.raw.off('close', onClose);
        await recorder.flush();
        if (!saved) await releaseThread(prisma, s.organizationId, id, claim).catch((error: unknown) => request.log.warn({ err: toSafeErrorLog(error) }, 'thread claim not released; it expires by itself'));
      }
    },
  );
  done();
};
