/** Seeds exact analysed conversations straight into the database, for tests that need known counts, dates and versions. */
import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient, SeededTenant } from '@cie/db';

export interface Spec {
  /** Leading hex digits of the conversation id: controls order where ids break ties. */
  idPrefix?: string;
  startedAt: string;
  product?: string | null;
  region?: string | null;
  topic: string;
  topicReview?: 'accepted' | 'needs_review';
  resolution?: 'resolved' | 'unresolved' | 'escalated' | 'callback_scheduled';
  sentiment?: 'positive' | 'neutral' | 'negative' | 'mixed';
  quote?: string;
  /** Earlier extractions of the same conversation, replaced by this one. */
  earlier?: Array<Pick<Spec, 'topic' | 'quote' | 'resolution'>>;
}

const pad = (prefix: string) => {
  const u = randomUUID();
  return `${prefix}${u.slice(prefix.length)}`;
};
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export class Scenario {
  private constructor(
    private readonly prisma: PrismaClient,
    readonly tenant: SeededTenant,
    private readonly batchId: string,
    readonly taxonomyVersionId: string,
    private readonly topics: Map<string, string>,
    private readonly runs: string[],
  ) {}

  static async create(prisma: PrismaClient, tenant: SeededTenant, topicKeys: string[], generations = 2): Promise<Scenario> {
    const organizationId = tenant.organizationId;
    const batch = await prisma.ingestionBatch.create({ data: { organizationId, status: 'completed', schemaVersion: 't', parserVersion: 't', redactionVersion: 't' } });
    const taxonomy = await prisma.taxonomyVersion.create({ data: { organizationId, version: 1, source: 'fixture', sampleSize: 0 } });
    const topics = new Map<string, string>();
    for (const key of new Set([...topicKeys, 'unclassified'])) topics.set(key, (await prisma.topic.create({ data: { organizationId, taxonomyVersionId: taxonomy.id, key, label: key.replaceAll('_', ' '), description: key } })).id);
    const runs: string[] = [];
    for (let i = 0; i < generations; i++) runs.push((await prisma.agentRun.create({ data: { organizationId, kind: 'fixture', status: 'succeeded', idempotencyKey: `fixture-${randomUUID()}`, schemaVersion: 't' } })).id);
    return new Scenario(prisma, tenant, batch.id, taxonomy.id, topics, runs);
  }

  async add(specs: Spec[]): Promise<string[]> {
    const organizationId = this.tenant.organizationId;
    const conversations: Parameters<PrismaClient['conversation']['createMany']>[0] = { data: [] };
    const segments: Parameters<PrismaClient['transcriptSegment']['createMany']>[0] = { data: [] };
    const extractions: Parameters<PrismaClient['extraction']['createMany']>[0] = { data: [] };
    const assignments: Parameters<PrismaClient['topicAssignment']['createMany']>[0] = { data: [] };
    const spans: Parameters<PrismaClient['evidenceSpan']['createMany']>[0] = { data: [] };
    const push = <T>(target: { data: T | T[] }, row: T) => (target.data as T[]).push(row);
    const ids: string[] = [];
    for (const s of specs) {
      const id = pad(s.idPrefix ?? '');
      ids.push(id);
      const versions = [...(s.earlier ?? []), s];
      const text = versions.map((v, i) => v.quote ?? `Quote ${i} of ${id}`).join('\n');
      const segmentId = randomUUID();
      push(conversations, { id, organizationId, batchId: this.batchId, externalId: `sc-${id}`, startedAt: new Date(s.startedAt), product: s.product ?? null, region: s.region ?? null, transcriptText: text, preview: text.slice(0, 200), segmentCount: 1, charCount: text.length, contentHash: hash(id), redactionVersion: 't', schemaVersion: 't' });
      push(segments, { id: segmentId, organizationId, conversationId: id, segmentIndex: 0, speaker: 'customer' as const, text, charStart: 0, charEnd: text.length });
      versions.forEach((v, i) => {
        const extractionId = randomUUID();
        const quote = v.quote ?? `Quote ${i} of ${id}`;
        const start = text.indexOf(quote);
        const claim = (value: string | undefined) => (value ? { status: 'present', value, review: 'accepted', reasons: [], evidence: [] } : { status: 'not_mentioned', value: null, review: 'accepted', reasons: [], evidence: [] });
        const review = i === versions.length - 1 ? (s.topicReview ?? 'accepted') : 'accepted';
        push(extractions, { id: extractionId, organizationId, runId: this.runs[i]!, conversationId: id, taxonomyVersionId: this.taxonomyVersionId, schemaVersion: 'extraction.v3', status: 'accepted' as const, fields: { sentiment: claim(i === versions.length - 1 ? s.sentiment : undefined), resolution: claim(v.resolution) }, confidence: 1, support: 1, rounds: 0, modelCalls: 0, createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)) });
        push(assignments, { organizationId, extractionId, conversationId: id, topicId: this.topics.get(v.topic)!, rank: 0, confidence: 1, review });
        push(spans, { organizationId, extractionId, conversationId: id, segmentId, field: 'topic', topicKey: v.topic, start, end: start + quote.length, quote });
        if (v.resolution) push(spans, { organizationId, extractionId, conversationId: id, segmentId, field: 'resolution', start, end: start + quote.length, quote });
      });
    }
    await this.prisma.conversation.createMany(conversations);
    await this.prisma.transcriptSegment.createMany(segments);
    await this.prisma.extraction.createMany(extractions);
    await this.prisma.topicAssignment.createMany(assignments);
    await this.prisma.evidenceSpan.createMany(spans);
    return ids;
  }
}

/** `n` copies of a spec, spread over the hours of its day. */
export const times = (n: number, spec: Spec): Spec[] => Array.from({ length: n }, (_, i) => ({ ...spec, startedAt: new Date(Date.parse(spec.startedAt) + (i % 600) * 60_000).toISOString() }));
