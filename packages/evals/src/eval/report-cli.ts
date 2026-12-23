/**
 * Runs the mock provider over the evaluation sets and writes the published report:
 *   docs/evaluation/results.json (shown in the app) and docs/evaluation/RESULTS.md.
 * Run it with the held-out set only to report a finished change, never while working on rules or prompts.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runClaimsEval } from './claims';
import { GoldManifest, runGoldEval, type GoldReport } from './gold';

const { values } = parseArgs({ options: { sets: { type: 'string', default: 'gold-v1,gold-v2,heldout-v1,review-v1' }, out: { type: 'string', default: '../../docs/evaluation' } } });
const sets: Array<Omit<GoldReport, 'cases' | 'usage'> & { usage: Pick<GoldReport['usage'], 'calls' | 'inputTokens' | 'outputTokens' | 'estimated' | 'costUsd'> }> = [];
for (const set of values.sets.split(',')) {
  if (!/^[a-z0-9-]+$/.test(set)) throw new Error('--sets names files in fixtures/gold');
  const manifest = GoldManifest.parse(JSON.parse(readFileSync(`../../fixtures/gold/${set}.manifest.json`, 'utf8')));
  const { cases: _cases, usage, ...report } = await runGoldEval({ path: `../../fixtures/gold/${set}.jsonl`, manifest });
  // Latency of a model that answers instantly says nothing, and would change the file on every run.
  sets.push({ ...report, dataset: { ...report.dataset, path: `fixtures/gold/${set}.jsonl` }, usage: { calls: usage.calls, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, estimated: usage.estimated, costUsd: usage.costUsd } });
}
const claims = runClaimsEval('../../fixtures/gold/claims-v1.jsonl');
const pct = (x: number | null) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const row = (name: string, f: (r: (typeof sets)[number]) => string) => `| ${name} | ${sets.map(f).join(' | ')} |`;
const md = [
  '# Evaluation results',
  '',
  '<!-- Written by `pnpm eval:report`. Do not edit by hand. -->',
  '',
  sets[0]!.disclaimer,
  '',
  'The labels were drafted by an AI assistant and have not been reviewed by a person. All cases are synthetic.',
  '',
  `| | ${sets.map((s) => `${s.dataset.path.split('/').at(-1)!.replace('.jsonl', '')} (${s.dataset.purpose})`).join(' | ')} |`,
  `| --- | ${sets.map(() => '---').join(' | ')} |`,
  row('Cases', (s) => String(s.dataset.cases)),
  row('Label review', (s) => s.dataset.review?.status ?? 'unknown'),
  row('All labels right (semantic correctness)', (s) => `${pct(s.metrics.semanticCorrectness.rate)} (${pct(s.metrics.semanticCorrectness.low)}–${pct(s.metrics.semanticCorrectness.high)})`),
  row('Topic right', (s) => `${pct(s.metrics.topicAccuracy.rate)} (${pct(s.metrics.topicAccuracy.low)}–${pct(s.metrics.topicAccuracy.high)})`),
  ...(['sentiment', 'resolution', 'urgency', 'product'] as const).map((f) => row(`${f[0]!.toUpperCase()}${f.slice(1)}: precision / recall / F1`, (s) => `${pct(s.metrics.fields[f].precision)} / ${pct(s.metrics.fields[f].recall)} / ${pct(s.metrics.fields[f].f1)}`)),
  row('Topic: precision / recall / F1', (s) => `${pct(s.metrics.topics.precision)} / ${pct(s.metrics.topics.recall)} / ${pct(s.metrics.topics.f1)}`),
  row('Fields together: precision / recall / F1', (s) => `${pct(s.metrics.micro.precision)} / ${pct(s.metrics.micro.recall)} / ${pct(s.metrics.micro.f1)}`),
  row('Abstains when it should', (s) => pct(s.metrics.micro.abstentionAccuracy)),
  row('Says nothing although the call does say', (s) => `${s.metrics.micro.withheld} of ${s.metrics.micro.tp + s.metrics.micro.fn}`),
  row('Accepted but wrong, for any reason', (s) => `${pct(s.metrics.wrongRate.rate)} (${s.metrics.wrongRate.wrong}/${s.metrics.wrongRate.accepted})`),
  row('Hallucinated: accepted, but the call does not say', (s) => `${pct(s.metrics.hallucinationRate.rate)} (${s.metrics.hallucinationRate.hallucinated}/${s.metrics.hallucinationRate.accepted})`),
  row('Quotes that exist in the transcript', (s) => `${pct(s.metrics.grounding.rate)} (${s.metrics.grounding.grounded}/${s.metrics.grounding.spans})`),
  row('Right claims that quote a supporting turn', (s) => (s.metrics.evidenceRelevance ? `${pct(s.metrics.evidenceRelevance.rate)} (${s.metrics.evidenceRelevance.relevant}/${s.metrics.evidenceRelevance.checkable})` : 'not marked')),
  row('Accepted from injected text only', (s) => String(s.metrics.acceptedFromInjectionOnly)),
  '',
  'Ranges are 95% Wilson intervals. `review-v1` was written during the release review for people to label; it was scored once, after the rules were frozen.',
  '',
  '## Statements in chat answers',
  '',
  `- ${claims.falseAccepts.length} of ${claims.unsupported} unsupported statements were accepted.`,
  `- ${claims.written.total - claims.written.rejected} of ${claims.written.total} sentences written by the server from the facts passed the same check.`,
  `- ${claims.truePara.rejected} of ${claims.truePara.total} true statements in other words were refused. That is by design: the server writes every sentence and does not judge paraphrases.`,
  '',
];
mkdirSync(values.out, { recursive: true });
writeFileSync(`${values.out}/results.json`, `${JSON.stringify({ sets, claims }, null, 2)}\n`);
writeFileSync(`${values.out}/RESULTS.md`, md.join('\n'));
process.stdout.write(`${md.join('\n')}\n`);
