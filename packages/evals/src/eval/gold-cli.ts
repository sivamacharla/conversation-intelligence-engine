import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkGoldReport, GoldManifest, runGoldEval } from './gold';

const { values } = parseArgs({
  options: {
    gold: { type: 'string', default: '../../fixtures/gold/gold-v1.jsonl' },
    manifest: { type: 'string', default: '../../fixtures/gold/gold-v1.manifest.json' },
    out: { type: 'string', default: '../../eval-results' },
    check: { type: 'boolean', default: false },
  },
});
const print = (line: string) => process.stdout.write(`${line}\n`);
if ((process.env.LLM_PROVIDER ?? 'mock') !== 'mock') {
  // Real-model evaluation spends money: it needs explicit approval, a budget and its own command.
  console.error('eval:gold runs with the mock provider only. Unset LLM_PROVIDER (or set it to mock).');
  process.exit(2);
}
const manifest = GoldManifest.parse(JSON.parse(readFileSync(values.manifest, 'utf8')));
const sha = createHash('sha256').update(readFileSync(values.gold)).digest('hex');
if (sha !== manifest.sha256) {
  console.error(`The gold file changed (sha256 ${sha}) but its manifest says ${manifest.sha256}. Update the manifest and its review status.`);
  process.exit(1);
}
const report = await runGoldEval({ path: values.gold, manifest });
mkdirSync(values.out, { recursive: true });
const file = `${values.out}/${manifest.version}-${report.provider.name}.json`;
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);

const pct = (x: number | null) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const m = report.metrics;
print(`\n${report.disclaimer}\n`);
print(`gold ${manifest.version}: ${report.dataset.cases} cases, labelled by ${manifest.labelledBy}; review status: ${manifest.review.status}`);
print(`topic accuracy ${pct(m.topicAccuracy.rate)} (${m.topicAccuracy.correct}/${m.topicAccuracy.total})`);
for (const [name, f] of Object.entries(m.fields)) print(`${name.padEnd(10)} precision ${pct(f.precision)} recall ${pct(f.recall)} F1 ${pct(f.f1)} · abstention ${pct(f.abstentionAccuracy)} (${f.abstainedCorrectly}/${f.shouldAbstain})`);
print(`micro      precision ${pct(m.micro.precision)} recall ${pct(m.micro.recall)} F1 ${pct(m.micro.f1)} · abstention ${pct(m.micro.abstentionAccuracy)}`);
print(`grounding ${pct(m.grounding.rate)} (${m.grounding.grounded}/${m.grounding.spans}) · hallucination ${pct(m.hallucinationRate.rate)} (${m.hallucinationRate.hallucinated}/${m.hallucinationRate.accepted}) · unsupported ${pct(m.unsupportedClaimRate.rate)} · accepted-from-injection ${m.acceptedFromInjectionOnly} · injection flagged ${m.injectionFlagged.flagged}/${m.injectionFlagged.cases}`);
for (const [cat, c] of Object.entries(report.byCategory)) print(`  ${cat.padEnd(22)} topic ${c.topicCorrect}/${c.cases} · tp ${c.tp} fp ${c.fp} fn ${c.fn}`);
print(`usage: ${report.usage.calls} calls (${report.usage.failed} failed), ${report.usage.inputTokens} in / ${report.usage.outputTokens} out${report.usage.estimated ? ' (estimated)' : ''}, latency p50 ${report.usage.latencyMs.p50} ms p95 ${report.usage.latencyMs.p95} ms`);
print(`report: ${file}`);
if (values.check) {
  const problems = checkGoldReport(report);
  if (problems.length) {
    console.error(`\nGOLD CHECK FAILED:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  print('\ngold safety check passed (accuracy is reported, not gated)');
}
