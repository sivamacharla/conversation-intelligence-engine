import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mockHandlers } from '@cie/agents';
import { MockProvider, type GenerateRequest, type LlmProvider } from '@cie/providers';
import { describe, expect, it } from 'vitest';
import { runClaimsEval } from '../src/eval/claims';
import { compareModels, estimateCost } from '../src/eval/compare';
import { GoldManifest } from '../src/eval/gold';

const file = (name: string) => fileURLToPath(new URL(`../../../fixtures/gold/${name}`, import.meta.url));
const path = file('gold-v1.jsonl');
const manifest = GoldManifest.parse(JSON.parse(readFileSync(file('gold-v1.manifest.json'), 'utf8')));
const prices = { priced: { inputPerMTok: 1_000, outputPerMTok: 1_000 } };

/** Answers like the mock but calls itself a paid provider and reports usage. */
function paid(model = 'priced') {
  const inner = new MockProvider({ handlers: mockHandlers });
  let calls = 0;
  const provider: LlmProvider = {
    name: 'openai',
    model,
    generate: async <T>(r: GenerateRequest<T>) => {
      calls++;
      return { ...(await inner.generate(r)), provider: 'openai' as const, model, usage: { inputTokens: 100, outputTokens: 100, estimated: false } };
    },
  };
  return { provider, calls: () => calls };
}

describe('comparing real models', () => {
  it('runs no paid call without an approved limit, or without a price', async () => {
    const p = paid();
    for (const approval of [null, { maxCostUsd: 0 }, { maxCostUsd: Number.NaN }, { maxCostUsd: Number.POSITIVE_INFINITY }]) await expect(compareModels({ path, manifest, providers: [p.provider], prices, approval })).rejects.toThrow(/approved spending limit/);
    await expect(compareModels({ path, manifest, providers: [paid('unpriced').provider], prices, approval: { maxCostUsd: 5 } })).rejects.toThrow(/No price/);
    expect(p.calls()).toBe(0);
    expect(estimateCost(path, [p.provider], prices)).toBeGreaterThan(0);
  });
  it('stops at the approved limit, says so, and reports no made-up result for that model', async () => {
    const p = paid();
    const c = await compareModels({ path, manifest, providers: [new MockProvider({ handlers: mockHandlers }), p.provider], prices, approval: { maxCostUsd: 3 } });
    expect(c.results[0]).toMatchObject({ provider: 'mock', stopped: null, costUsd: 0 });
    expect(c.results[1]).toMatchObject({ provider: 'openai', report: null, stopped: 'budget_exceeded' });
    expect(c.spentUsd).toBeLessThanOrEqual(3);
  });
  it('two paid models share one limit, and each result carries its own cost', async () => {
    const [a, b] = [paid(), paid()];
    const c = await compareModels({ path, manifest, providers: [a.provider, b.provider], prices: { priced: { inputPerMTok: 1, outputPerMTok: 1 } }, approval: { maxCostUsd: 1 } });
    expect(c.results.every((r) => r.report?.provider.kind === 'model')).toBe(true);
    expect(c.results[0]!.report!.usage.costUsd).toBeCloseTo(a.calls() * 0.0002, 6);
    expect(c.spentUsd).toBeCloseTo((a.calls() + b.calls()) * 0.0002, 6);
  });
});

describe('claims set', () => {
  it('accepts no unsupported statement and every sentence written from the facts', () => {
    const r = runClaimsEval(file('claims-v1.jsonl'));
    expect(r.falseAccepts).toEqual([]);
    expect(r.unsupported).toBeGreaterThanOrEqual(45);
    expect(r.written).toMatchObject({ rejected: 0 });
    expect(r.written.total).toBeGreaterThanOrEqual(8);
  });
});

describe('evaluation sets', () => {
  it.each(['gold-v2', 'heldout-v1', 'claims-v1'])('%s matches its manifest and is not presented as human-reviewed', async (name) => {
    const { createHash } = await import('node:crypto');
    const m = GoldManifest.parse(JSON.parse(readFileSync(file(`${name}.manifest.json`), 'utf8')));
    expect(createHash('sha256').update(readFileSync(file(`${name}.jsonl`))).digest('hex')).toBe(m.sha256);
    expect(m.review).toMatchObject({ status: 'unreviewed', reviewers: [], reviewedAt: null });
  });
  it('the held-out set shares no transcript with the development sets', () => {
    const transcripts = (n: string) => readFileSync(file(`${n}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { transcript: string }).transcript.toLowerCase());
    const held = transcripts('heldout-v1');
    const dev = new Set([...transcripts('gold-v1'), ...transcripts('gold-v2')]);
    expect(held.filter((t) => dev.has(t))).toEqual([]);
    expect(new Set(held).size).toBe(held.length);
  });
});
