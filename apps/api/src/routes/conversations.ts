import { AppError, ConversationListQuery, Uuid } from '@cie/contracts';
import { conversationFacets, getConversation, listConversations, type PrismaClient } from '@cie/db';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { requirePermission, sessionOf } from '../auth';

const IdParams = z.object({ id: z.string() });
const FacetsQuery = z.object({ batchId: z.uuid().optional() });

export const conversationRoutes: FastifyPluginCallback<{ prisma: PrismaClient }> = (app, { prisma }, done) => {
  const guard = requirePermission('conversation:read');

  app.get('/v1/conversations', { preHandler: guard }, async (request) => {
    const query = ConversationListQuery.parse(request.query);
    return listConversations(prisma, sessionOf(request).organizationId, query);
  });

  app.get('/v1/conversations/facets', { preHandler: guard }, async (request) => {
    const { batchId } = FacetsQuery.parse(request.query);
    return conversationFacets(prisma, sessionOf(request).organizationId, batchId);
  });

  app.get('/v1/conversations/:id', { preHandler: guard }, async (request) => {
    const { id } = IdParams.parse(request.params);
    // A malformed id and another tenant's id get the same answer as a missing one.
    const conversation = Uuid.safeParse(id).success ? await getConversation(prisma, sessionOf(request).organizationId, id) : null;
    if (!conversation) throw new AppError('not_found', 'Conversation not found.');
    return conversation;
  });
  done();
};
