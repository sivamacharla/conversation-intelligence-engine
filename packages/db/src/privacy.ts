import { AppError } from '@cie/contracts';
import type { Prisma, PrismaClient } from '@prisma/client';
import { withTxRetry } from './analysis/tx';
import { markDeleted } from './deletion';

export const REMOVED_ANSWER = 'This answer quoted conversations that have since been deleted, so it was removed.';
const DAY = 86_400_000;
/** Bookkeeping rows are kept this long after they are done; they hold ids and states, never transcript text. */
const HOUSEKEEPING_DAYS = 30;

/**
 * Deletes conversations and everything derived from their text. Segments, extractions, topic
 * assignments and evidence go by foreign key. Everything copied elsewhere is removed here, in the
 * same transaction: quotes in insights and stored chat answers, references in topics, what people
 * wrote as feedback about any of these, and the external id in finished uploads.
 *
 * The conversations are locked first, so a copy that is being written right now is either committed
 * before this looks for copies, or not written at all (see lockConversations).
 */
export async function deleteConversations(tx: Prisma.TransactionClient, organizationId: string, wanted: string[]): Promise<number> {
  if (!wanted.length) return 0;
  const locked = await tx.$queryRaw<Array<{ id: string; external_id: string }>>`SELECT id, external_id FROM conversations WHERE organization_id = ${organizationId}::uuid AND id = ANY(${wanted}::uuid[]) ORDER BY id FOR UPDATE`;
  if (!locked.length) return 0;
  const ids = locked.map((c) => c.id);
  const externalIds = locked.map((c) => c.external_id);
  const insights = await tx.$queryRaw<Array<{ id: string }>>`
    UPDATE insights SET evidence = (SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(evidence) e WHERE NOT (e->>'conversationId' = ANY(${ids}::text[])))
    WHERE organization_id = ${organizationId}::uuid AND EXISTS (SELECT 1 FROM jsonb_array_elements(evidence) e WHERE e->>'conversationId' = ANY(${ids}::text[])) RETURNING id`;
  await tx.$executeRaw`
    UPDATE topics SET evidence = (SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(evidence) e WHERE NOT (e->>'conversationId' = ANY(${ids}::text[])))
    WHERE organization_id = ${organizationId}::uuid AND EXISTS (SELECT 1 FROM jsonb_array_elements(evidence) e WHERE e->>'conversationId' = ANY(${ids}::text[]))`;
  const answers = await tx.$queryRaw<Array<{ id: string }>>`
    UPDATE chat_messages SET content = ${REMOVED_ANSWER}, tool_results = NULL, statements = NULL, citations = '{}', flags = array_append(flags, 'source_deleted')
    WHERE organization_id = ${organizationId}::uuid AND jsonb_typeof(tool_results) = 'array'
      AND EXISTS (SELECT 1 FROM jsonb_path_query(tool_results, '$[*].evidence[*].conversationId') c WHERE c #>> '{}' = ANY(${ids}::text[])) RETURNING id`;
  // Corrections and notes are free text about what the customer said.
  await tx.$executeRaw`
    DELETE FROM feedback WHERE organization_id = ${organizationId}::uuid
      AND ((target_type = 'extraction_field' AND target_id IN (SELECT id FROM extractions WHERE organization_id = ${organizationId}::uuid AND conversation_id = ANY(${ids}::uuid[])))
        OR (target_type = 'topic_assignment' AND target_id IN (SELECT id FROM topic_assignments WHERE organization_id = ${organizationId}::uuid AND conversation_id = ANY(${ids}::uuid[]))))`;
  // Feedback on something that stays keeps its verdict, for the quality figures, and loses its text.
  const cleared = [...insights, ...answers].map((r) => r.id);
  if (cleared.length) await tx.feedback.updateMany({ where: { organizationId, targetId: { in: cleared }, targetType: { in: ['insight', 'chat_message'] } }, data: { correctedValue: null, note: null } });
  await tx.$executeRaw`UPDATE audio_jobs SET file_name = NULL, metadata = metadata - 'externalId' WHERE organization_id = ${organizationId}::uuid AND conversation_id = ANY(${ids}::uuid[])`;
  await tx.ingestionRejection.updateMany({ where: { organizationId, externalId: { in: externalIds } }, data: { externalId: null } });
  await markDeleted(tx, organizationId, externalIds);
  return (await tx.conversation.deleteMany({ where: { organizationId, id: { in: ids } } })).count;
}

export async function setRetention(prisma: PrismaClient, organizationId: string, userId: string, days: number | null): Promise<void> {
  await prisma.$transaction([
    prisma.organization.update({ where: { id: organizationId }, data: { retentionDays: days } }),
    prisma.auditEvent.create({ data: { organizationId, actorType: 'user', actorId: userId, action: 'retention_set', entityType: 'organization', entityId: organizationId, details: { days } } }),
  ]);
}

/**
 * Applies each organization's retention in small transactions: conversations by when they took
 * place, chat threads by last use. Then clears finished bookkeeping. Safe to run on several workers.
 */
export async function applyRetention(prisma: PrismaClient, options: { now?: Date; batch?: number } = {}): Promise<{ conversations: number; threads: number; housekeeping: number }> {
  const now = options.now ?? new Date();
  const batch = options.batch ?? 200;
  const out = { conversations: 0, threads: 0, housekeeping: 0 };
  for (const org of await prisma.organization.findMany({ where: { retentionDays: { not: null } }, select: { id: true, retentionDays: true } })) {
    const cutoff = new Date(now.getTime() - org.retentionDays! * DAY);
    let removed = 0;
    for (;;) {
      const n = await withTxRetry(prisma, async (tx) => {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM conversations WHERE organization_id = ${org.id}::uuid AND started_at < ${cutoff} ORDER BY started_at LIMIT ${batch} FOR UPDATE SKIP LOCKED`;
        return deleteConversations(tx, org.id, rows.map((r) => r.id));
      });
      removed += n;
      if (n < batch) break;
    }
    // Finished upload jobs keep a file name, which can identify someone.
    const old = { organizationId: org.id, finishedAt: { lt: cutoff } };
    out.housekeeping += (await prisma.audioJob.deleteMany({ where: old })).count + (await prisma.ingestionJob.deleteMany({ where: old })).count;
    const threads = await prisma.chatThread.deleteMany({ where: { organizationId: org.id, updatedAt: { lt: cutoff } } });
    if (removed + threads.count > 0) await prisma.auditEvent.create({ data: { organizationId: org.id, actorType: 'system', actorId: 'retention', action: 'retention_applied', entityType: 'organization', entityId: org.id, details: { conversations: removed, threads: threads.count, before: cutoff.toISOString() } } });
    out.conversations += removed;
    out.threads += threads.count;
  }
  const done = new Date(now.getTime() - HOUSEKEEPING_DAYS * DAY);
  out.housekeeping += (await prisma.outboxEvent.deleteMany({ where: { publishedAt: { lt: done } } })).count;
  out.housekeeping += (await prisma.deletionMarker.deleteMany({ where: { deletedAt: { lt: done } } })).count;
  out.housekeeping += (await prisma.session.deleteMany({ where: { OR: [{ expiresAt: { lt: done } }, { revokedAt: { lt: done } }] } })).count;
  out.housekeeping += (await prisma.invitation.deleteMany({ where: { OR: [{ expiresAt: { lt: done } }, { acceptedAt: { lt: done } }] } })).count;
  return out;
}

/** Deletes one conversation on request (for example a data-subject request), audited without its content. */
export async function deleteConversation(prisma: PrismaClient, organizationId: string, userId: string, conversationId: string): Promise<void> {
  // Retried: two deletions that clear the same insights or answers can lock those in opposite order.
  await withTxRetry(prisma, async (tx) => {
    if ((await deleteConversations(tx, organizationId, [conversationId])) !== 1) throw new AppError('not_found', 'Conversation not found.');
    await tx.auditEvent.create({ data: { organizationId, actorType: 'user', actorId: userId, action: 'conversation_deleted', entityType: 'conversation', entityId: conversationId, details: {} } });
  });
}

/**
 * Everything stored about an organization's customers and users, as JSON lines, read in pages so
 * memory stays flat. Credentials (password hashes, session and invitation token hashes) and server
 * file paths are never included.
 */
export async function* exportOrganization(prisma: PrismaClient, organizationId: string, page = 200): AsyncGenerator<string> {
  const line = (type: string, row: object) => `${JSON.stringify({ type, ...row }, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v))}\n`;
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { slug: true, name: true, retentionDays: true, createdAt: true } });
  yield line('organization', org);
  for (const m of await prisma.membership.findMany({ where: { organizationId }, select: { role: true, user: { select: { email: true, displayName: true } } } })) yield line('member', { role: m.role, ...m.user });
  type Page = (after: string | undefined) => Promise<Array<{ id: string }>>;
  const next = (after: string | undefined) => ({ orderBy: { id: 'asc' as const }, take: page, ...(after ? { cursor: { id: after }, skip: 1 } : {}) });
  const tables: Array<[string, Page]> = [
    ['conversation', (a) => prisma.conversation.findMany({ where: { organizationId }, omit: { organizationId: true, transcriptText: true }, include: { segments: { select: { segmentIndex: true, speaker: true, text: true, startMs: true, endMs: true }, orderBy: { segmentIndex: 'asc' } } }, ...next(a) })],
    ['extraction', (a) => prisma.extraction.findMany({ where: { organizationId }, omit: { organizationId: true }, ...next(a) })],
    ['insight', (a) => prisma.insight.findMany({ where: { organizationId }, omit: { organizationId: true }, ...next(a) })],
    ['action', (a) => prisma.actionProposal.findMany({ where: { organizationId }, omit: { organizationId: true }, ...next(a) })],
    ['chat_message', (a) => prisma.chatMessage.findMany({ where: { organizationId }, omit: { organizationId: true }, ...next(a) })],
    ['feedback', (a) => prisma.feedback.findMany({ where: { organizationId }, omit: { organizationId: true }, ...next(a) })],
    ['audit_event', (a) => prisma.auditEvent.findMany({ where: { organizationId }, omit: { organizationId: true }, ...next(a) })],
  ];
  for (const [type, read] of tables) {
    let after: string | undefined;
    for (;;) {
      const rows = await read(after);
      for (const r of rows) yield line(type, r);
      if (rows.length < page) break;
      after = rows.at(-1)!.id;
    }
  }
}

/**
 * Deletes an organization and everything in it, permanently. The caller must repeat the
 * organization's slug. Accounts that belonged only to it are deleted too.
 *
 * The organization's row is locked first (P406). Every row that belongs to it needs a shared lock on
 * that row when it is written, so nothing new can be added while this runs, and a second request
 * waits and then finds nothing. A worker that already holds one of the rows can still make
 * PostgreSQL stop one of the two; then this starts again from the beginning.
 */
export async function deleteOrganization(prisma: PrismaClient, organizationId: string, confirmSlug: string): Promise<{ storagePaths: string[] }> {
  return withTxRetry(
    prisma,
    async (tx) => {
      const [org] = await tx.$queryRaw<Array<{ slug: string }>>`SELECT slug FROM organizations WHERE id = ${organizationId}::uuid FOR UPDATE`;
      if (!org) throw new AppError('not_found', 'Organization not found.');
      if (org.slug !== confirmSlug) throw new AppError('validation_failed', 'Type the organization\'s short name exactly to confirm.');
      const files = { where: { organizationId }, select: { storagePath: true } };
      const storagePaths = [...(await tx.ingestionJob.findMany(files)), ...(await tx.audioJob.findMany(files))].map((j) => j.storagePath);
      const members = (await tx.membership.findMany({ where: { organizationId }, select: { userId: true } })).map((m) => m.userId);
      // Rows with RESTRICT keys go first, children before parents; the rest cascades.
      await tx.actionProposal.deleteMany({ where: { organizationId } });
      await tx.insight.deleteMany({ where: { organizationId } });
      await tx.extraction.deleteMany({ where: { organizationId } });
      await tx.taxonomyVersion.deleteMany({ where: { organizationId } });
      await tx.agentRun.deleteMany({ where: { organizationId } });
      await tx.ingestionJob.deleteMany({ where: { organizationId } });
      await tx.conversation.deleteMany({ where: { organizationId } });
      await tx.ingestionBatch.updateMany({ where: { organizationId }, data: { retryOfBatchId: null } });
      await tx.ingestionBatch.deleteMany({ where: { organizationId } });
      await tx.organization.delete({ where: { id: organizationId } });
      await tx.user.deleteMany({ where: { id: { in: members }, memberships: { none: {} } } });
      return { storagePaths };
    },
    { timeoutMs: 120_000 },
  );
}
