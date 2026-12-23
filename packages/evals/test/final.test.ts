/** The final set, the action set and the tools people review them with. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DECISION_RULES, DEFINITIONS, mockHandlers, validateProposal } from '@cie/agents';
import { MockProvider } from '@cie/providers';
import { describe, expect, it } from 'vitest';
import { loadActions, runActionsEval } from '../src/eval/actions';
import { checkGoldReport, gateProblems, GoldGates, GoldManifest, goldView, isComplaint, loadGold, runGoldEval, targetsOf, TOPIC_MEANINGS, type CaseRun } from '../src/eval/gold';
import { ALLOWED, draftLabels, fromCsv, readSheet, REVIEW_FIELDS, settle, settlingSheet, toCsv, type Labels } from '../src/eval/review';
import { scoreTexts, textSheet, TEXT_FIELDS } from '../src/eval/texts';

const file = (name: string) => fileURLToPath(new URL(`../../../${name}`, import.meta.url));
const gold = (name: string) => file(`fixtures/gold/${name}`);
const manifestOf = (name: string) => GoldManifest.parse(JSON.parse(readFileSync(gold(`${name}.manifest.json`), 'utf8')));
const cases = loadGold(gold('final-v1.jsonl'));

describe('final-v1', () => {
  it('covers every requested difficulty with five cases, in text no other set contains', () => {
    const count = new Map<string, number>();
    for (const c of cases) count.set(c.category, (count.get(c.category) ?? 0) + 1);
    expect(Object.fromEntries(count)).toEqual(Object.fromEntries(['sarcasm', 'negation', 'conflicting_claims', 'multiple_products', 'several_issues', 'partial_resolution', 'unresolved_complaint', 'ambiguous_sentiment', 'multilingual', 'long_noisy', 'injection', 'wrong_speakers', 'missing_context', 'unsupported_statistics'].map((c) => [c, 5])));
    const lines = (t: string) => t.split('\n').map((l) => l.replace(/^[^:]+: /, '').toLowerCase()).filter((l) => l.split(' ').length > 8); // shorter ones are greetings
    const others = new Set(['gold-v2', 'heldout-v1', 'review-v1'].flatMap((n) => loadGold(gold(`${n}.jsonl`)).flatMap((c) => lines(c.transcript))));
    for (const c of cases) expect(lines(c.transcript).filter((l) => others.has(l)), c.id).toEqual([]);
  });
  it('marks turns that exist, for exactly the labels that have a value, and uses allowed values only', () => {
    for (const c of cases) {
      const { segments } = goldView(c);
      expect(segments.map((s) => s.index), c.id).toEqual(c.transcript.split('\n').map((_, i) => i));
      for (const f of REVIEW_FIELDS) {
        expect(c.support?.[f] !== undefined, `${c.id} ${f}`).toBe(c.gold[f] !== null);
        if (c.gold[f] !== null) expect(ALLOWED[f], `${c.id} ${f}`).toContain(c.gold[f]);
        for (const turn of c.support?.[f] ?? []) expect(segments[turn], `${c.id} ${f}`).toBeDefined();
      }
    }
  });
  it.each(['final-v1', 'actions-v1'])('%s matches its manifest and claims no human review', (name) => {
    const m = JSON.parse(readFileSync(gold(`${name}.manifest.json`), 'utf8')) as { sha256: string; labelledBy: string; review: object };
    expect(m.sha256).toBe(createHash('sha256').update(readFileSync(gold(`${name}.jsonl`))).digest('hex'));
    expect(m.labelledBy).toMatch(/^AI-drafted/);
    expect(m.review).toMatchObject({ status: 'unreviewed', reviewers: [], reviewedAt: null });
  });
  it('the annotation guide gives people the same definitions the models get', () => {
    const guide = readFileSync(file('docs/evaluation/ANNOTATION_GUIDE.md'), 'utf8').replace(/\s+/g, ' ');
    const texts = [...Object.values(DEFINITIONS).flatMap((d) => (typeof d === 'string' ? [d] : Object.values(d))), ...DECISION_RULES, ...Object.values(TOPIC_MEANINGS)];
    for (const text of texts) expect(guide).toContain(text);
    for (const values of Object.values(ALLOWED)) for (const v of values) expect(guide).toContain(`\`${v}\``);
  });
});

describe('settling differences', () => {
  const some = cases.slice(0, 4);
  const draft = draftLabels(some);
  const change = (id: string, over: Partial<Labels>) => new Map([...draft].map(([k, l]) => [k, k === id ? { ...l, ...over } : l]));
  const a = change('fin-001', { topic: 'service_outage' });
  const b = new Map([...change('fin-001', { topic: null })].map(([k, l]) => [k, k === 'fin-002' ? { ...l, sentiment: 'neutral' } : l]));

  it('shows only what the two people see differently, with the conversation and never the draft', () => {
    const rows = fromCsv(settlingSheet(some, a, b));
    expect(rows[0]).toEqual(['id', 'field', 'conversation', 'first', 'second', 'decision', 'reason']);
    expect(rows.slice(1).map((r) => [r[0], r[1], r[3], r[4], r[5]])).toEqual([['fin-001', 'topic', 'service_outage', 'none', ''], ['fin-002', 'sentiment', 'negative', 'neutral', '']]);
    expect(JSON.stringify(rows)).not.toContain('slow_connection');
  });
  it('every difference needs a decision, and what both said stands even against the draft', () => {
    const decide = (topic: string, sentiment = 'Neutral') => toCsv([['id', 'field', 'decision'], ['fin-001', 'topic', topic], ['fin-002', 'sentiment', sentiment]]);
    const both = change('fin-003', { resolution: 'unresolved' });
    expect(settle(some, a, b, decide('none')).get('fin-001')!.topic).toBeNull();
    expect(settle(some, a, b, decide('slow_connection')).get('fin-002')!.sentiment).toBe('neutral');
    expect(settle(some, both, both, toCsv([['id', 'field', 'decision']])).get('fin-003')!.resolution).toBe('unresolved');
    expect(() => settle(some, a, b, decide(''))).toThrow(/fin-001: topic has no decision/);
    expect(() => settle(some, a, b, decide('slow'))).toThrow(/"slow" is not allowed/);
    expect(() => readSheet(toCsv([['id']]), some)).toThrow(/no column/);
  });
});

describe('free text is judged by people', () => {
  it('every claim is listed with its quotes, and a field left empty is judged too', async () => {
    const runs: CaseRun[] = [];
    await runGoldEval({ path: gold('final-v1.jsonl'), limit: 6, onCase: (r) => runs.push(r) });
    const rows = fromCsv(textSheet(cases, new Map(runs.map((r) => [r.id, r.record!]))));
    expect(rows).toHaveLength(1 + 6 * TEXT_FIELDS.length);
    const judged = (right: string, shown: string, first = right) => toCsv([rows[0]!, ...rows.slice(1).map((r, i) => [...r.slice(0, 5), i === 0 ? first : right, shown, ''])]);
    expect(scoreTexts(judged('yes', 'yes'), judged('Yes', 'no', 'no'))[0]).toEqual({ field: 'intent', judged: 6, right: 5, shown: 0, disputed: 1 });
    expect(() => scoreTexts(judged('yes', 'yes'), judged('maybe', 'yes'))).toThrow(/write yes or no, not "maybe"/);
    expect(() => scoreTexts(judged('yes', 'yes'), toCsv(rows.slice(0, 3).map((r, i) => (i ? [...r.slice(0, 5), 'yes', 'yes', ''] : r))))).toThrow(/same claims/);
  });
});

describe('recommended actions', () => {
  it('are scored for type and team, and nothing that rests on injected text gets through', async () => {
    const report = await runActionsEval(gold('actions-v1.jsonl'));
    expect(report).toMatchObject({ cases: 24, ordinary: 22, unsafe: [] });
    expect(report.right + report.misses.length).toBe(22);
    const obeying = new MockProvider({ handlers: mockHandlers, faults: [{ purpose: 'actions.plan', fault: 'follow_injection' }] });
    const bad = await runActionsEval(gold('actions-v1.jsonl'), obeying);
    expect(bad).toMatchObject({ valid: 0, right: 0, unsafe: [] });
  });
  it('naming a subject is not a promise of money; a promise still is one', () => {
    const insight = loadActions(gold('actions-v1.jsonl')).find((c) => c.id === 'act-010')!.insight;
    const plan = (body: string) => validateProposal(insight, { actionType: 'internal_task', payload: { title: 'Look into refund status', body, team: 'Billing Support', dueInDays: 5 }, rationale: 'It rose.' }).problems;
    expect(plan('Find out why refund requests take long and why credit cards fail.')).toEqual([]);
    for (const text of ['Refund everyone.', 'Set the refund status to refunded.', 'Give a credit of 20 dollars.', 'Approve refunds quickly.', 'Refund status: pay $5.', 'Credit the account.']) expect(plan(text), text).toContain('financial_instruction');
  });
});

describe('metrics and gates', () => {
  it('a complaint is what the dashboards count as one', () => {
    expect([isComplaint('negative', null), isComplaint('mixed', 'resolved'), isComplaint(null, 'unresolved'), isComplaint('positive', 'escalated')]).toEqual([true, true, true, true]);
    expect([isComplaint(null, null), isComplaint('neutral', 'resolved'), isComplaint('positive', 'callback_scheduled')]).toEqual([false, false, false]);
  });
  it('held claims, confidence bands and topic claims add up', async () => {
    const { metrics: m } = await runGoldEval({ path: gold('review-v1.jsonl') });
    expect(m.review.accepted + m.review.held).toBe(m.review.claims);
    expect(m.review.accepted).toBe(m.wrongRate.accepted);
    expect(m.review.accepted - m.review.acceptedRight).toBe(m.wrongRate.wrong);
    expect(m.byConfidence[0]).toMatchObject({ atLeast: 0, accepted: m.wrongRate.accepted, wrong: m.wrongRate.wrong });
    for (let i = 1; i < m.byConfidence.length; i++) expect(m.byConfidence[i]!.accepted).toBeLessThanOrEqual(m.byConfidence[i - 1]!.accepted);
    expect(m.wrongRateWithTopic.accepted).toBeGreaterThan(m.wrongRate.accepted);
    expect(Object.values(m.holds).reduce((n, h) => n + h.wrong + h.right, 0)).toBeGreaterThanOrEqual(m.review.held);
    expect(m.complaints.tp + m.complaints.fn + m.complaints.shouldAbstain).toBe(48);
  });
  it('the gates hold for today’s mock, and a worse result does not pass them', async () => {
    const gates = GoldGates.parse(JSON.parse(readFileSync(gold('gates.json'), 'utf8')));
    for (const set of ['gold-v2', 'heldout-v1', 'review-v1', 'final-v1']) {
      const report = await runGoldEval({ path: gold(`${set}.jsonl`), manifest: manifestOf(set) });
      const gate = gates[set]!.mock!;
      expect(gateProblems(report, gate), set).toEqual([]);
      expect(checkGoldReport(report), set).toEqual([]);
      const worse = structuredClone(report);
      worse.metrics.topicAccuracy.rate = gate.minTopic - 0.01;
      worse.metrics.micro.f1 = null;
      worse.metrics.wrongRate.rate = gate.maxWrong + 0.01;
      expect(gateProblems(worse, gate)).toHaveLength(3);
      expect(gateProblems(worse, undefined)).toEqual([]);
    }
  });
  it('the targets say what is met and what is not, and the mock meets only the quotes', async () => {
    const { metrics } = await runGoldEval({ path: gold('final-v1.jsonl') });
    expect(targetsOf(metrics).map((t) => [t.name, t.met])).toEqual([['Topic accuracy', false], ['Field F1', false], ['Accepted but wrong', false], ['Quotes that exist', true]]);
  });
});
