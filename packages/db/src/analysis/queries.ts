import {
  EXTRACTION_FIELD_NAMES,
  RunSummaryDto,
  type AnalysisRunDetailDto,
  type AnalysisRunDto,
  type ExtractionDto,
  type ExtractionFieldDto,
  type Page,
  type PageQuery,
  type TaxonomyDetailDto,
  type TaxonomyDto,
  type TopicConversationDto,
} from '@cie/contracts';
import type { AgentRun, Prisma, PrismaClient } from '@prisma/client';
import { decodeCursor, encodeCursor, TimeIdCursor } from '../cursor';
import { InvalidCursorError } from '../queries';
import { RunConfig } from './config';

function after(cursor: string | undefined, field: string): Record<string, unknown> {
  if (!cursor) return {};
  const c = decodeCursor(cursor, TimeIdCursor);
  if (!c) throw new InvalidCursorError('invalid cursor');
  const t = new Date(c.t);
  return { OR: [{ [field]: { lt: t } }, { [field]: t, id: { lt: c.id } }] };
}

function page<T, R extends { id: string }>(rows: R[], limit: number, time: (r: R) => Date, map: (r: R) => T): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items: items.map(map), nextCursor: rows.length > limit && last ? encodeCursor({ t: time(last).toISOString(), id: last.id }) : null };
}

type RunRow = Pick<AgentRun, 'id' | 'status' | 'kind' | 'config' | 'llmRequests' | 'llmTokens' | 'llmCostMicros' | 'errorCode' | 'errorMessage' | 'cancelRequestedAt' | 'createdAt' | 'startedAt' | 'finishedAt'> & {
  taxonomies: Array<{ id: string }>;
};

const runSelect = {
  id: true,
  status: true,
  kind: true,
  config: true,
  llmRequests: true,
  llmTokens: true,
  llmCostMicros: true,
  errorCode: true,
  errorMessage: true,
  cancelRequestedAt: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  taxonomies: { select: { id: true } },
} satisfies Prisma.AgentRunSelect;

function toRunDto(r: RunRow): AnalysisRunDto {
  const config = RunConfig.parse(r.config);
  return {
    id: r.id,
    status: r.status,
    kind: r.kind,
    conversations: config.conversationIds.length,
    taxonomyVersionId: config.taxonomyVersionId ?? r.taxonomies[0]?.id ?? null,
    provider: config.provider,
    budget: {
      maxRequests: config.budget.maxRequests,
      maxTokens: config.budget.maxTokens,
      usedRequests: r.llmRequests,
      usedTokens: r.llmTokens,
      maxCostUsd: config.budget.maxCostUsd ?? null,
      usedCostUsd: Number(r.llmCostMicros) / 1_000_000,
    },
    errorCode: r.errorCode,
    errorMessage: r.errorMessage,
    cancelRequested: r.cancelRequestedAt !== null,
    createdAt: r.createdAt.toISOString(),
    startedAt: r.startedAt?.toISOString() ?? null,
    finishedAt: r.finishedAt?.toISOString() ?? null,
  };
}

export async function listAnalysisRuns(prisma: PrismaClient, organizationId: string, query: PageQuery): Promise<Page<AnalysisRunDto>> {
  const rows = await prisma.agentRun.findMany({
    where: { organizationId, kind: 'analysis', ...after(query.cursor, 'createdAt') },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    select: runSelect,
  });
  return page(rows, query.limit, (r) => r.createdAt, toRunDto);
}

export async function getAnalysisRun(prisma: PrismaClient, organizationId: string, id: string): Promise<AnalysisRunDetailDto | null> {
  const run = await prisma.agentRun.findFirst({ where: { id, organizationId, kind: 'analysis' }, select: { ...runSelect, summary: true } });
  if (!run) return null;
  const [tasks, calls] = await Promise.all([
    prisma.agentTask.groupBy({ by: ['stage', 'status'], where: { organizationId, runId: id }, _count: { _all: true }, orderBy: [{ stage: 'asc' }, { status: 'asc' }] }),
    prisma.llmCall.groupBy({ by: ['purpose', 'status', 'estimatedUsage'], where: { organizationId, runId: id }, _count: { _all: true }, _sum: { inputTokens: true, outputTokens: true }, orderBy: [{ purpose: 'asc' }] }),
  ]);
  const byPurpose = new Map<string, { purpose: string; calls: number; failedCalls: number; inputTokens: number; outputTokens: number }>();
  let estimated = false;
  for (const c of calls) {
    const p = byPurpose.get(c.purpose) ?? { purpose: c.purpose, calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0 };
    p.calls += c._count._all;
    if (c.status === 'failed') p.failedCalls += c._count._all;
    p.inputTokens += c._sum.inputTokens ?? 0;
    p.outputTokens += c._sum.outputTokens ?? 0;
    estimated ||= c.estimatedUsage;
    byPurpose.set(c.purpose, p);
  }
  const purposes = [...byPurpose.values()];
  const summary = run.summary === null ? null : RunSummaryDto.safeParse(run.summary);
  return {
    ...toRunDto(run),
    tasks: tasks.map((t) => ({ stage: t.stage, status: t.status, count: t._count._all })),
    usage: {
      calls: purposes.reduce((n, p) => n + p.calls, 0),
      failedCalls: purposes.reduce((n, p) => n + p.failedCalls, 0),
      inputTokens: purposes.reduce((n, p) => n + p.inputTokens, 0),
      outputTokens: purposes.reduce((n, p) => n + p.outputTokens, 0),
      estimated,
      byPurpose: purposes,
    },
    summary: summary?.success ? summary.data : null,
  };
}

function toTaxonomyDto(t: { id: string; version: number; status: 'active' | 'retired'; source: string; runId: string | null; sampleSize: number; sampleCoverage: number | null; createdAt: Date; _count: { topics: number } }): TaxonomyDto {
  return {
    id: t.id,
    version: t.version,
    status: t.status,
    source: t.source,
    runId: t.runId,
    sampleSize: t.sampleSize,
    sampleCoverage: t.sampleCoverage,
    topicCount: t._count.topics,
    createdAt: t.createdAt.toISOString(),
  };
}

export async function listTaxonomies(prisma: PrismaClient, organizationId: string, query: PageQuery): Promise<Page<TaxonomyDto>> {
  const rows = await prisma.taxonomyVersion.findMany({
    where: { organizationId, ...after(query.cursor, 'createdAt') },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    include: { _count: { select: { topics: true } } },
  });
  return page(rows, query.limit, (r) => r.createdAt, toTaxonomyDto);
}

export async function getTaxonomy(prisma: PrismaClient, organizationId: string, id: string): Promise<TaxonomyDetailDto | null> {
  const t = await prisma.taxonomyVersion.findFirst({ where: { id, organizationId }, include: { _count: { select: { topics: true } }, topics: { orderBy: { key: 'asc' } } } });
  if (!t) return null;
  const counts = await prisma.topicAssignment.groupBy({ by: ['topicId'], where: { organizationId, rank: 0, topicId: { in: t.topics.map((x) => x.id) } }, _count: { _all: true } });
  const byTopic = new Map(counts.map((c) => [c.topicId, c._count._all]));
  return {
    ...toTaxonomyDto(t),
    topics: t.topics
      .map((x) => ({ id: x.id, key: x.key, label: x.label, description: x.description, proposedEmerging: x.proposedEmerging, conversations: byTopic.get(x.id) ?? 0 }))
      .sort((a, b) => b.conversations - a.conversations || a.key.localeCompare(b.key)),
  };
}

/** Conversations assigned to a topic (any rank), newest assignment first. Null if the topic is not in this organization. */
export async function listTopicConversations(prisma: PrismaClient, organizationId: string, topicId: string, query: PageQuery): Promise<Page<TopicConversationDto> | null> {
  const topic = await prisma.topic.findFirst({ where: { id: topicId, organizationId }, select: { id: true } });
  if (!topic) return null;
  const rows = await prisma.topicAssignment.findMany({
    where: { organizationId, topicId, ...after(query.cursor, 'createdAt') },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    select: {
      id: true,
      rank: true,
      createdAt: true,
      conversation: { select: { id: true, externalId: true, startedAt: true, product: true, region: true } },
      extraction: { select: { id: true, status: true, confidence: true, fields: true } },
    },
  });
  return page(rows, query.limit, (r) => r.createdAt, (r) => {
    const issue = (r.extraction.fields as Record<string, { status?: string; value?: string | null; review?: string }>).issue;
    return {
      conversationId: r.conversation.id,
      externalId: r.conversation.externalId,
      startedAt: r.conversation.startedAt.toISOString(),
      product: r.conversation.product,
      region: r.conversation.region,
      extractionId: r.extraction.id,
      status: r.extraction.status,
      confidence: r.extraction.confidence,
      rank: r.rank,
      issue: issue?.status === 'present' && issue.review !== 'rejected' ? (issue.value ?? null) : null,
    };
  });
}

const toEvidence = (x: { segmentId: string; start: number; end: number; quote: string; segment: { segmentIndex: number } }) => ({ segmentId: x.segmentId, segmentIndex: x.segment.segmentIndex, start: x.start, end: x.end, quote: x.quote });

/** The newest extraction for a conversation, with evidence. Null if there is none in this organization. */
export async function getConversationExtraction(prisma: PrismaClient, organizationId: string, conversationId: string): Promise<ExtractionDto | null> {
  const e = await prisma.extraction.findFirst({
    where: { organizationId, conversationId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: {
      evidence: { orderBy: [{ field: 'asc' }, { start: 'asc' }], include: { segment: { select: { segmentIndex: true } } } },
      assignments: { orderBy: { rank: 'asc' }, include: { topic: { select: { key: true, label: true } } } },
    },
  });
  if (!e) return null;
  const stored = e.fields as Record<string, Omit<ExtractionFieldDto, 'evidence'>>;
  const fields = {} as ExtractionDto['fields'];
  for (const name of EXTRACTION_FIELD_NAMES) {
    const f = stored[name] ?? { status: 'not_mentioned', value: null, review: 'accepted', reasons: [], critic: null };
    fields[name] = {
      status: f.status,
      value: f.value ?? null,
      review: f.review,
      reasons: f.reasons ?? [],
      critic: f.critic ?? null,
      evidence: e.evidence.filter((x) => x.field === name).map(toEvidence),
    };
  }
  return {
    id: e.id,
    runId: e.runId,
    conversationId: e.conversationId,
    taxonomyVersionId: e.taxonomyVersionId,
    status: e.status,
    confidence: e.confidence,
    support: e.support,
    rounds: e.rounds,
    flags: e.flags,
    createdAt: e.createdAt.toISOString(),
    fields,
    topics: e.assignments.map((a) => ({
      id: a.topicId,
      key: a.topic.key,
      label: a.topic.label,
      rank: a.rank,
      confidence: a.confidence,
      review: a.review === 'needs_review' ? ('needs_review' as const) : ('accepted' as const),
      reasons: a.reasons,
      evidence: e.evidence.filter((x) => x.field === 'topic' && x.topicKey === a.topic.key).map(toEvidence),
    })),
    modelConfidence: e.modelConfidence,
  };
}
