/**
 * Compares providers on an evaluation set. Dry run by default: prints what it could cost and stops.
 *   pnpm eval:models --providers mock,openai --set review-v1                          (estimate only)
 *   pnpm eval:models --providers openai --set review-v1 --limit 8 --approve-spend-usd 1    (a first look)
 *   pnpm eval:models --providers mock,openai --set review-v1 --approve-spend-usd 5    (runs, at most $5)
 * Answers are kept in eval-results/model-runs, so the same command continues a run that stopped and
 * pays only for what is missing; --fresh ignores them. Uses OPENAI_*, BEDROCK_* and LLM_PRICES.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { mockHandlers } from '@cie/agents';
import { createProvider, pricesFromEnv, providerConfigFromEnv } from '@cie/providers';
import { compareModels, estimateCost, type RunStore } from './compare';
import { GoldManifest, type CaseRun } from './gold';

const { values } = parseArgs({ options: { providers: { type: 'string', default: 'mock' }, set: { type: 'string', default: 'review-v1' }, out: { type: 'string', default: '../../eval-results' }, limit: { type: 'string' }, fresh: { type: 'boolean', default: false }, 'approve-spend-usd': { type: 'string' } } });
const print = (l: string) => process.stdout.write(`${l}\n`);
if (!/^[a-z0-9-]+$/.test(values.set)) throw new Error('--set names a file in fixtures/gold');
const limit = values.limit === undefined ? undefined : Number(values.limit);
if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('--limit must be a whole number of cases');
const path = `../../fixtures/gold/${values.set}.jsonl`;
const manifest = GoldManifest.parse(JSON.parse(readFileSync(`../../fixtures/gold/${values.set}.manifest.json`, 'utf8')));
if (createHash('sha256').update(readFileSync(path)).digest('hex') !== manifest.sha256) throw new Error('The set does not match its manifest.');
const prices = pricesFromEnv();
const providers = values.providers.split(',').map((name) => createProvider(providerConfigFromEnv({ ...process.env, LLM_PROVIDER: name.trim() }), { handlers: mockHandlers }));
const cost = await estimateCost(path, providers, prices, limit);
print(`${manifest.version} (${manifest.purpose}, labels ${manifest.review.status}): ${Math.min(limit ?? manifest.cases, manifest.cases)} of ${manifest.cases} cases. About $${cost.typicalUsd.toFixed(2)}, and never more than $${cost.worstUsd.toFixed(2)}.`);
const approved = values['approve-spend-usd'] === undefined ? null : Number(values['approve-spend-usd']);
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
  print(`\n${r.provider}/${r.model}: ${r.ran} cases run, ${r.reused} reused, $${r.costUsd.toFixed(4)}`);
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
print(`\nspent $${c.spentUsd.toFixed(4)}${c.approvedUsd === null ? '' : ` of $${c.approvedUsd} approved`}`);
