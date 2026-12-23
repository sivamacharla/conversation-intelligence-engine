import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { goldView, loadGold } from '../src/eval/gold';
import { agreement, applyLabels, blindSheet, disagreements, draftLabels, fromCsv, readSheet, REVIEW_FIELDS, toCsv, type Labels } from '../src/eval/review';

const file = (name: string) => fileURLToPath(new URL(`../../../fixtures/gold/${name}`, import.meta.url));
const cases = loadGold(file('review-v1.jsonl'));
/** A sheet as a reviewer would send it back. */
const filled = (labels: ReadonlyMap<string, Labels>) => toCsv([['id', 'conversation', ...REVIEW_FIELDS, 'comment'], ...[...labels].map(([id, l]) => [id, 'text', ...REVIEW_FIELDS.map((f) => l[f] ?? 'none'), ''])]);
const changed = (id: string, over: Partial<Labels>) => new Map([...draftLabels(cases)].map(([k, l]) => [k, k === id ? { ...l, ...over } : l]));

describe('review-v1', () => {
  it('is new text, covers every topic, and marks turns that exist for exactly the labels that have a value', () => {
    const others = new Set(['gold-v1', 'gold-v2', 'heldout-v1'].flatMap((n) => loadGold(file(`${n}.jsonl`)).map((c) => c.transcript.toLowerCase())));
    expect(cases.length).toBeGreaterThanOrEqual(45);
    expect(new Set(cases.map((c) => c.gold.topic)).size).toBe(14);
    for (const c of cases) {
      expect(others.has(c.transcript.toLowerCase()), c.id).toBe(false);
      const view = goldView(c);
      expect(view.segments.map((s) => s.index), c.id).toEqual(c.transcript.split('\n').map((_, i) => i));
      for (const f of REVIEW_FIELDS) {
        expect(c.support?.[f] !== undefined, `${c.id} ${f}`).toBe(c.gold[f] !== null);
        for (const turn of c.support?.[f] ?? []) expect(view.segments[turn], `${c.id} ${f}`).toBeDefined();
      }
    }
  });
  it('does not claim a human review', () => {
    const m = JSON.parse(readFileSync(file('review-v1.manifest.json'), 'utf8')) as { purpose: string; review: object };
    // Written for review, then used to study errors, so it can no longer show how well a change generalises.
    expect(m).toMatchObject({ purpose: 'development', review: { status: 'unreviewed', reviewers: [], reviewedAt: null } });
  });
});

describe('blind sheets', () => {
  it('hold every conversation and none of the drafted labels, categories or reasons', () => {
    const csv = blindSheet(cases, (n) => n - 1);
    const rows = fromCsv(csv);
    expect(rows).toHaveLength(cases.length + 1);
    expect(rows.slice(1).map((r) => r[1])).toEqual(cases.map((c) => c.transcript));
    expect(rows.slice(1).every((r) => r.slice(2).every((x) => x === ''))).toBe(true);
    for (const c of cases) expect(csv).not.toContain(c.rationale);
  });
  it('are read back from what a spreadsheet saves: semicolons, line breaks, other cases', () => {
    const one = [cases[0]!];
    const sheet = `id;conversation;topic;sentiment;resolution;urgency;product;comment\r\n${cases[0]!.id};"a ""quote""\nnext line; more";Billing_Dispute; Positive ;resolved;NONE;home internet;ok\r\n`;
    expect(readSheet(sheet, one).get(cases[0]!.id)).toEqual({ topic: 'billing_dispute', sentiment: 'positive', resolution: 'resolved', urgency: null, product: 'Home Internet' });
  });
  it('an empty cell, an unknown value, a missing or a repeated case is refused by name', () => {
    const l = draftLabels(cases);
    const broken = filled(l).replace('"billing_dispute"', '""').replace('"late_fee"', '"fees"');
    expect(() => readSheet(broken, cases)).toThrow(/rev-001: topic is empty[\s\S]*topic "fees" is not allowed/);
    const [first, ...rest] = l;
    expect(() => readSheet(filled(new Map(rest)), cases)).toThrow(`${first![0]}: missing`);
    const rows = fromCsv(filled(l));
    expect(() => readSheet(toCsv([...rows, rows[1]!]), cases)).toThrow(/appears twice/);
  });
});

describe('agreement', () => {
  const labels = (values: Array<string | null>) => new Map(values.map((v, i) => [`c${i}`, { topic: v } as Labels]));
  it('corrects for chance', () => {
    const a = labels(['x', 'x', 'x', 'x', 'x', 'y', 'y', 'y', 'y', 'y']);
    expect(agreement(a, a, 'topic')).toEqual({ same: 10, total: 10, kappa: 1 });
    // Half of them the same, but chance alone gives 0.5 * 0.5 + 0.5 * 0.4 = 45%.
    const b = agreement(a, labels(['x', 'y', 'x', 'y', 'x', 'y', 'x', 'y', 'x', null]), 'topic');
    expect(b).toMatchObject({ same: 5, total: 10 });
    expect(b.kappa).toBeCloseTo(0.05 / 0.55, 9);
    expect(agreement(labels(['x', 'x']), labels(['x', 'x']), 'topic').kappa).toBeNull();
  });
  it('lists what has to be settled, and changes only what was decided', () => {
    const a = changed('rev-001', { topic: 'late_fee' });
    const b = draftLabels(cases);
    expect(disagreements(cases, a, b)).toEqual([{ id: 'rev-001', field: 'topic', a: 'late_fee', b: 'billing_dispute', draft: 'billing_dispute' }]);
    const after = applyLabels(cases, a);
    expect(after[0]!.gold.topic).toBe('late_fee');
    // The marked turns were for the old label.
    expect(after[0]!.support).not.toHaveProperty('topic');
    expect(after.slice(1)).toEqual(cases.slice(1));
  });
});
