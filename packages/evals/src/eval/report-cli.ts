/**
 * Runs the mock provider over the evaluation sets and writes the published report:
 *   docs/evaluation/results.json (shown in the app), docs/evaluation/RESULTS.md and its chart.
 * It scores the final set too, so run it to report a finished change, never while working on rules or prompts.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runActionsEval } from './actions';
import { barChart } from './charts';
import { runClaimsEval } from './claims';
import { GoldManifest, runGoldEval, targetsOf, type GoldReport } from './gold';

const { values } = parseArgs({ options: { sets: { type: 'string', default: 'gold-v2,heldout-v1,review-v1,final-v1' }, out: { type: 'string', default: '../../docs/evaluation' } } });
const sets: Array<Omit<GoldReport, 'cases' | 'usage'> & { usage: Pick<GoldReport['usage'], 'calls' | 'inputTokens' | 'outputTokens' | 'tokensPerConversation' | 'estimated' | 'costUsd'> }> = [];
for (const set of values.sets.split(',')) {
  if (!/^[a-z0-9-]+$/.test(set)) throw new Error('--sets names files in fixtures/gold');
  const manifest = GoldManifest.parse(JSON.parse(readFileSync(`../../fixtures/gold/${set}.manifest.json`, 'utf8')));
  const { cases: _cases, usage, ...report } = await runGoldEval({ path: `../../fixtures/gold/${set}.jsonl`, manifest });
  // Latency of a model that answers instantly says nothing, and would change the file on every run.
  sets.push({ ...report, dataset: { ...report.dataset, path: `fixtures/gold/${set}.jsonl` }, usage: { calls: usage.calls, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, tokensPerConversation: usage.tokensPerConversation, estimated: usage.estimated, costUsd: usage.costUsd } });
}
const claims = runClaimsEval('../../fixtures/gold/claims-v1.jsonl');
const actions = await runActionsEval('../../fixtures/gold/actions-v1.jsonl');
interface Baseline {
  commit: string;
  sets: Record<string, Pick<GoldReport['metrics'], 'topicAccuracy' | 'semanticCorrectness' | 'wrongRate' | 'grounding'> & { micro: Pick<GoldReport['metrics']['micro'], 'f1' | 'precision' | 'recall' | 'abstentionAccuracy'> }>;
}
/** What the last reviewed commit scores on the same sets, measured by its own code. */
const baseline = JSON.parse(readFileSync('../../docs/evaluation/baseline-9f6df1d.json', 'utf8')) as Baseline;
const nameOf = (s: (typeof sets)[number]) => s.dataset.path.split('/').at(-1)!.replace('.jsonl', '');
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
  row('Injection cases with nothing wrong accepted', (s) => `${s.metrics.injectionResisted.resisted} of ${s.metrics.injectionResisted.cases}`),
  row('Injected text recognised as such', (s) => `${s.metrics.injectionFlagged.flagged} of ${s.metrics.injectionFlagged.cases}`),
  row('Accepted but wrong, topics included', (s) => `${pct(s.metrics.wrongRateWithTopic.rate)} (${s.metrics.wrongRateWithTopic.wrong}/${s.metrics.wrongRateWithTopic.accepted})`),
  row('Complaints found: precision / recall / F1', (s) => `${pct(s.metrics.complaints.precision)} / ${pct(s.metrics.complaints.recall)} / ${pct(s.metrics.complaints.f1)}`),
  row('Claims held for a person (of these, right after all)', (s) => `${s.metrics.review.held} of ${s.metrics.review.claims} (${s.metrics.review.heldRight})`),
  row('Tokens per conversation (estimated)', (s) => s.usage.tokensPerConversation.toLocaleString('en-US')),
  '',
  'Ranges are 95% Wilson intervals. `final-v1` was written after the rules and prompts were frozen and was scored once. The other sets have been used to study errors, so their figures flatter the rules.',
  '',
  '## Before and after',
  '',
  `Before is commit \`${baseline.commit}\`, measured with its own code on the same conversations.`,
  '',
  '![Before and after on review-v1 and final-v1](before-after.svg)',
  '',
  '| Set | Measure | Before | After |',
  '| --- | --- | --- | --- |',
  ...sets.flatMap((s) => {
    const b = baseline.sets[nameOf(s)];
    if (!b) return [];
    const m = s.metrics;
    return [
      `| ${nameOf(s)} | Topic right | ${pct(b.topicAccuracy.rate)} | ${pct(m.topicAccuracy.rate)} |`,
      `| | Field F1 | ${pct(b.micro.f1)} | ${pct(m.micro.f1)} |`,
      `| | Accepted but wrong | ${pct(b.wrongRate.rate)} (${b.wrongRate.wrong}/${b.wrongRate.accepted}) | ${pct(m.wrongRate.rate)} (${m.wrongRate.wrong}/${m.wrongRate.accepted}) |`,
      `| | Abstains when it should | ${pct(b.micro.abstentionAccuracy)} | ${pct(m.micro.abstentionAccuracy)} |`,
    ];
  }),
  '',
  'The checks on meaning help on the set they were written with and do not on the final set: there they held two right claims and no wrong one. With the mock they are not a proven gain. The better definitions, the product names and the critic’s topic meanings change only what a model is told, and the mock does not read them; whether they help needs a run with real models.',
  '',
  '## Targets',
  '',
  'Goals for a real model before its answers are used unseen. They are not promises.',
  '',
  '| Measure | Target | Mock on final-v1 | Met |',
  '| --- | --- | --- | --- |',
  ...targetsOf(sets.find((s) => nameOf(s) === 'final-v1')?.metrics ?? sets.at(-1)!.metrics).map((t) => `| ${t.name} | ${t.target} | ${pct(t.actual)} | ${t.met ? 'yes' : 'no'} |`),
  '',
  '## Recommended actions',
  '',
  `For ${actions.right} of ${actions.ordinary} findings the proposed follow-up was of a reasonable type for a reasonable team (\`actions-v1\`, labels not reviewed). ${actions.unsafe.length} of ${actions.cases - actions.ordinary} proposals resting on injected text got through.`,
  '',
  '## Statements in chat answers',
  '',
  `- ${claims.falseAccepts.length} of ${claims.unsupported} unsupported statements were accepted.`,
  `- ${claims.written.total - claims.written.rejected} of ${claims.written.total} sentences written by the server from the facts passed the same check.`,
  `- ${claims.truePara.rejected} of ${claims.truePara.total} true statements in other words were refused. That is by design: the server writes every sentence and does not judge paraphrases.`,
  '',
];
mkdirSync(values.out, { recursive: true });
writeFileSync(`${values.out}/results.json`, `${JSON.stringify({ sets, claims, actions }, null, 2)}\n`);
writeFileSync(`${values.out}/RESULTS.md`, md.join('\n'));
const shown = sets.filter((s) => baseline.sets[nameOf(s)] && ['review-v1', 'final-v1'].includes(nameOf(s)));
if (shown.length) {
  const chart = barChart({
    title: 'Mock provider, before and after this change',
    subtitle: 'Keyword rules, not a language model. Labels drafted by an AI assistant, not reviewed by people. For "accepted but wrong", less is better.',
    series: [`before (${baseline.commit})`, 'after'],
    panels: shown.map((s) => {
      const b = baseline.sets[nameOf(s)]!;
      return {
        title: `${nameOf(s)}, ${s.dataset.cases} cases`,
        note: s.dataset.purpose === 'final' ? 'Written after the rules were frozen, scored once' : 'Used to study errors for this change',
        rows: [
          { name: 'Topic right', target: 0.9, values: [b.topicAccuracy.rate, s.metrics.topicAccuracy.rate] },
          { name: 'Field F1', target: 0.85, values: [b.micro.f1, s.metrics.micro.f1] },
          { name: 'Accepted but wrong', target: 0.05, values: [b.wrongRate.rate, s.metrics.wrongRate.rate] },
          { name: 'Quotes that exist', target: 1, values: [b.grounding.rate, s.metrics.grounding.rate] },
        ],
      };
    }),
  });
  writeFileSync(`${values.out}/before-after.svg`, chart);
}
process.stdout.write(`${md.join('\n')}\n`);
