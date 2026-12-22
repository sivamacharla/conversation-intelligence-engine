/**
 * Compares providers on an evaluation set. Dry run by default: prints what it could cost and stops.
 *   pnpm eval:models --providers mock,openai --set heldout-v1                          (estimate only)
 *   pnpm eval:models --providers mock,openai --set heldout-v1 --approve-spend-usd 5    (runs, at most $5)
 * Uses OPENAI_*, BEDROCK_* and LLM_PRICES from the environment.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { mockHandlers } from '@cie/agents';
import { createProvider, pricesFromEnv, providerConfigFromEnv } from '@cie/providers';
import { compareModels, estimateCost } from './compare';
import { GoldManifest } from './gold';

const { values } = parseArgs({ options: { providers: { type: 'string', default: 'mock' }, set: { type: 'string', default: 'gold-v2' }, out: { type: 'string', default: '../../eval-results' }, 'approve-spend-usd': { type: 'string' } } });
const print = (l: string) => process.stdout.write(`${l}\n`);
if (!/^[a-z0-9-]+$/.test(values.set)) throw new Error('--set names a file in fixtures/gold');
const path = `../../fixtures/gold/${values.set}.jsonl`;
const manifest = GoldManifest.parse(JSON.parse(readFileSync(`../../fixtures/gold/${values.set}.manifest.json`, 'utf8')));
const prices = pricesFromEnv();
const providers = values.providers.split(',').map((name) => createProvider(providerConfigFromEnv({ ...process.env, LLM_PROVIDER: name.trim() }), { handlers: mockHandlers }));
const worst = estimateCost(path, providers, prices);
print(`${manifest.version} (${manifest.purpose}, labels ${manifest.review.status}): ${manifest.cases} cases. Worst-case cost $${worst.toFixed(2)}.`);
const limit = values['approve-spend-usd'] === undefined ? null : Number(values['approve-spend-usd']);
if (providers.some((p) => p.name !== 'mock') && limit === null) {
  print('Nothing was run. To run the paid providers, add --approve-spend-usd with the most this comparison may cost.');
  process.exit(3);
}
const c = await compareModels({ path, manifest, providers, prices, approval: limit === null ? null : { maxCostUsd: limit } });
mkdirSync(values.out, { recursive: true });
writeFileSync(`${values.out}/compare-${manifest.version}.json`, `${JSON.stringify(c, null, 2)}\n`);
const pct = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`);
for (const r of c.results) {
  const m = r.report?.metrics;
  print(`${r.provider}/${r.model}: ${m ? `semantic ${pct(m.semanticCorrectness.rate)} · topic ${pct(m.topicAccuracy.rate)} · F1 ${pct(m.micro.f1)} · hallucination ${pct(m.hallucinationRate.rate)} · abstention ${pct(m.micro.abstentionAccuracy)} · grounding ${pct(m.grounding.rate)} · p95 ${r.report!.usage.latencyMs.p95} ms` : `stopped: ${r.stopped}`} · cost $${r.costUsd.toFixed(4)}`);
}
print(`spent $${c.spentUsd.toFixed(4)}${c.approvedUsd === null ? '' : ` of $${c.approvedUsd} approved`}`);
