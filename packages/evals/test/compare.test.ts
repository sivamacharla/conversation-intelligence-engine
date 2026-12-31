import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { mockHandlers } from '@cie/agents';
import { extractData, MockProvider, OpenAIProvider, ProviderError, type GenerateRequest, type LlmProvider, type ProviderErrorKind } from '@cie/providers';
import { describe, expect, it } from 'vitest';
import { runClaimsEval } from '../src/eval/claims';
import { compareModels, estimateCost, runKey, type RunStore } from '../src/eval/compare';
import { GoldManifest, loadGold, pickCases, runGoldEval, type CaseRun } from '../src/eval/gold';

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
    const cost = await estimateCost(path, [p.provider], prices);
    expect(cost.typicalUsd).toBeGreaterThan(0);
    expect(cost.worstUsd).toBeGreaterThan(cost.typicalUsd);
    // A first look at a few cases is announced at the price of a few cases.
    expect((await estimateCost(path, [p.provider], prices, 5)).worstUsd).toBeLessThan(cost.worstUsd / 4);
  });
  it('the command says what it would cost without a key or an account, calls nobody, and stops', async () => {
    let requests = 0;
    const server = createServer((_, res) => (requests++, res.writeHead(500).end()));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, LLM_PRICES: '{"small":{"inputPerMTok":0.1,"outputPerMTok":0.5}}', OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
    const run = (...providers: string[]) =>
      new Promise<{ code: number | null; out: string }>((done) => {
        const c = spawn(process.execPath, ['--import', 'tsx', 'src/eval/compare-cli.ts', '--set', 'review-v1', '--limit', '2', '--providers', providers.join()], { cwd: fileURLToPath(new URL('..', import.meta.url)), env });
        let out = '';
        for (const s of [c.stdout, c.stderr]) s.on('data', (d: Buffer) => (out += d.toString()));
        c.on('close', (code) => done({ code, out }));
      });
    try {
      const [known, unknown] = await Promise.all([run('openai:small', 'bedrock:small'), run('openai:no-price')]);
      expect(known.out).toMatch(/2 of 48 cases\. At most \$\d+\.\d\d/);
      expect(known.out).toContain('Nothing was run.');
      expect(known.code).toBe(3);
      expect(unknown.out).toContain('No price is configured for no-price');
      expect(unknown.code).toBe(1);
      expect(requests).toBe(0);
    } finally {
      server.close();
    }
  }, 60_000);
  it('stops at the approved limit, says so, and reports no made-up result for that model', async () => {
    const p = paid();
    const c = await compareModels({ path, manifest, providers: [new MockProvider({ handlers: mockHandlers }), p.provider], prices, approval: { maxCostUsd: 12 } });
    expect(c.results[0]).toMatchObject({ provider: 'mock', stopped: null, costUsd: 0 });
    expect(c.results[1]).toMatchObject({ provider: 'openai', report: null, stopped: 'budget_exceeded' });
    expect(c.spentUsd).toBeLessThanOrEqual(12);
    expect(p.calls()).toBeGreaterThan(0);
  });
  it('two paid models share one limit, and each result carries its own cost', async () => {
    const [a, b] = [paid(), paid()];
    const c = await compareModels({ path, manifest, providers: [a.provider, b.provider], prices: { priced: { inputPerMTok: 1, outputPerMTok: 1 } }, approval: { maxCostUsd: 1 } });
    expect(c.results.every((r) => r.report?.provider.kind === 'model')).toBe(true);
    expect(c.results[0]!.report!.usage.costUsd).toBeCloseTo(a.calls() * 0.0002, 6);
    expect(c.spentUsd).toBeCloseTo((a.calls() + b.calls()) * 0.0002, 6);
  });
});

describe('runs that do not go smoothly', () => {
  /** In-memory stand-in for the files the command keeps. */
  const memory = () => {
    const data = new Map<string, CaseRun[]>();
    const store: RunStore = { load: (k) => new Map((data.get(k) ?? []).map((r) => [r.id, r])), append: (k, r) => void data.set(k, [...(data.get(k) ?? []), JSON.parse(JSON.stringify(r)) as CaseRun]) };
    return { store, data };
  };
  /** Fails from the n-th call on, or only for some calls. */
  const failing = (kind: ProviderErrorKind, when: (call: number) => boolean) => {
    const p = paid();
    let n = 0;
    return { ...p, provider: { ...p.provider, generate: <T>(r: GenerateRequest<T>) => (when(++n) ? Promise.reject(new ProviderError(kind)) : p.provider.generate(r)) } };
  };
  const cheap = { priced: { inputPerMTok: 1, outputPerMTok: 1 } };
  it('a case the model cannot answer counts as wrong in every label, and the other cases still run', async () => {
    const p = failing('invalid_output', (n) => n <= 3); // all three tries of the first case
    const report = (await compareModels({ path, manifest, providers: [p.provider], prices: cheap, approval: { maxCostUsd: 1 } })).results[0]!.report!;
    expect(report.usage).toMatchObject({ failedCases: 1, failed: 3 });
    expect(report.cases[0]).toMatchObject({ failure: 'invalid_output', topicOk: false });
    expect(report.cases[0]!.misses).toEqual(['topic', 'sentiment', 'resolution', 'urgency', 'product']);
    expect(report.cases.slice(1).every((c) => c.failure === null)).toBe(true);
    expect(report.metrics.semanticCorrectness.total).toBe(33);
  });
  it('wrong credentials or an unknown model stop the run after one call', async () => {
    for (const kind of ['auth', 'model_unavailable', 'invalid_request'] as const) {
      const p = failing(kind, () => true);
      const c = await compareModels({ path, manifest, providers: [p.provider], prices: cheap, approval: { maxCostUsd: 1 } });
      expect(c.results[0]).toMatchObject({ report: null, stopped: kind, ran: 0 });
    }
  });
  it('a run that stopped is continued: what was answered is not paid for again, and the result is the same', async () => {
    const { store, data } = memory();
    const first = failing('auth', (n) => n > 20);
    const a = await compareModels({ path, manifest, providers: [first.provider], prices: cheap, approval: { maxCostUsd: 1 }, store });
    expect(a.results[0]).toMatchObject({ report: null, stopped: 'auth' });
    const kept = [...data.values()][0]!.length;
    expect(kept).toBeGreaterThan(5);
    const second = paid();
    const b = await compareModels({ path, manifest, providers: [second.provider], prices: cheap, approval: { maxCostUsd: 1 }, store });
    expect(b.results[0]).toMatchObject({ reused: kept, ran: 33 - kept });
    const whole = paid();
    const c = await compareModels({ path, manifest, providers: [whole.provider], prices: cheap, approval: { maxCostUsd: 1 } });
    expect(b.results[0]!.report!.metrics).toEqual(c.results[0]!.report!.metrics);
    expect(second.calls()).toBeLessThan(whole.calls());
    expect(b.spentUsd).toBeCloseTo(second.calls() * 0.0002, 6);
  });
  it('answers are reused only for the same model and the same cases', () => {
    expect(runKey(paid('a').provider, manifest)).not.toBe(runKey(paid('b').provider, manifest));
    expect(runKey(paid('a').provider, manifest)).not.toBe(runKey(paid('a').provider, { ...manifest, sha256: 'f'.repeat(64) }));
    expect(runKey(paid('../../x y').provider, manifest)).toMatch(/^[A-Za-z0-9._-]+$/);
  });
  it('a first look takes cases from as many categories as it can', () => {
    const all = loadGold(path);
    const few = pickCases(all, 11);
    expect(few).toHaveLength(11);
    expect(new Set(few.map((c) => c.category)).size).toBe(11);
    expect(pickCases(all, 1_000)).toHaveLength(all.length);
  });
});

describe('measurements, through the real adapter against a local server', () => {
  it('counts the tokens the provider reports, per step, and the latency of each call', async () => {
    const mock = new MockProvider({ handlers: mockHandlers });
    let served = 0;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages: Array<{ role: 'system' | 'user'; content: string }>; response_format: { json_schema: { name: string } } };
        const purpose = body.response_format.json_schema.name === 'conversation_extraction' ? 'extraction.extract' : 'critic.review';
        const output = mockHandlers[purpose]!(extractData(body.messages.map((m) => m.content).join('\n')), {} as never);
        served++;
        // Every third answer comes without usage, as some compatible servers send it.
        const usage = served % 3 ? { usage: { prompt_tokens: 1_000, completion_tokens: 50 } } : {};
        setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }], ...usage })), 15);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const provider = new OpenAIProvider({ apiKey: 'test', model: 'fake', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      const review = file('review-v1.jsonl');
      const report = await runGoldEval({ path: review, provider, limit: 9 });
      const { usage } = report;
      const reported = served - Math.floor(served / 3);
      expect(usage.calls).toBe(served);
      expect(usage.reported).toEqual({ calls: reported, inputTokens: reported * 1_000, outputTokens: reported * 50 });
      expect(usage.estimated).toBe(true);
      expect(usage.inputTokens).toBeGreaterThan(usage.reported.inputTokens);
      expect(Object.keys(usage.byPurpose)).toEqual(['critic.review', 'extraction.extract']);
      expect(usage.reservation).toMatchObject({ calls: reported });
      expect(usage.callLatencyMs.p50).toBeGreaterThanOrEqual(10);
      expect(usage.latencyMs.p50).toBeGreaterThanOrEqual(usage.callLatencyMs.p50);
      // The same answers through the wire score the same as without it.
      const direct = await runGoldEval({ path: review, provider: mock, limit: 9 });
      expect(report.metrics).toEqual(direct.metrics);
      expect(report.metrics.evidenceRelevance!.checkable).toBeGreaterThan(0);
    } finally {
      await new Promise((r) => server.close(r));
    }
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
  it.each(['gold-v2', 'heldout-v1', 'review-v1', 'claims-v1'])('%s matches its manifest and is not presented as human-reviewed', async (name) => {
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
