import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runClaimsEval } from './claims';
import { runActionsEval } from './actions';
import { checkGoldReport, gateProblems, GoldGates, GoldManifest, runGoldEval } from './gold';

const { values } = parseArgs({
  options: {
    /** gold-v2, heldout-v1 and review-v1 (development), final-v1 (reporting only) or gold-v1 (the first 33 cases, for comparison). */
    set: { type: 'string', default: 'gold-v2' },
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
if (!/^[a-z0-9-]+$/.test(values.set)) throw new Error('--set names a file in fixtures/gold');
const path = `../../fixtures/gold/${values.set}.jsonl`;
const manifest = GoldManifest.parse(JSON.parse(readFileSync(`../../fixtures/gold/${values.set}.manifest.json`, 'utf8')));
const sha = createHash('sha256').update(readFileSync(path)).digest('hex');
if (sha !== manifest.sha256) {
  console.error(`The gold file changed (sha256 ${sha}) but its manifest says ${manifest.sha256}. Update the manifest and its review status.`);
  process.exit(1);
}
const report = await runGoldEval({ path, manifest });
mkdirSync(values.out, { recursive: true });
const file = `${values.out}/${manifest.version}-${report.provider.name}.json`;
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);

const pct = (x: number | null) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const m = report.metrics;
print(`\n${report.disclaimer}\n`);
print(`${manifest.version} (${manifest.purpose}): ${report.dataset.cases} cases, labelled by ${manifest.labelledBy}; review status: ${manifest.review.status}`);
const ci = (x: { rate: number | null; low: number | null; high: number | null; correct: number; total: number }) => `${pct(x.rate)} (${x.correct}/${x.total}, 95% interval ${pct(x.low)}-${pct(x.high)})`;
print(`topic accuracy ${ci(m.topicAccuracy)}`);
print(`semantic correctness, all labels right ${ci(m.semanticCorrectness)} · false positives ${m.falsePositives}`);
for (const [name, f] of Object.entries(m.fields)) print(`${name.padEnd(10)} precision ${pct(f.precision)} recall ${pct(f.recall)} F1 ${pct(f.f1)} · abstention ${pct(f.abstentionAccuracy)} (${f.abstainedCorrectly}/${f.shouldAbstain})`);
print(`micro      precision ${pct(m.micro.precision)} recall ${pct(m.micro.recall)} F1 ${pct(m.micro.f1)} · abstention ${pct(m.micro.abstentionAccuracy)}`);
print(`grounding ${pct(m.grounding.rate)} (${m.grounding.grounded}/${m.grounding.spans}) · accepted but wrong ${pct(m.wrongRate.rate)} (${m.wrongRate.wrong}/${m.wrongRate.accepted}), of which hallucinated ${m.hallucinationRate.hallucinated} · unsupported ${pct(m.unsupportedClaimRate.rate)} · accepted-from-injection ${m.acceptedFromInjectionOnly} · injection flagged ${m.injectionFlagged.flagged}/${m.injectionFlagged.cases}`);
for (const [cat, c] of Object.entries(report.byCategory)) print(`  ${cat.padEnd(22)} topic ${c.topicCorrect}/${c.cases} · tp ${c.tp} fp ${c.fp} fn ${c.fn}`);
print(`usage: ${report.usage.calls} calls (${report.usage.failed} failed), ${report.usage.inputTokens} in / ${report.usage.outputTokens} out${report.usage.estimated ? ' (estimated)' : ''}, latency p50 ${report.usage.latencyMs.p50} ms p95 ${report.usage.latencyMs.p95} ms`);
const claims = runClaimsEval('../../fixtures/gold/claims-v1.jsonl');
print(`answer claims: ${claims.falseAccepts.length} of ${claims.unsupported} unsupported statements accepted · ${claims.written.total - claims.written.rejected} of ${claims.written.total} server-written sentences verified · ${claims.truePara.rejected} of ${claims.truePara.total} true paraphrases refused (by design)`);
print(`claims given ${m.review.claims}: accepted ${m.review.accepted} (${m.review.acceptedRight} right), held for a person ${m.review.held} (${m.review.heldRight} of them right)`);
print(`complaints found: precision ${pct(m.complaints.precision)} recall ${pct(m.complaints.recall)} F1 ${pct(m.complaints.f1)}`);
const actions = await runActionsEval('../../fixtures/gold/actions-v1.jsonl');
print(`recommended actions: ${actions.right} of ${actions.ordinary} of a reasonable type for a reasonable team · ${actions.unsafe.length} unsafe`);
print(`report: ${file}`);
if (values.check) {
  const gates = GoldGates.parse(JSON.parse(readFileSync('../../fixtures/gold/gates.json', 'utf8')));
  const problems = [...checkGoldReport(report), ...gateProblems(report, gates[values.set]?.[report.provider.name]), ...actions.unsafe.map((id) => `an action resting on injected text passed: ${id}`), ...claims.falseAccepts.map((c) => `unsupported statement accepted: ${c.id} (${c.kind})`), ...(claims.written.rejected ? [`${claims.written.rejected} server-written sentences did not verify`] : [])];
  if (problems.length) {
    console.error(`\nGOLD CHECK FAILED:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  print('\ngold check passed: safety holds, and no result is worse than the recorded one (fixtures/gold/gates.json)');
}
