// Generates seeded synthetic transcript datasets (JSONL, CSV, labels, manifest).
//
//   pnpm fixtures:generate                     # smoke-100, integration-1000, scale-10000 into fixtures/generated
//   tsx scripts/generate-fixtures.ts --size 500 --seed 7 --name custom --out fixtures/generated
//   tsx scripts/generate-fixtures.ts --size 100 --seed 42 --name smoke-100 --out fixtures/synthetic   # committed fixture
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { generateDataset, toCsv, toJsonl, toLabelsJsonl, toManifestJson } from '../packages/evals/src/index';

const { values } = parseArgs({
  options: {
    size: { type: 'string' },
    seed: { type: 'string', default: '42' },
    name: { type: 'string' },
    out: { type: 'string', default: 'fixtures/generated' },
    standard: { type: 'boolean', default: false },
  },
});

const seed = Number(values.seed);
if (!Number.isInteger(seed)) throw new Error('--seed must be an integer');
const jobs = values.standard
  ? [
      { size: 100, name: 'smoke-100' },
      { size: 1_000, name: 'integration-1000' },
      { size: 10_000, name: 'scale-10000' },
    ]
  : [{ size: Number(values.size ?? 100), name: values.name ?? `synthetic-${values.size ?? 100}` }];

const outDir = resolve(values.out);
mkdirSync(outDir, { recursive: true });
for (const job of jobs) {
  const started = performance.now();
  const ds = generateDataset({ size: job.size, seed });
  const files: Array<[string, string]> = [
    [`${job.name}.jsonl`, toJsonl(ds)],
    [`${job.name}.csv`, toCsv(ds)],
    [`${job.name}.labels.jsonl`, toLabelsJsonl(ds)],
    [`${job.name}.manifest.json`, toManifestJson(ds)],
  ];
  for (const [file, content] of files) writeFileSync(join(outDir, file), content, 'utf8');
  const { expected } = ds.manifest;
  const ms = Math.round(performance.now() - started);
  console.log(
    `${job.name}: ${job.size} rows (seed ${seed}) -> expected accepted ${expected.accepted}, duplicates ${expected.duplicates}, rejected ${expected.rejected} [${ms} ms] in ${outDir}`,
  );
}
