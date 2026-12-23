import {
  ANALYTICS_LIMITS,
  AppError,
  compareRates,
  comparisonWarnings,
  holmSignificant,
  RATE_DEFINITIONS,
  wilson,
  type GroupRateDto,
  type IntelligenceOverviewDto,
  type IntelligenceQuery,
  type RateEstimate,
  type StratumCounts,
  type TopicTrendDto,
} from '@cie/contracts';
import { Prisma, type PrismaClient } from '@prisma/client';

/** Exact counts for one (topic, product, region, week) cell of the window. */
export interface Cell {
  topic: string;
  label: string | null;
  product: string;
  region: string;
  week: Date;
  population: number;
  analysed: number;
  topicVerified: number;
  needsReview: number;
  sentimentClaims: number;
  positive: number;
  neutral: number;
  negative: number;
  mixed: number;
  sentimentUnverified: number;
  resolutionClaims: number;
  resolved: number;
  /** Every verified outcome other than "resolved": the numerator of the unresolved rate everywhere (R313). */
  notResolved: number;
  unresolved: number;
  escalated: number;
  callback: number;
  complaintBasis: number;
  complaints: number;
}

export const NOT_ANALYSED = '(not analysed)';
const MISSING = '(missing)';

export interface AnalyticsFilter {
  organizationId: string;
  taxonomyVersionId: string;
  from: Date;
  to: Date;
  product?: string | null;
  region?: string | null;
}

/**
 * Runs `fn` read-only with a statement timeout: analytics can never write, and a pathological query
 * is cancelled by PostgreSQL instead of holding a connection.
 */
export async function readOnly<T>(prisma: PrismaClient, timeoutMs: number, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const limit = Math.max(100, Math.min(60_000, Math.floor(timeoutMs)));
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${limit}`);
    // Grouping a large window sorts wide rows; the 4 MB default would spill them to disk. Bounded per query.
    await tx.$executeRawUnsafe(`SET LOCAL work_mem = '32MB'`);
    // After five runs PostgreSQL may reuse one plan for every value; optional filters ("$1 IS NULL OR ...")
    // and topic keys make that plan several times slower than planning again (docs/BENCHMARKS.md).
    await tx.$executeRawUnsafe('SET LOCAL plan_cache_mode = force_custom_plan');
    return fn(tx);
    // Prisma's default closes a transaction after 5 seconds, sooner than `limit`. Callers run at most two long queries.
  }, { timeout: 2 * limit + 1_000 });
}

/**
 * Runs a query built on latestExtractions. PostgreSQL has no statistics about a new customer, a new
 * topic list or a fresh database until its next automatic ANALYZE; it then expects one row, picks
 * nested loops and repeats the whole `latest` step for every conversation (cubic: 1,500 conversations
 * did not finish in 20 seconds). All joins here are equalities, so hash joins always apply and keep
 * the time proportional to the data, whatever the statistics say.
 */
export async function queryLatest<T>(tx: Prisma.TransactionClient, sql: Prisma.Sql): Promise<T[]> {
  await tx.$executeRawUnsafe('SET LOCAL enable_nestloop = off');
  const rows = await tx.$queryRaw<T[]>(sql);
  await tx.$executeRawUnsafe('SET LOCAL enable_nestloop = on');
  return rows;
}

/**
 * CTEs `scope` (conversations in the window and filters) and `latest` (each one's newest extraction
 * within the taxonomy). Counts and quotes both start from these, so a quote can never come from
 * outside the window (R302) or from an extraction that a newer one replaced (R304). Run it with queryLatest.
 */
export function latestExtractions(f: AnalyticsFilter): Prisma.Sql {
  return Prisma.sql`
    scope AS (
      SELECT c.id, COALESCE(c.product, ${MISSING}) AS product, COALESCE(c.region, ${MISSING}) AS region, date_trunc('week', c.started_at AT TIME ZONE 'UTC') AS week
      FROM conversations c
      WHERE c.organization_id = ${f.organizationId}::uuid AND c.started_at >= ${f.from} AND c.started_at < ${f.to}
        AND (${f.product ?? null}::text IS NULL OR c.product = ${f.product ?? null}::text)
        AND (${f.region ?? null}::text IS NULL OR c.region = ${f.region ?? null}::text)
    ),
    latest AS (
      SELECT DISTINCT ON (e.conversation_id) e.id, e.conversation_id, e.status::text AS status, e.fields
      FROM extractions e JOIN scope s ON s.id = e.conversation_id
      WHERE e.organization_id = ${f.organizationId}::uuid AND e.taxonomy_version_id = ${f.taxonomyVersionId}::uuid
      ORDER BY e.conversation_id, e.created_at DESC, e.id DESC
    )`;
}

/**
 * One query, grouped by topic, product, region and ISO week (UTC): every number on the dashboard is
 * summed from these exact integer counts, so the numbers always agree with each other. The latest
 * extraction per conversation within the taxonomy is used. Every condition is a bound parameter.
 */
export const windowCellsSql = (f: AnalyticsFilter): Prisma.Sql => Prisma.sql`
    WITH ${latestExtractions(f)},
    rows AS (
      SELECT s.product, s.region, s.week, l.id IS NOT NULL AS analysed, l.status,
             COALESCE(t.key, ${NOT_ANALYSED}) AS topic, t.label, ta.review AS topic_review,
             (l.fields->'sentiment'->>'status' = 'present' AND l.fields->'sentiment'->>'review' = 'accepted') AS s_ok,
             (l.fields->'sentiment'->>'status' = 'present' AND l.fields->'sentiment'->>'review' <> 'accepted') AS s_unverified,
             l.fields->'sentiment'->>'value' AS s_value,
             (l.fields->'resolution'->>'status' = 'present' AND l.fields->'resolution'->>'review' = 'accepted') AS r_ok,
             l.fields->'resolution'->>'value' AS r_value
      FROM scope s
      LEFT JOIN latest l ON l.conversation_id = s.id
      LEFT JOIN topic_assignments ta ON ta.extraction_id = l.id AND ta.rank = 0 AND ta.organization_id = ${f.organizationId}::uuid
      LEFT JOIN topics t ON t.id = ta.topic_id AND t.organization_id = ${f.organizationId}::uuid
    )
    SELECT topic, label, product, region, week,
      count(*)::int AS population,
      count(*) FILTER (WHERE analysed)::int AS analysed,
      count(*) FILTER (WHERE topic_review = 'accepted' AND topic <> 'unclassified')::int AS topic_verified,
      count(*) FILTER (WHERE status = 'needs_review')::int AS needs_review,
      count(*) FILTER (WHERE s_ok)::int AS sentiment_claims,
      count(*) FILTER (WHERE s_ok AND s_value = 'positive')::int AS positive,
      count(*) FILTER (WHERE s_ok AND s_value = 'neutral')::int AS neutral,
      count(*) FILTER (WHERE s_ok AND s_value = 'negative')::int AS negative,
      count(*) FILTER (WHERE s_ok AND s_value = 'mixed')::int AS mixed,
      count(*) FILTER (WHERE s_unverified)::int AS sentiment_unverified,
      count(*) FILTER (WHERE r_ok)::int AS resolution_claims,
      count(*) FILTER (WHERE r_ok AND r_value = 'resolved')::int AS resolved,
      count(*) FILTER (WHERE r_ok AND r_value = 'unresolved')::int AS unresolved,
      count(*) FILTER (WHERE r_ok AND r_value = 'escalated')::int AS escalated,
      count(*) FILTER (WHERE r_ok AND r_value = 'callback_scheduled')::int AS callback,
      count(*) FILTER (WHERE s_ok OR r_ok)::int AS complaint_basis,
      count(*) FILTER (WHERE (s_ok AND s_value IN ('negative', 'mixed')) OR (r_ok AND r_value IN ('unresolved', 'escalated')))::int AS complaints
    FROM rows
    GROUP BY topic, label, product, region, week
    ORDER BY topic, product, region, week`;

/** Runs windowCellsSql. */
export async function windowCells(tx: Prisma.TransactionClient, f: AnalyticsFilter): Promise<Cell[]> {
  const rows = await queryLatest<Record<string, unknown>>(tx, windowCellsSql(f));
  return rows.map((r) => ({
    topic: String(r.topic),
    label: typeof r.label === 'string' ? r.label : null,
    product: String(r.product),
    region: String(r.region),
    week: r.week as Date,
    population: Number(r.population),
    analysed: Number(r.analysed),
    topicVerified: Number(r.topic_verified),
    needsReview: Number(r.needs_review),
    sentimentClaims: Number(r.sentiment_claims),
    positive: Number(r.positive),
    neutral: Number(r.neutral),
    negative: Number(r.negative),
    mixed: Number(r.mixed),
    sentimentUnverified: Number(r.sentiment_unverified),
    resolutionClaims: Number(r.resolution_claims),
    resolved: Number(r.resolved),
    notResolved: Number(r.resolution_claims) - Number(r.resolved),
    unresolved: Number(r.unresolved),
    escalated: Number(r.escalated),
    callback: Number(r.callback),
    complaintBasis: Number(r.complaint_basis),
    complaints: Number(r.complaints),
  }));
}

export type Measure = Exclude<keyof Cell, 'topic' | 'label' | 'product' | 'region' | 'week'>;
export const sum = (cells: Cell[], m: Measure) => cells.reduce((n, c) => n + c[m], 0);

export function groupBy(cells: Cell[], key: (c: Cell) => string): Map<string, Cell[]> {
  const out = new Map<string, Cell[]>();
  for (const c of cells) {
    const k = key(c);
    const list = out.get(k);
    if (list) list.push(c);
    else out.set(k, [c]);
  }
  return out;
}

/**
 * A rate per group, each compared with all other groups together. Comparisons carry warnings when
 * they could mislead: small groups, very unequal sizes, a gap that is not significant, or a gap that
 * reverses within the strata (Simpson's paradox).
 */
export function groupRates(cells: Cell[], key: (c: Cell) => string, num: Measure, den: Measure, minSupport: number, stratum?: (c: Cell) => string): GroupRateDto[] {
  const groups = [...groupBy(cells, key).entries()]
    .map(([group, cs]) => ({ group, cs, k: sum(cs, num), n: sum(cs, den) }))
    .filter((g) => g.n > 0)
    .sort((a, b) => b.n - a.n || a.group.localeCompare(b.group))
    .slice(0, ANALYTICS_LIMITS.maxGroups);
  const total = { k: sum(cells, num), n: sum(cells, den) };
  const rates = groups.map((g) => ({ rate: wilson(g.k, g.n, minSupport), other: wilson(total.k - g.k, total.n - g.n, minSupport) }));
  // All groups are read side by side, so their tests are corrected together (R314).
  const diffs = holmSignificant(rates.map((r) => compareRates(r.rate, r.other)));
  return groups.map((g, i) => {
    const { rate, other } = rates[i]!;
    const diff = diffs[i]!;
    let strata: StratumCounts[] | undefined;
    if (stratum) {
      const rest = cells.filter((c) => key(c) !== g.group);
      const names = new Set([...g.cs, ...rest].map(stratum));
      strata = [...names].map((s) => {
        const a = g.cs.filter((c) => stratum(c) === s);
        const b = rest.filter((c) => stratum(c) === s);
        return { stratum: s, a: { k: sum(a, num), n: sum(a, den) }, b: { k: sum(b, num), n: sum(b, den) } };
      });
    }
    return { group: g.group, rate, versusRest: { ...diff, adjustedPValue: diff.adjustedPValue ?? null }, warnings: other.denominator ? comparisonWarnings(rate, other, diff, strata) : ['below_minimum_support'] };
  });
}

/** Shares of each topic in two windows, tested together: with many topics, some differ by chance (R314). */
function trendFamily(counts: Array<[number, number]>, totalNow: number, totalBefore: number, minSupport: number) {
  const shares = counts.map(([count, prevCount]) => ({ count, prevCount, share: wilson(count, totalNow, minSupport), prevShare: wilson(prevCount, totalBefore, minSupport) }));
  const changes = holmSignificant(shares.map((s) => compareRates(s.share, s.prevShare)));
  return shares.map((s, i) => {
    const change = { ...changes[i]!, adjustedPValue: changes[i]!.adjustedPValue ?? null };
    const enough = s.share.sufficient && s.prevShare.sufficient && s.count + s.prevCount >= minSupport;
    const trend: TopicTrendDto['trend'] = !enough ? 'insufficient_data' : change.significant ? (change.difference! > 0 ? 'rising' : 'falling') : 'stable';
    return { ...s, change, trend };
  });
}

export function topicTrends(current: Cell[], previous: Cell[], minSupport: number): TopicTrendDto[] {
  const analysedNow = sum(current, 'analysed');
  const analysedBefore = sum(previous, 'analysed');
  const now = groupBy(current.filter((c) => c.topic !== NOT_ANALYSED), (c) => c.topic);
  const before = groupBy(previous.filter((c) => c.topic !== NOT_ANALYSED), (c) => c.topic);
  const keys = [...new Set([...now.keys(), ...before.keys()])];
  const all = trendFamily(keys.map((k) => [sum(now.get(k) ?? [], 'analysed'), sum(before.get(k) ?? [], 'analysed')]), analysedNow, analysedBefore, minSupport);
  // The same question asked of verified topics only, with verified topics as the denominator, so a
  // change in how much was verified does not look like a change in what customers called about.
  const verified = trendFamily(keys.map((k) => [sum(now.get(k) ?? [], 'topicVerified'), sum(before.get(k) ?? [], 'topicVerified')]), sum(current, 'topicVerified'), sum(previous, 'topicVerified'), minSupport);
  return keys
    .map((key, i): TopicTrendDto => {
      const cs = now.get(key) ?? [];
      const ps = before.get(key) ?? [];
      const { count, prevCount, share, prevShare, change, trend } = all[i]!;
      const label = cs.find((c) => c.label)?.label ?? ps.find((c) => c.label)?.label ?? key;
      return { key, label, topicId: null, current: { count, verified: sum(cs, 'topicVerified'), share }, previous: { count: prevCount, share: prevShare }, change, trend, verifiedTrend: verified[i]!.trend, basis: 'all_extractions' };
    })
    .sort((a, b) => b.current.count - a.current.count || a.key.localeCompare(b.key));
}

export const COMPLAINT_DEFINITION =
  'A complaint is an analysed conversation with a verified negative or mixed sentiment, or a verified unresolved or escalated outcome. The denominator is conversations with at least one of those two claims verified.';

/** Resolves the taxonomy: the requested one (must belong to the organization) or the newest active one. */
export async function resolveTaxonomy(prisma: PrismaClient, organizationId: string, requested?: string): Promise<string> {
  const t = requested
    ? await prisma.taxonomyVersion.findFirst({ where: { id: requested, organizationId }, select: { id: true } })
    : await prisma.taxonomyVersion.findFirst({ where: { organizationId, status: 'active' }, orderBy: { version: 'desc' }, select: { id: true } });
  if (!t) throw new AppError('not_found', requested ? 'Taxonomy not found.' : 'There is no taxonomy yet. Run an analysis first.');
  return t.id;
}

/**
 * The business-intelligence overview for a window, compared with the window of equal length just
 * before it. All counts are exact; rates carry 95% Wilson intervals; anything below the minimum
 * support is reported but not compared, ranked or called a trend.
 */
export async function intelligenceOverview(prisma: PrismaClient, organizationId: string, q: IntelligenceQuery, timeoutMs = 10_000): Promise<IntelligenceOverviewDto> {
  const taxonomyVersionId = await resolveTaxonomy(prisma, organizationId, q.taxonomyVersionId);
  const from = new Date(q.from);
  const to = new Date(q.to);
  const span = to.getTime() - from.getTime();
  const previousFrom = new Date(from.getTime() - span);
  const filter = { organizationId, taxonomyVersionId, product: q.product ?? null, region: q.region ?? null };
  const [current, previous] = await readOnly(prisma, timeoutMs, async (tx) => [await windowCells(tx, { ...filter, from, to }), await windowCells(tx, { ...filter, from: previousFrom, to: from })]);
  const ms = q.minSupport;
  const analysed = current.filter((c) => c.topic !== NOT_ANALYSED);
  const analysedCount = sum(current, 'analysed');
  const claims = sum(current, 'sentimentClaims');
  const rate = (k: number, n: number): RateEstimate => wilson(k, n, ms);
  const weeklyTopics = topicTrends(current, previous, ms)
    .filter((t) => t.key !== 'unclassified')
    .slice(0, ANALYTICS_LIMITS.weeklyTopics)
    .map((t) => t.key);
  const weekly = [...groupBy(analysed.filter((c) => weeklyTopics.includes(c.topic)), (c) => `${c.week.toISOString()}\u0000${c.topic}`).entries()]
    .map(([k, cs]) => ({ week: k.split('\u0000')[0]!, topic: k.split('\u0000')[1]!, count: sum(cs, 'analysed') }))
    .sort((a, b) => a.week.localeCompare(b.week) || a.topic.localeCompare(b.topic));
  const topicIds = new Map((await prisma.topic.findMany({ where: { organizationId, taxonomyVersionId }, select: { id: true, key: true } })).map((t) => [t.key, t.id]));
  return {
    query: { from: from.toISOString(), to: to.toISOString(), previousFrom: previousFrom.toISOString(), previousTo: from.toISOString(), taxonomyVersionId, product: q.product ?? null, region: q.region ?? null, minSupport: ms },
    generatedAt: new Date().toISOString(),
    coverage: {
      population: sum(current, 'population'),
      analysed: analysedCount,
      analysedShare: rate(analysedCount, sum(current, 'population')),
      verifiedTopicShare: rate(sum(current, 'topicVerified'), analysedCount),
      needsReview: sum(current, 'needsReview'),
    },
    topics: topicTrends(current, previous, ms).map((t) => ({ ...t, topicId: topicIds.get(t.key) ?? null })),
    sentiment: {
      claims,
      distribution: (['negative', 'mixed', 'neutral', 'positive'] as const).map((v) => ({ value: v, count: sum(current, v), share: rate(sum(current, v), claims) })),
      unverifiedClaims: sum(current, 'sentimentUnverified'),
    },
    resolution: {
      definition: RATE_DEFINITIONS.resolution_rate,
      overall: rate(sum(current, 'resolved'), sum(current, 'resolutionClaims')),
      byProduct: groupRates(analysed, (c) => c.product, 'resolved', 'resolutionClaims', ms, (c) => c.region),
      byRegion: groupRates(analysed, (c) => c.region, 'resolved', 'resolutionClaims', ms, (c) => c.product),
      byTopic: groupRates(analysed, (c) => c.topic, 'resolved', 'resolutionClaims', ms),
    },
    complaints: {
      definition: COMPLAINT_DEFINITION,
      overall: rate(sum(current, 'complaints'), sum(current, 'complaintBasis')),
      byProduct: groupRates(analysed, (c) => c.product, 'complaints', 'complaintBasis', ms, (c) => c.region),
      byRegion: groupRates(analysed, (c) => c.region, 'complaints', 'complaintBasis', ms, (c) => c.product),
    },
    weekly,
    notes: [
      'Counts are exact. Intervals are 95% Wilson intervals; differences use Newcombe intervals and a two-proportion z-test.',
      `Groups with fewer than ${ms} conversations in the denominator are shown but not compared, ranked or called a trend.`,
      'Topic counts include every stored primary topic; "verified" counts only topics the critic passed. Sentiment, resolution and complaint rates use verified claims only.',
      'Product, region and time come from the uploaded data. A comparison between two groups is not evidence of cause.',
    ],
  };
}

/** For tests and the chat tools: the exact cells of a window. */
export async function windowCellsFor(prisma: PrismaClient, f: AnalyticsFilter, timeoutMs = 10_000): Promise<Cell[]> {
  return readOnly(prisma, timeoutMs, (tx) => windowCells(tx, f));
}

