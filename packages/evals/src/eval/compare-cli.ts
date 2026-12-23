/**
 * Compares providers on an evaluation set. Dry run by default: prints what it could cost and stops.
 *   pnpm eval:models --providers mock,openai --set review-v1                          (estimate only)
 *   pnpm eval:models --providers openai --set review-v1 --limit 8 --approve-spend-usd 1    (a first look)
 *   pnpm eval:models --providers mock,openai --set review-v1 --approve-spend-usd 5    (runs, at most $5)
 * A provider may name its model, and after "~" another model for the critic:
 *   --providers openai:model-a,openai:model-a~model-b,bedrock:model-c
 * Answers are kept in eval-results/model-runs, so the same command continues a run that stopped and
 * pays only for what is missing; --fresh ignores them. Uses OPENAI_*, BEDROCK_* and LLM_PRICES.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { mockHandlers } from '@cie/agents';
import { createProvider, pricesFromEnv, providerConfigFromEnv } from '@cie/providers';
import { barChart } from './charts';
import { compareModels, estimateCost, type RunStore } from './compare';
import { GoldManifest, targetsOf, type CaseRun } from './gold';

const { values } = parseArgs({ options: { providers: { type: 'string', default: 'mock' }, set: { type: 'string', default: 'review-v1' }, out: { type: 'string', default: '../../eval-results' }, limit: { type: 'string' }, fresh: { type: 'boolean', default: false }, 'approve-spend-usd': { type: 'string' } } });
const print = (l: string) => process.stdout.write(`${l}\n`);
if (!/^[a-z0-9-]+$/.test(values.set)) throw new Error('--set names a file in fixtures/gold');
const limit = values.limit === undefined ? undefined : Number(values.limit);
if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('--limit must be a whole number of cases');
const path = `../../fixtures/gold/${values.set}.jsonl`;
const manifest = GoldManifest.parse(JSON.parse(readFileSync(`../../fixtures/gold/${values.set}.manifest.json`, 'utf8')));
if (createHash('sha256').update(readFileSync(path)).digest('hex') !== manifest.sha256) throw new Error('The set does not match its manifest.');
const prices = pricesFromEnv();
const approved = values['approve-spend-usd'] === undefined ? null : Number(values['approve-spend-usd']);
/** One entry of --providers. Fallbacks are left out: an answer from another model is not this model's. */
function providerFor(spec: string) {
  const [, name, model, critic] = /^([a-z]+)(?::([^~]+))?(?:~(.+))?$/.exec(spec.trim()) ?? [];
  if (!name) throw new Error(`--providers: ${JSON.stringify(spec)} is not provider, provider:model or provider:model~critic-model`);
  const env: NodeJS.ProcessEnv = { ...process.env, LLM_PROVIDER: name, LLM_FALLBACKS: undefined };
  // Without approval this only counts and stops below, before any call: an estimate needs no account.
  if (approved === null) Object.assign(env, { OPENAI_API_KEY: 'none', BEDROCK_REGION: env.BEDROCK_REGION || 'us-east-1' });
  if (model) Object.assign(env, name === 'bedrock' ? { BEDROCK_MODEL_ID: model } : { OPENAI_MODEL: model });
  // Named models are compared as named, whatever routes the deployment uses.
  if (model || critic) env.LLM_ROUTES = critic ? JSON.stringify({ 'critic.review': critic }) : undefined;
  const settings = JSON.parse(process.env.LLM_MODEL_SETTINGS || '{}') as Record<string, unknown>;
  const routes = JSON.parse(env.LLM_ROUTES || '{}') as Record<string, string>;
  const used = new Set([name === 'bedrock' ? env.BEDROCK_MODEL_ID : env.OPENAI_MODEL, ...Object.values(routes)]);
  env.LLM_MODEL_SETTINGS = JSON.stringify(Object.fromEntries(Object.entries(settings).filter(([m]) => used.has(m))));
  return createProvider(providerConfigFromEnv(env), { handlers: mockHandlers });
}
const providers = values.providers.split(',').map(providerFor);
const cost = await estimateCost(path, providers, prices, limit);
print(`${manifest.version} (${manifest.purpose}, labels ${manifest.review.status}): ${Math.min(limit ?? manifest.cases, manifest.cases)} of ${manifest.cases} cases. At most $${cost.typicalUsd.toFixed(2)} when every call works the first time, and never more than $${cost.worstUsd.toFixed(2)}.`);
if (providers.some((p) => p.name !== 'mock') && approved === null) {
  print('Nothing was run. To run the paid providers, add --approve-spend-usd with the most this comparison may cost.');
  process.exit(3);
}
const dir = `${values.out}/model-runs`;
mkdirSync(dir, { recursive: true });
const store: RunStore = {
  load: (key) => (values.fresh || !existsSync(`${dir}/${key}.jsonl`) ? new Map() : new Map(readFileSync(`${dir}/${key}.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as CaseRun).map((r) => [r.id, r]))),
  append: (key, run) => appendFileSync(`${dir}/${key}.jsonl`, `${JSON.stringify(run)}\n`),
};
const c = await compareModels({ path, manifest, providers, prices, limit, store, approval: approved === null ? null : { maxCostUsd: approved } });
writeFileSync(`${values.out}/compare-${manifest.version}.json`, `${JSON.stringify(c, null, 2)}\n`);
const pct = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`);
for (const r of c.results) {
  print(`\n${r.provider}/${r.model}${r.critic ? ` with critic ${r.critic}` : ''}: ${r.ran} cases run, ${r.reused} reused, $${r.costUsd.toFixed(4)}`);
  if (!r.report) {
    print(`  stopped: ${r.stopped}. No result is reported for it. Run the same command again to continue.`);
    continue;
  }
  const { metrics: m, usage: u } = r.report;
  print(`  all labels right ${pct(m.semanticCorrectness.rate)} (${pct(m.semanticCorrectness.low)}-${pct(m.semanticCorrectness.high)}) · topic right ${pct(m.topicAccuracy.rate)} · topic P/R/F1 ${pct(m.topics.precision)}/${pct(m.topics.recall)}/${pct(m.topics.f1)}`);
  print(`  fields P/R/F1 ${pct(m.micro.precision)}/${pct(m.micro.recall)}/${pct(m.micro.f1)} · abstains when it should ${pct(m.micro.abstentionAccuracy)} · withheld ${m.micro.withheld}`);
  print(`  accepted but wrong ${pct(m.wrongRate.rate)} (${m.wrongRate.wrong}/${m.wrongRate.accepted}), of which not in the call at all ${m.hallucinationRate.hallucinated}`);
  print(`  quotes that exist ${pct(m.grounding.rate)} (${m.grounding.grounded}/${m.grounding.spans})${m.evidenceRelevance ? ` · right claims quoting a supporting turn ${pct(m.evidenceRelevance.rate)} (${m.evidenceRelevance.relevant}/${m.evidenceRelevance.checkable})` : ''}`);
  print(`  tokens ${u.inputTokens} in / ${u.outputTokens} out, reported by the provider for ${u.reported.calls} of ${u.calls} calls · failed calls ${u.failed}, cases without an answer ${u.failedCases}`);
  print(`  latency per call p50 ${u.callLatencyMs.p50} ms, p95 ${u.callLatencyMs.p95} ms; per case p50 ${u.latencyMs.p50} ms, p95 ${u.latencyMs.p95} ms`);
  if (u.reservation.calls) print(`  reservations exceeded by ${u.reservation.exceeded} of ${u.reservation.calls} calls (highest use ${pct(u.reservation.highestRatio)} of the reservation)`);
}
const answered = c.results.filter((r) => r.report).slice(0, 4);
for (const r of answered) {
  const { metrics: m, usage: u } = r.report!;
  print(`\n${r.model}${r.critic ? ` with critic ${r.critic}` : ''}: ${targetsOf(m).map((t) => `${t.name} ${pct(t.actual)} (${t.target}: ${t.met ? 'met' : 'not met'})`).join(' · ')}`);
  print(`  held for a person ${m.review.held} of ${m.review.claims}, ${m.review.heldRight} of them right · held by reason ${Object.entries(m.holds).map(([k, h]) => `${k} ${h.wrong} wrong/${h.right} right`).join(', ') || 'none'}`);
  print(`  error by confidence ${m.byConfidence.map((b) => `>=${b.atLeast}: ${pct(b.rate)} of ${b.accepted}`).join(' · ')} · per conversation ${u.tokensPerConversation} tokens, $${(r.costUsd / Math.max(1, r.ran)).toFixed(5)}`);
}
if (answered.some((r) => r.provider !== 'mock')) {
  const file = `${values.out}/compare-${manifest.version}.svg`;
  const rows = [
    { name: 'Topic right', target: 0.9, of: (m: (typeof answered)[number]['report']) => m!.metrics.topicAccuracy.rate },
    { name: 'Field F1', target: 0.85, of: (m: (typeof answered)[number]['report']) => m!.metrics.micro.f1 },
    { name: 'Accepted but wrong', target: 0.05, of: (m: (typeof answered)[number]['report']) => m!.metrics.wrongRate.rate },
    { name: 'Abstains when it should', target: null, of: (m: (typeof answered)[number]['report']) => m!.metrics.micro.abstentionAccuracy },
    { name: 'Quotes that exist', target: 1, of: (m: (typeof answered)[number]['report']) => m!.metrics.grounding.rate },
  ];
  const labels = manifest.review.status === 'reviewed' ? 'Labels reviewed by people.' : 'Labels drafted by an AI assistant, not reviewed by people.';
  writeFileSync(file, barChart({ title: `Models on ${manifest.version}`, subtitle: `${answered[0]!.report!.dataset.cases} synthetic conversations. ${labels}`, series: answered.map((r) => `${r.model}${r.critic ? ` + ${r.critic}` : ''}`), panels: [{ title: manifest.version, note: `${manifest.purpose} set`, rows: rows.map((x) => ({ name: x.name, target: x.target, values: answered.map((r) => x.of(r.report)) })) }] }));
  print(`\nchart: ${file}`);
}
print(`\nspent $${c.spentUsd.toFixed(4)}${c.approvedUsd === null ? '' : ` of $${c.approvedUsd} approved`}`);
