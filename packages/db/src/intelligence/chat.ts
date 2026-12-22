import { ToolArgs, type ChatToolBackend, type EvidenceItem, type Fact, type ToolName, type ToolResult } from '@cie/agents';
import { wilson } from '@cie/contracts';
import type { Prisma, PrismaClient } from '@prisma/client';
import { escapeLike } from '../queries';
import { groupRates, NOT_ANALYSED, readOnly, resolveTaxonomy, sum, topicTrends, windowCells, type Cell, type Measure } from './analytics';

const METRIC: Record<string, { num: Measure; den: Measure; label: string }> = {
  resolution_rate: { num: 'resolved', den: 'resolutionClaims', label: 'Resolution rate (verified outcomes)' },
  unresolved_rate: { num: 'unresolved', den: 'resolutionClaims', label: 'Unresolved rate (verified outcomes)' },
  complaint_rate: { num: 'complaints', den: 'complaintBasis', label: 'Complaint rate (verified sentiment or outcome)' },
  negative_sentiment_rate: { num: 'negative', den: 'sentimentClaims', label: 'Negative sentiment rate (verified sentiment)' },
};
const pct = (r: number | null) => (r === null ? 'n/a' : `${Math.round(r * 100)}%`);

export interface ChatBackendOptions {
  minSupport?: number;
  timeoutMs?: number;
}

/**
 * The chat tools, scoped to one organization: fixed, parameterised, read-only SQL with a statement
 * timeout and capped results. Summaries contain only numbers that are also listed as facts, so an
 * answer built from them always passes the number check.
 */
export function createChatToolBackend(prisma: PrismaClient, organizationId: string, options: ChatBackendOptions = {}): ChatToolBackend {
  const minSupport = options.minSupport ?? 10;
  const timeoutMs = options.timeoutMs ?? 5_000;
  let context: Promise<{ taxonomyVersionId: string; from: Date; to: Date } | null> | null = null;
  const scope = () =>
    (context ??= (async () => {
      const taxonomy = await prisma.taxonomyVersion.findFirst({ where: { organizationId, status: 'active' }, orderBy: { version: 'desc' }, select: { id: true } });
      const span = await prisma.conversation.aggregate({ where: { organizationId }, _min: { startedAt: true }, _max: { startedAt: true } });
      if (!taxonomy || !span._min.startedAt || !span._max.startedAt) return null;
      return { taxonomyVersionId: await resolveTaxonomy(prisma, organizationId, taxonomy.id), from: span._min.startedAt, to: new Date(span._max.startedAt.getTime() + 1) };
    })());
  const empty = (summary: string): Omit<ToolResult, 'id' | 'tool' | 'args'> => ({ data: {}, facts: [], evidence: [], insufficient: true, summary });

  async function cells(tx: Prisma.TransactionClient, from: Date, to: Date): Promise<Cell[]> {
    const s = (await scope())!;
    return windowCells(tx, { organizationId, taxonomyVersionId: s.taxonomyVersionId, from, to });
  }

  return {
    async run(tool: ToolName, rawArgs: unknown) {
      const args = ToolArgs[tool].parse(rawArgs) as Record<string, unknown>;
      const s = await scope();
      if (!s) return empty('There is no analysed data yet.');
      return readOnly(prisma, timeoutMs, async (tx) => {
        if (tool === 'topic_overview') {
          const cs = (await cells(tx, s.from, s.to)).filter((c) => c.topic !== NOT_ANALYSED);
          const analysed = sum(cs, 'analysed');
          const topics = topicTrends(cs, [], minSupport).slice(0, 10);
          const facts: Fact[] = [{ value: analysed, kind: 'count' }, ...topics.flatMap((t): Fact[] => [{ value: t.current.count, kind: 'count' }, ...(t.current.share.rate === null ? [] : [{ value: t.current.share.rate, kind: 'rate' as const }])])];
          const top = topics.filter((t) => t.key !== 'unclassified').slice(0, 5);
          return {
            data: { analysed, topics: topics.map((t) => ({ key: t.key, label: t.label, count: t.current.count, share: t.current.share })) },
            facts,
            evidence: [],
            insufficient: analysed < minSupport,
            summary: `Of ${analysed} analysed conversations, the most common topics are ${top.map((t) => `${t.label} (${t.current.count}, ${pct(t.current.share.rate)})`).join(', ')}.`,
          };
        }
        if (tool === 'rate_by_group') {
          const m = METRIC[args.metric as string]!;
          const cs = (await cells(tx, s.from, s.to)).filter((c) => c.topic !== NOT_ANALYSED);
          const dim = args.dimension as 'product' | 'region' | 'topic';
          const groups = groupRates(cs, (c) => c[dim], m.num, m.den, minSupport, dim === 'region' ? (c) => c.product : dim === 'product' ? (c) => c.region : undefined).slice(0, 10);
          const overall = wilson(sum(cs, m.num), sum(cs, m.den), minSupport);
          const facts: Fact[] = [
            { value: minSupport, kind: 'count' },
            { value: overall.numerator, kind: 'count' },
            { value: overall.denominator, kind: 'count' },
            ...(overall.rate === null ? [] : [{ value: overall.rate, kind: 'rate' as const }]),
            ...groups.flatMap((g): Fact[] => [{ value: g.rate.numerator, kind: 'count' }, { value: g.rate.denominator, kind: 'count' }, ...(g.rate.rate === null ? [] : [{ value: g.rate.rate, kind: 'rate' as const }])]),
          ];
          const shown = groups.filter((g) => g.rate.sufficient);
          return {
            data: { metric: args.metric, dimension: dim, minSupport, overall, groups },
            facts,
            evidence: [],
            insufficient: shown.length === 0,
            summary: `${m.label} by ${dim}: overall ${pct(overall.rate)} (${overall.numerator} of ${overall.denominator}). ${shown
              .map((g) => `${g.group} ${pct(g.rate.rate)} (${g.rate.numerator} of ${g.rate.denominator})${g.versusRest.significant ? ', significantly different from the rest' : ''}`)
              .join('; ')}. Groups with fewer than ${minSupport} conversations are not compared.`,
          };
        }
        if (tool === 'compare_windows') {
          const days = args.days as number;
          const end = s.to;
          const mid = new Date(end.getTime() - days * 86_400_000);
          const start = new Date(mid.getTime() - days * 86_400_000);
          const now = (await cells(tx, mid, end)).filter((c) => c.topic !== NOT_ANALYSED);
          const before = (await cells(tx, start, mid)).filter((c) => c.topic !== NOT_ANALYSED);
          const trends = topicTrends(now, before, minSupport);
          const rising = trends.filter((t) => t.trend === 'rising');
          const facts: Fact[] = trends.flatMap((t): Fact[] => [
            { value: t.current.count, kind: 'count' },
            { value: t.previous.count, kind: 'count' },
            ...(t.current.share.rate === null ? [] : [{ value: t.current.share.rate, kind: 'rate' as const }]),
            ...(t.previous.share.rate === null ? [] : [{ value: t.previous.share.rate, kind: 'rate' as const }]),
          ]);
          facts.push({ value: days, kind: 'count' }, { value: sum(now, 'analysed'), kind: 'count' }, { value: sum(before, 'analysed'), kind: 'count' });
          const insufficient = trends.every((t) => t.trend === 'insufficient_data');
          return {
            data: { days, current: { from: mid.toISOString(), to: end.toISOString() }, previous: { from: start.toISOString(), to: mid.toISOString() }, trends: trends.slice(0, 10) },
            facts,
            evidence: [],
            insufficient,
            summary: insufficient
              ? `The last ${days} days of data (${sum(now, 'analysed')} analysed conversations, ${sum(before, 'analysed')} before) are too few to call any trend.`
              : rising.length
                ? `Rising significantly in the last ${days} days of data: ${rising.map((t) => `${t.label} (${pct(t.previous.share.rate)} to ${pct(t.current.share.rate)}, ${t.previous.count} to ${t.current.count})`).join(', ')}.`
                : `No topic rose significantly in the last ${days} days of data compared with the ${days} days before.`,
          };
        }
        if (tool === 'find_evidence') {
          const limit = args.limit as number;
          const topic = (args.topic as string | undefined) ?? null;
          const field = (args.field as string | undefined) ?? null;
          // A value only narrows a field; without a field it is ignored.
          const value = field ? ((args.value as string | undefined) ?? null) : null;
          // Quotes behind verified claims only: a field the critic passed, or a primary topic it passed.
          const rows = await tx.$queryRaw<Array<{ conversation_id: string; external_id: string; segment_id: string; segment_index: number; quote: string }>>`
            SELECT DISTINCT ON (es.conversation_id) es.conversation_id, c.external_id, es.segment_id, ts.segment_index, es.quote
            FROM evidence_spans es
            JOIN extractions e ON e.id = es.extraction_id AND e.organization_id = ${organizationId}::uuid AND e.taxonomy_version_id = ${s.taxonomyVersionId}::uuid
            JOIN conversations c ON c.id = es.conversation_id AND c.organization_id = ${organizationId}::uuid
            JOIN transcript_segments ts ON ts.id = es.segment_id AND ts.organization_id = ${organizationId}::uuid
            LEFT JOIN topic_assignments ta ON ta.extraction_id = e.id AND ta.rank = 0
            LEFT JOIN topics t ON t.id = ta.topic_id
            WHERE es.organization_id = ${organizationId}::uuid
              AND (${topic}::text IS NULL OR (t.key = ${topic}::text AND ta.review = 'accepted'))
              AND (${field}::text IS NULL OR (es.field = ${field}::text AND e.fields->${field}::text->>'review' = 'accepted'))
              AND (${field}::text IS NOT NULL OR es.field IN ('topic', 'issue'))
              AND (${value}::text IS NULL OR e.fields->${field}::text->>'value' = ${value}::text)
            ORDER BY es.conversation_id, es.field, es.start
            LIMIT ${limit}`;
          const evidence: EvidenceItem[] = rows.map((r) => ({ id: '', conversationId: r.conversation_id, externalId: r.external_id, segmentId: r.segment_id, segmentIndex: r.segment_index, quote: r.quote.slice(0, 300) }));
          return {
            data: { topic, field, value, count: evidence.length },
            facts: [{ value: evidence.length, kind: 'count' }],
            evidence,
            insufficient: evidence.length === 0,
            summary: evidence.length ? `Found ${evidence.length} verified quotes${topic ? ` for this topic` : ''}${field ? ` behind this field` : ''}.` : 'No verified quotes matched.',
          };
        }
        // search_transcripts: case-insensitive substring over stored (masked) segment text.
        const limit = args.limit as number;
        const pattern = `%${escapeLike(args.text as string)}%`;
        const rows = await tx.$queryRaw<Array<{ conversation_id: string; external_id: string; segment_id: string; segment_index: number; text: string }>>`
          SELECT DISTINCT ON (ts.conversation_id) ts.conversation_id, c.external_id, ts.id AS segment_id, ts.segment_index, ts.text
          FROM transcript_segments ts JOIN conversations c ON c.id = ts.conversation_id AND c.organization_id = ${organizationId}::uuid
          WHERE ts.organization_id = ${organizationId}::uuid AND ts.text ILIKE ${pattern}
          ORDER BY ts.conversation_id, ts.segment_index
          LIMIT ${limit}`;
        const evidence: EvidenceItem[] = rows.map((r) => ({ id: '', conversationId: r.conversation_id, externalId: r.external_id, segmentId: r.segment_id, segmentIndex: r.segment_index, quote: r.text.slice(0, 200) }));
        return {
          data: { count: evidence.length },
          facts: [{ value: evidence.length, kind: 'count' }],
          evidence,
          insufficient: evidence.length === 0,
          summary: evidence.length ? `${evidence.length} conversations match the search (excerpts are masked transcript text).` : 'No conversation matches the search.',
        };
      });
    },
  };
}

// --- threads ------------------------------------------------------------------------------------

export interface ChatMessageRow {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: string | null;
  toolResults: unknown;
  citations: string[];
  flags: string[];
  createdAt: string;
}

const toMessage = (m: { id: string; role: string; content: string; status: string | null; toolResults: Prisma.JsonValue; citations: string[]; flags: string[]; createdAt: Date }): ChatMessageRow => ({
  id: m.id,
  role: m.role === 'assistant' ? 'assistant' : 'user',
  content: m.content,
  status: m.status,
  toolResults: m.toolResults,
  citations: m.citations,
  flags: m.flags,
  createdAt: m.createdAt.toISOString(),
});

export const DEFAULT_THREAD_TITLE = 'New conversation';
const titleFrom = (question: string) => {
  const t = question.replace(/\s+/g, ' ').trim();
  return t.length > 80 ? `${t.slice(0, 79)}…` : t || DEFAULT_THREAD_TITLE;
};

export async function createThread(prisma: PrismaClient, organizationId: string, userId: string, title: string) {
  return prisma.chatThread.create({ data: { organizationId, userId, title: title.slice(0, 120) || DEFAULT_THREAD_TITLE }, select: { id: true, title: true, createdAt: true, updatedAt: true } });
}

export async function listThreads(prisma: PrismaClient, organizationId: string, userId: string) {
  const rows = await prisma.chatThread.findMany({ where: { organizationId, userId }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: 50, select: { id: true, title: true, createdAt: true, updatedAt: true } });
  return rows.map((r) => ({ id: r.id, title: r.title, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() }));
}

/** A thread with its messages, or null unless it belongs to this user in this organization. */
export async function getThread(prisma: PrismaClient, organizationId: string, userId: string, threadId: string) {
  const t = await prisma.chatThread.findFirst({ where: { id: threadId, organizationId, userId }, include: { messages: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 200 } } });
  if (!t) return null;
  return { id: t.id, title: t.title, createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(), messages: t.messages.map(toMessage) };
}

/** The last messages of a thread, oldest first, for the planner's context (bounded). */
export async function recentHistory(prisma: PrismaClient, organizationId: string, threadId: string, limit = 6) {
  const rows = await prisma.chatMessage.findMany({ where: { organizationId, threadId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit, select: { role: true, content: true } });
  return rows.reverse().map((r) => ({ role: r.role === 'assistant' ? ('assistant' as const) : ('user' as const), content: r.content.slice(0, 500) }));
}

export async function saveExchange(
  prisma: PrismaClient,
  args: { organizationId: string; threadId: string; question: string; answer: string; status: string; toolResults: Prisma.InputJsonValue; citations: string[]; flags: string[]; provider: string; model: string; promptVersion: string; modelCalls: number },
): Promise<ChatMessageRow> {
  // Both rows are written in one transaction, where now() is a single instant: explicit, ordered
  // timestamps keep the question before its answer in every listing.
  const asked = new Date();
  const answered = new Date(asked.getTime() + 1);
  const [, assistant] = await prisma.$transaction([
    prisma.chatMessage.create({ data: { organizationId: args.organizationId, threadId: args.threadId, role: 'user', content: args.question, createdAt: asked } }),
    prisma.chatMessage.create({
      data: {
        organizationId: args.organizationId,
        threadId: args.threadId,
        role: 'assistant',
        content: args.answer,
        status: args.status,
        toolResults: args.toolResults,
        citations: args.citations,
        flags: args.flags,
        provider: args.provider,
        model: args.model,
        promptVersion: args.promptVersion,
        modelCalls: args.modelCalls,
        createdAt: answered,
      },
    }),
    prisma.chatThread.update({ where: { id: args.threadId }, data: { updatedAt: new Date() } }),
    // A thread still on its default title is named after its first question.
    prisma.chatThread.updateMany({ where: { id: args.threadId, organizationId: args.organizationId, title: DEFAULT_THREAD_TITLE }, data: { title: titleFrom(args.question) } }),
  ]);
  return toMessage(assistant);
}
