import type {
  ConversationDetailDto,
  ConversationFacetsDto,
  ConversationListQuery,
  ConversationSummaryDto,
  IngestionBatchDto,
  IngestionRejectionDto,
  Page,
  PageQuery,
} from '@cie/contracts';
import type { Prisma, PrismaClient } from '@prisma/client';
import { decodeCursor, encodeCursor, RowIdCursor, TimeIdCursor } from './cursor';
import {
  conversationSummarySelect,
  toBatchDto,
  toConversationDetail,
  toConversationSummary,
  toRejectionDto,
} from './dto';

// Every function here takes the organization ID from the authenticated session and filters on it.

const creator = { select: { id: true, email: true } } as const;

/**
 * Prisma's `contains` becomes ILIKE '%value%' without escaping LIKE metacharacters, so "%" and "_"
 * would match anything (D8). PostgreSQL's default LIKE escape character is the backslash.
 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Thrown for a cursor that does not decode; the API maps it to 422. */
export class InvalidCursorError extends Error {}

function timeIdAfter(cursor: string | undefined, timeField: 'createdAt' | 'startedAt') {
  if (!cursor) return {};
  const c = decodeCursor(cursor, TimeIdCursor);
  if (!c) throw new InvalidCursorError('invalid cursor');
  const t = new Date(c.t);
  return { OR: [{ [timeField]: { lt: t } }, { [timeField]: t, id: { lt: c.id } }] };
}

export async function getBatch(prisma: PrismaClient, organizationId: string, id: string): Promise<IngestionBatchDto | null> {
  const batch = await prisma.ingestionBatch.findFirst({ where: { id, organizationId }, include: { createdBy: creator } });
  return batch ? toBatchDto(batch) : null;
}

export async function listBatches(prisma: PrismaClient, organizationId: string, page: PageQuery): Promise<Page<IngestionBatchDto>> {
  const rows = await prisma.ingestionBatch.findMany({
    where: { organizationId, ...timeIdAfter(page.cursor, 'createdAt') },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: page.limit + 1,
    include: { createdBy: creator },
  });
  const items = rows.slice(0, page.limit);
  const last = items.at(-1);
  return {
    items: items.map(toBatchDto),
    nextCursor: rows.length > page.limit && last ? encodeCursor({ t: last.createdAt.toISOString(), id: last.id }) : null,
  };
}

/** Returns null when the batch does not exist in this organization. */
export async function listRejections(
  prisma: PrismaClient,
  organizationId: string,
  batchId: string,
  page: PageQuery,
): Promise<Page<IngestionRejectionDto> | null> {
  const batch = await prisma.ingestionBatch.findFirst({ where: { id: batchId, organizationId }, select: { id: true } });
  if (!batch) return null;
  let after: Prisma.IngestionRejectionWhereInput = {};
  if (page.cursor) {
    const c = decodeCursor(page.cursor, RowIdCursor);
    if (!c) throw new InvalidCursorError('invalid cursor');
    after = { OR: [{ rowNumber: { gt: c.r } }, { rowNumber: c.r, id: { gt: c.id } }] };
  }
  const rows = await prisma.ingestionRejection.findMany({
    where: { organizationId, batchId, ...after },
    orderBy: [{ rowNumber: 'asc' }, { id: 'asc' }],
    take: page.limit + 1,
  });
  const items = rows.slice(0, page.limit);
  const last = items.at(-1);
  return {
    items: items.map(toRejectionDto),
    nextCursor: rows.length > page.limit && last ? encodeCursor({ r: last.rowNumber, id: last.id }) : null,
  };
}

export async function listConversations(
  prisma: PrismaClient,
  organizationId: string,
  query: ConversationListQuery,
): Promise<Page<ConversationSummaryDto>> {
  const where: Prisma.ConversationWhereInput = {
    organizationId,
    ...(query.batchId ? { batchId: query.batchId } : {}),
    ...(query.product ? { product: query.product } : {}),
    ...(query.region ? { region: query.region } : {}),
    ...(query.team ? { team: query.team } : {}),
    ...(query.from || query.to
      ? { startedAt: { ...(query.from ? { gte: new Date(query.from) } : {}), ...(query.to ? { lt: new Date(query.to) } : {}) } }
      : {}),
    ...(query.q ? { transcriptText: { contains: escapeLike(query.q), mode: 'insensitive' } } : {}),
    AND: [timeIdAfter(query.cursor, 'startedAt')],
  };
  const rows = await prisma.conversation.findMany({
    where,
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    select: conversationSummarySelect,
  });
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items: items.map(toConversationSummary),
    nextCursor: rows.length > query.limit && last ? encodeCursor({ t: last.startedAt.toISOString(), id: last.id }) : null,
  };
}

export async function getConversation(
  prisma: PrismaClient,
  organizationId: string,
  id: string,
): Promise<ConversationDetailDto | null> {
  const conversation = await prisma.conversation.findFirst({
    where: { id, organizationId },
    include: { segments: { orderBy: { segmentIndex: 'asc' } } },
  });
  return conversation ? toConversationDetail(conversation) : null;
}

export async function conversationFacets(
  prisma: PrismaClient,
  organizationId: string,
  batchId?: string,
): Promise<ConversationFacetsDto> {
  const where: Prisma.ConversationWhereInput = { organizationId, ...(batchId ? { batchId } : {}) };
  const facet = async (field: 'product' | 'region' | 'team') => {
    const groups = await prisma.conversation.groupBy({ by: [field], where, _count: { _all: true } });
    return groups
      .map((g) => ({ value: g[field], count: g._count._all }))
      .sort((a, b) => b.count - a.count || String(a.value).localeCompare(String(b.value)));
  };
  const [products, regions, teams, aggregate] = await Promise.all([
    facet('product'),
    facet('region'),
    facet('team'),
    prisma.conversation.aggregate({ where, _count: { _all: true }, _min: { startedAt: true }, _max: { startedAt: true } }),
  ]);
  return {
    total: aggregate._count._all,
    products,
    regions,
    teams,
    dateRange: {
      min: aggregate._min.startedAt?.toISOString() ?? null,
      max: aggregate._max.startedAt?.toISOString() ?? null,
    },
  };
}
