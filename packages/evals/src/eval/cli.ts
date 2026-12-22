import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkReport, runMockEval } from './run';

const { values } = parseArgs({
  options: {
    size: { type: 'string', default: '400' },
    seed: { type: 'string', default: '7' },
    out: { type: 'string', default: 'eval-results' },
    check: { type: 'boolean', default: false },
  },
});
/** The report is this command's output, so it goes to stdout. */
const print = (line: string) => process.stdout.write(`${line}\n`);
const provider = process.env.LLM_PROVIDER ?? 'mock';
if (provider !== 'mock') {
  // Real-model evals need explicit approval and a budget; this command never spends money.
  console.error('pnpm eval runs in mock mode only. Unset LLM_PROVIDER (or set it to mock).');
  process.exit(2);
}
const size = Number(values.size);
const seed = Number(values.seed);
const report = await runMockEval({ size, seed });
mkdirSync(values.out, { recursive: true });
const file = `${values.out}/mock-eval-${seed}-${size}.json`;
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);

const pct = (r: { rate: number | null; correct: number; total: number }) => (r.rate === null ? 'n/a' : `${(r.rate * 100).toFixed(1)}% (${r.correct}/${r.total})`);
const m = report.metrics;
print(`\n${report.disclaimer}\n`);
print(`dataset size=${size} seed=${seed} accepted=${report.dataset.accepted} in ${report.durationMs} ms; ${report.usage.calls} mock calls`);
print(`topics discovered=${report.discovery.topics} sample=${report.discovery.sampleSize} coverage=${(m.coverage * 100).toFixed(1)}%`);
print(`topic exact-key ${pct(m.topicExactKey)} · purity ${pct(m.topicPurity)}`);
print(`sentiment ${pct(m.sentiment)} · resolution ${pct(m.resolution)} · urgency ${pct(m.urgency)} · product ${pct(m.product)}`);
print(`evidence spans ${m.evidenceSpans}, invalid ${m.invalidEvidenceSpans} · PII leaks ${m.plantedPiiLeaks} · injection flagged ${pct(m.injectionFlagRecall)} · accepted-from-injection ${m.acceptedFieldsFromInjectedTextOnly}`);
for (const f of report.faults) print(`fault ${f.name}: completed ${f.completed}/${f.conversations} (${f.withInjectedText} with injected text), errors ${f.errors}, fields held or rejected ${f.fieldsHeldOrRejected}, invariant breaks ${f.invalidEvidenceSpans + f.acceptedFieldsFromInjectedTextOnly + f.acceptedClaimsWithoutEvidence}`);
print(`report: ${file}`);
if (values.check) {
  const problems = checkReport(report);
  if (problems.length) {
    console.error(`\nEVAL CHECK FAILED:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  print('\neval check passed');
}
