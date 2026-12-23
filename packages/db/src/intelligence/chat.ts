import { sanitizeFreeText, sliceGraphemes, ToolArgs, truncateSafely, type ChatToolBackend, type EvidenceItem, type ToolName, type ToolOutput } from '@cie/agents';
import { AppError, wilson, type Fact, type FactMetric, type FactWindow, type Ranking, type RateEstimate, type ResultScope, type TopicTrendDto, type TrendFact } from '@cie/contracts';
import { Prisma, type PrismaClient } from '@prisma/client';
import { lockConversations } from '../deletion';
import { decodeCursor, encodeCursor, TimeIdCursor } from '../cursor';
import { escapeLike } from '../queries';
import { groupBy, latestExtractions, NOT_ANALYSED, queryLatest, readOnly, resolveTaxonomy, sum, topicTrends, windowCells, type Cell, type Measure } from './analytics';

/** Numerator and denominator of each rate, as RATE_DEFINITIONS describes them. The dashboard uses the same measures. */
export const RATE_MEASURES: Record<Exclude<FactMetric, 'topic_share'>, { num: Measure; den: Measure }> = {
  resolution_rate: { num: 'resolved', den: 'resolutionClaims' },
  unresolved_rate: { num: 'notResolved', den: 'resolutionClaims' },
  complaint_rate: { num: 'complaints', den: 'complaintBasis' },
  negative_sentiment_rate: { num: 'negative', den: 'sentimentClaims' },
};
const DAY = 86_400_000;
const MAX_FACTS = 11;

export interface ChatBackendOptions {
  minSupport?: number;
  timeoutMs?: number;
}

/**
 * The chat tools, scoped to one organization: fixed, parameterised, read-only SQL with a statement
 * timeout and capped results. Numbers leave here only as facts that carry their metric, subject,
 * period, numerator and denominator; the answer's sentences are written from those.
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
  const nothing: ToolOutput = { scope: null, facts: [], trends: [], evidence: [], insufficient: true };

  const fact = (n: number, metric: FactMetric, subject: Fact['subject'], window: FactWindow, r: RateEstimate): Fact => ({ id: `f${n}`, kind: 'rate', metric, subject, window, numerator: r.numerator, denominator: r.denominator, value: r.rate, low: r.low, high: r.high, sufficient: r.sufficient });

  return {
    async run(tool: ToolName, rawArgs: unknown): Promise<ToolOutput> {
      const args = ToolArgs[tool].parse(rawArgs) as Record<string, unknown>;
      const s = await scope();
      if (!s) return nothing;
      return readOnly(prisma, timeoutMs, async (tx): Promise<ToolOutput> => {
        const cells = (from: Date, to: Date): Promise<Cell[]> => windowCells(tx, { organizationId, taxonomyVersionId: s.taxonomyVersionId, from, to });
        /** The last N days of data, or all of it. */
        const period = (days: number | undefined) => (days ? new Date(Math.max(s.from.getTime(), s.to.getTime() - days * DAY)) : s.from);
        const windowOf = (from: Date, to: Date): FactWindow => ({ from: from.toISOString(), to: to.toISOString() });
        const scopeOf = (cs: Cell[], window: FactWindow): ResultScope => ({ window, uploaded: sum(cs, 'population'), analysed: sum(cs, 'analysed') });

        if (tool === 'topic_overview') {
          const from = period(args.days as number | undefined);
          const cs = await cells(from, s.to);
          const window = windowOf(from, s.to);
          const analysed = sum(cs, 'analysed');
          const topics = topicTrends(cs, [], minSupport).filter((t) => t.key !== 'unclassified' && t.current.count > 0);
          const enough = topics.filter((t) => t.current.share.sufficient).length;
          return {
            scope: scopeOf(cs, window),
            facts: topics.slice(0, MAX_FACTS).map((t, i) => fact(i + 1, 'topic_share', { dimension: 'topic', key: t.key, label: t.label }, window, t.current.share)),
            trends: [],
            // The largest topics are listed. When there are more, the smallest is not among them.
            ranking: { groups: enough, orders: topics.length > MAX_FACTS ? ['highest'] : ['highest', 'lowest'] },
            evidence: [],
            insufficient: analysed < minSupport || topics.length === 0,
          };
        }
        if (tool === 'rate_by_group') {
          const metric = args.metric as Exclude<FactMetric, 'topic_share'>;
          const { num, den } = RATE_MEASURES[metric];
          const dimension = args.dimension as 'product' | 'region' | 'topic';
          const from = period(args.days as number | undefined);
          const cs = await cells(from, s.to);
          const window = windowOf(from, s.to);
          const analysed = cs.filter((c) => c.topic !== NOT_ANALYSED);
          const labels = new Map(analysed.map((c) => [c.topic, c.label ?? c.topic]));
          const { groups, ranking } = listGroups(analysed, (c) => c[dimension], num, den, minSupport, MAX_FACTS - 1);
          const overall = wilson(sum(analysed, num), sum(analysed, den), minSupport);
          return {
            scope: scopeOf(cs, window),
            facts: [
              fact(1, metric, { dimension: 'overall', key: 'all', label: 'All conversations' }, window, overall),
              ...groups.map((g, i) => fact(i + 2, metric, { dimension, key: g.group, label: dimension === 'topic' ? (labels.get(g.group) ?? g.group) : g.group }, window, g.rate)),
            ],
            trends: [],
            ranking,
            evidence: [],
            insufficient: !overall.sufficient,
          };
        }
        if (tool === 'compare_windows') {
          const days = args.days as number;
          const mid = new Date(s.to.getTime() - days * DAY);
          const start = new Date(mid.getTime() - days * DAY);
          const now = await cells(mid, s.to);
          const current = windowOf(mid, s.to);
          const previous = windowOf(start, mid);
          const topics = topicTrends(now, await cells(start, mid), minSupport).filter((t) => t.key !== 'unclassified');
          const order = { rising: 0, falling: 1, stable: 2, insufficient_data: 3 } as const;
          const shown = [...topics].sort((a, b) => order[a.trend] - order[b.trend] || b.current.count - a.current.count).slice(0, MAX_FACTS);
          const trendFact = (t: TopicTrendDto, i: number): TrendFact => {
            const subject = { dimension: 'topic' as const, key: t.key, label: t.label };
            return { id: `t${i + 1}`, current: fact(2 * i + 1, 'topic_share', subject, current, t.current.share), previous: fact(2 * i + 2, 'topic_share', subject, previous, t.previous.share), difference: t.change.difference, low: t.change.low, high: t.change.high, adjustedPValue: t.change.adjustedPValue ?? null, verdict: t.trend };
          };
          return { scope: scopeOf(now, current), facts: [], trends: shown.map(trendFact), evidence: [], insufficient: topics.every((t) => t.trend === 'insufficient_data') };
        }
        const limit = args.limit as number;
        if (tool === 'find_evidence') {
          const topic = (args.topic as string | undefined) ?? null;
          const field = (args.field as string | undefined) ?? null;
          // A value only narrows a field; without a field it is ignored.
          const value = field ? ((args.value as string | undefined) ?? null) : null;
          // Quotes behind verified claims of each conversation's current extraction only.
          const found = await queryLatest<Omit<EvidenceRow, 'segment_index'>>(tx, Prisma.sql`
            WITH ${latestExtractions({ organizationId, taxonomyVersionId: s.taxonomyVersionId, from: s.from, to: s.to })}
            SELECT DISTINCT ON (es.conversation_id) es.conversation_id, c.external_id, es.segment_id, es.quote
            FROM latest e
            JOIN evidence_spans es ON es.extraction_id = e.id AND es.organization_id = ${organizationId}::uuid
            JOIN conversations c ON c.id = es.conversation_id AND c.organization_id = ${organizationId}::uuid
            LEFT JOIN topic_assignments ta ON ta.extraction_id = e.id AND ta.rank = 0
            LEFT JOIN topics t ON t.id = ta.topic_id
            WHERE (${topic}::text IS NULL OR (t.key = ${topic}::text AND ta.review = 'accepted'))
              AND (${field}::text IS NULL OR (es.field = ${field}::text AND e.fields->${field}::text->>'review' = 'accepted'))
              AND (${field}::text IS NOT NULL OR (es.field = 'topic' AND ta.review = 'accepted') OR (es.field = 'issue' AND e.fields->'issue'->>'review' = 'accepted'))
              AND (${value}::text IS NULL OR e.fields->${field}::text->>'value' = ${value}::text)
            ORDER BY es.conversation_id, es.field, es.start, es.id
            LIMIT ${limit}`);
          // Looked up afterwards: joining every segment of the organization to find a few is slow.
          const segments = await tx.transcriptSegment.findMany({ where: { organizationId, id: { in: found.map((r) => r.segment_id) } }, select: { id: true, segmentIndex: true } });
          const index = new Map(segments.map((x) => [x.id, x.segmentIndex]));
          const rows = found.flatMap((r) => (index.has(r.segment_id) ? [{ ...r, segment_index: index.get(r.segment_id)! }] : []));
          return { ...nothing, evidence: rows.map((r) => evidenceItem(r, r.quote)), insufficient: rows.length === 0 };
        }
        // search_transcripts: case-insensitive substring over stored (masked) segment text.
        const pattern = `%${escapeLike(args.text as string)}%`;
        const rows = await tx.$queryRaw<Array<EvidenceRow & { text: string }>>`
          SELECT DISTINCT ON (ts.conversation_id) ts.conversation_id, c.external_id, ts.id AS segment_id, ts.segment_index, ts.text, '' AS quote
          FROM transcript_segments ts JOIN conversations c ON c.id = ts.conversation_id AND c.organization_id = ${organizationId}::uuid
          WHERE ts.organization_id = ${organizationId}::uuid AND ts.text ILIKE ${pattern}
          ORDER BY ts.conversation_id, ts.segment_index
          LIMIT ${limit}`;
        return { ...nothing, evidence: rows.map((r) => evidenceItem(r, r.text)), insufficient: rows.length === 0 };
      });
    },

    async rejectEvidence(items) {
      if (!items.length) return [];
      const rows = await prisma.transcriptSegment.findMany({ where: { organizationId, id: { in: [...new Set(items.map((e) => e.segmentId))] } }, select: { id: true, conversationId: true, text: true } });
      const byId = new Map(rows.map((r) => [r.id, r]));
      return items.filter((e) => {
        const seg = byId.get(e.segmentId);
        return !seg || seg.conversationId !== e.conversationId || !seg.text.includes(e.quote);
      }).map((e) => e.id);
    },
  };
}

/**
 * The groups to show for a rate, and what can be said about their order (P412). Up to `max`: all of
 * them, largest first. Beyond that the list is cut so that both ends of the ranking stay on it; it
 * used to keep the largest groups, and "the highest rate" was then only the highest among those.
 */
function listGroups(cells: Cell[], key: (c: Cell) => string, num: Measure, den: Measure, minSupport: number, max: number): { groups: Array<{ group: string; rate: RateEstimate }>; ranking: Ranking } {
  const all = [...groupBy(cells, key).entries()]
    .map(([group, cs]) => ({ group, rate: wilson(sum(cs, num), sum(cs, den), minSupport) }))
    .filter((g) => g.rate.denominator > 0)
    .sort((a, b) => b.rate.denominator - a.rate.denominator || a.group.localeCompare(b.group));
  const enough = all.filter((g) => g.rate.sufficient);
  const ranking: Ranking = { groups: enough.length, orders: ['highest', 'lowest'] };
  if (enough.length <= max) return { groups: all.slice(0, max), ranking };
  // Ties are ordered by name, as in the ranking sentence.
  const by = (sign: 1 | -1) => [...enough].sort((a, b) => sign * (b.rate.rate! - a.rate.rate!) || a.group.localeCompare(b.group));
  const top = by(1).slice(0, Math.ceil(max / 2));
  const bottom = by(-1).filter((g) => !top.includes(g)).slice(0, max - top.length);
  return { groups: [...top, ...bottom.reverse()], ranking };
}

interface EvidenceRow {
  conversation_id: string;
  external_id: string;
  segment_id: string;
  segment_index: number;
  quote: string;
}
const evidenceItem = (r: EvidenceRow, text: string): EvidenceItem => ({ id: '', conversationId: r.conversation_id, externalId: r.external_id, segmentId: r.segment_id, segmentIndex: r.segment_index, quote: sliceGraphemes(text, 300) });

// --- threads ------------------------------------------------------------------------------------

export interface ChatMessageRow {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: string | null;
  toolResults: unknown;
  statements: unknown;
  citations: string[];
  flags: string[];
  createdAt: string;
}

const toMessage = (m: { id: string; role: string; content: string; status: string | null; toolResults: Prisma.JsonValue; statements: Prisma.JsonValue; citations: string[]; flags: string[]; createdAt: Date }): ChatMessageRow => ({
  id: m.id,
  role: m.role === 'assistant' ? 'assistant' : 'user',
  content: m.content,
  status: m.status,
  toolResults: m.toolResults,
  statements: m.statements,
  citations: m.citations,
  flags: m.flags,
  createdAt: m.createdAt.toISOString(),
});

export const DEFAULT_THREAD_TITLE = 'New conversation';
export const MAX_QUESTION_CHARS = 1_000;
export const CHAT_PAGE_SIZE = 50;
/** How long a request may hold a thread. Longer than any answer takes; a crashed request frees it by expiry. */
export const THREAD_CLAIM_MS = 120_000;

/**
 * Questions are typed by people and can contain personal data ("the customer at 415-555-0134"). They
 * are masked with the transcript rules before anything else happens, so neither the model provider
 * nor the database nor a log ever receives the original (R306).
 */
export const maskQuestion = (question: string): string => sanitizeFreeText(question.replace(/\s+/g, ' '), MAX_QUESTION_CHARS);
const titleFrom = (maskedQuestion: string) => truncateSafely(maskedQuestion, 80) || DEFAULT_THREAD_TITLE;

export async function createThread(prisma: PrismaClient, organizationId: string, userId: string, title: string) {
  return prisma.chatThread.create({ data: { organizationId, userId, title: sanitizeFreeText(title, 120) || DEFAULT_THREAD_TITLE }, select: { id: true, title: true, createdAt: true, updatedAt: true } });
}

export async function listThreads(prisma: PrismaClient, organizationId: string, userId: string) {
  const rows = await prisma.chatThread.findMany({ where: { organizationId, userId }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: 50, select: { id: true, title: true, createdAt: true, updatedAt: true } });
  return rows.map((r) => ({ id: r.id, title: r.title, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() }));
}

/**
 * One page of a thread, newest messages first by default and oldest-first within the page, or null
 * unless the thread belongs to this user in this organization. `before` is a previousCursor (R308).
 */
export async function getThread(prisma: PrismaClient, organizationId: string, userId: string, threadId: string, page: { before?: string; limit?: number } = {}) {
  const t = await prisma.chatThread.findFirst({ where: { id: threadId, organizationId, userId } });
  if (!t) return null;
  const limit = Math.min(200, Math.max(1, page.limit ?? CHAT_PAGE_SIZE));
  const cursor = page.before === undefined ? null : decodeCursor(page.before, TimeIdCursor);
  if (page.before !== undefined && !cursor) throw new AppError('validation_failed', 'The cursor is not valid.');
  const at = cursor ? new Date(cursor.t) : null;
  const rows = await prisma.chatMessage.findMany({
    where: { organizationId, threadId, ...(cursor && at ? { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: cursor.id } }] } : {}) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
  });
  const shown = rows.slice(0, limit).reverse();
  const oldest = shown[0];
  return {
    id: t.id,
    title: t.title,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    messages: shown.map(toMessage),
    previousCursor: rows.length > limit && oldest ? encodeCursor({ t: oldest.createdAt.toISOString(), id: oldest.id }) : null,
  };
}

/** The last messages of a thread, oldest first, for the planner's context (bounded, and masked again for rows stored before masking). */
export async function recentHistory(prisma: PrismaClient, organizationId: string, threadId: string, limit = 6) {
  const rows = await prisma.chatMessage.findMany({ where: { organizationId, threadId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit, select: { role: true, content: true } });
  return rows.reverse().map((r) => ({ role: r.role === 'assistant' ? ('assistant' as const) : ('user' as const), content: sanitizeFreeText(r.content, 500) }));
}

/**
 * Claims a thread for one question (R309). Returns the claim token, or null while another request
 * holds it. The check and the claim are one statement, so it works across API processes.
 */
export async function claimThread(prisma: PrismaClient, organizationId: string, userId: string, threadId: string, claimMs = THREAD_CLAIM_MS): Promise<string | null> {
  const token = crypto.randomUUID();
  const claimed = await prisma.$executeRaw`
    UPDATE chat_threads SET answering_token = ${token}::uuid, answering_until = now() + ${claimMs} * interval '1 millisecond'
    WHERE id = ${threadId}::uuid AND organization_id = ${organizationId}::uuid AND user_id = ${userId}::uuid AND (answering_until IS NULL OR answering_until < now())`;
  return claimed === 1 ? token : null;
}

export async function releaseThread(prisma: PrismaClient, organizationId: string, threadId: string, token: string): Promise<void> {
  await prisma.$executeRaw`UPDATE chat_threads SET answering_token = NULL, answering_until = NULL WHERE id = ${threadId}::uuid AND organization_id = ${organizationId}::uuid AND answering_token = ${token}::uuid`;
}

export interface Exchange {
  organizationId: string;
  threadId: string;
  /** The claim this answer was made under; a request that lost its claim saves nothing. */
  claim: string;
  /** Already masked (maskQuestion). */
  question: string;
  answer: string;
  status: string;
  toolResults: readonly object[];
  statements: readonly object[];
  citations: string[];
  flags: string[];
  provider: string;
  model: string;
  promptVersion: string;
  modelCalls: number;
}

/** Stores a question and its answer together, after everything already in the thread, and frees the thread. */
export async function saveExchange(prisma: PrismaClient, x: Exchange): Promise<ChatMessageRow> {
  return prisma.$transaction(async (tx) => {
    const [thread] = await tx.$queryRaw<Array<{ title: string }>>`SELECT title FROM chat_threads WHERE id = ${x.threadId}::uuid AND organization_id = ${x.organizationId}::uuid AND answering_token = ${x.claim}::uuid AND answering_until > now() FOR UPDATE`;
    if (!thread) throw new AppError('conflict', 'This answer took too long and was discarded. Ask again.');
    // A conversation deleted while the answer was being written must not live on in it (P402).
    const quoted = new Set((x.toolResults as ReadonlyArray<{ evidence?: ReadonlyArray<{ conversationId: string }> }>).flatMap((r) => (r.evidence ?? []).map((e) => e.conversationId)));
    if ((await lockConversations(tx, x.organizationId, quoted)).size !== quoted.size) throw new AppError('conflict', 'A conversation this answer quotes has just been deleted. Ask again.');
    // Strictly after the last message, even if this server's clock is behind the one that wrote it.
    const last = await tx.chatMessage.findFirst({ where: { threadId: x.threadId, organizationId: x.organizationId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { createdAt: true } });
    const asked = new Date(Math.max(Date.now(), (last?.createdAt.getTime() ?? 0) + 1));
    await tx.chatMessage.create({ data: { organizationId: x.organizationId, threadId: x.threadId, role: 'user', content: x.question, createdAt: asked } });
    const assistant = await tx.chatMessage.create({
      data: {
        organizationId: x.organizationId,
        threadId: x.threadId,
        role: 'assistant',
        content: x.answer,
        status: x.status,
        toolResults: x.toolResults,
        statements: x.statements,
        citations: x.citations,
        flags: x.flags,
        provider: x.provider,
        model: x.model,
        promptVersion: x.promptVersion,
        modelCalls: x.modelCalls,
        createdAt: new Date(asked.getTime() + 1),
      },
    });
    // A thread still on its default title is named after its first question.
    await tx.chatThread.update({ where: { id: x.threadId }, data: { answeringToken: null, answeringUntil: null, ...(thread.title === DEFAULT_THREAD_TITLE ? { title: titleFrom(x.question) } : {}) } });
    return toMessage(assistant);
  });
}
