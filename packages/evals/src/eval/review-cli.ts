/**
 * Human review of an evaluation set (docs/evaluation/ANNOTATION_GUIDE.md). --set defaults to final-v1.
 *   pnpm eval:review sheet                                     writes a blind sheet for each reviewer
 *   pnpm eval:review compare --a anna.csv --b ben.csv          how often they agree, and a sheet of what to settle
 *   pnpm eval:review apply --a anna.csv --b ben.csv --settled settled.csv --reviewers "Anna Example, Ben Example"
 * Only `apply` changes the set, and only people may be named as reviewers.
 *
 * Intent, issue and next step are free text, so people judge a run's answers instead:
 *   pnpm eval:review texts [--run <file in eval-results/model-runs>]     a sheet with every such claim (mock without --run)
 *   pnpm eval:review texts-score --a anna.csv --b ben.csv
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { seededRandom } from '@cie/agents';
import { GoldManifest, loadGold, runGoldEval, type CaseRun } from './gold';
import { agreement, ALLOWED, applyLabels, blindSheet, disagreements, draftLabels, readSheet, REVIEW_FIELDS, settle, settlingSheet, toCsv } from './review';
import { scoreTexts, textSheet } from './texts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { set: { type: 'string', default: 'final-v1' }, out: { type: 'string', default: '../../eval-results/review' }, a: { type: 'string' }, b: { type: 'string' }, settled: { type: 'string' }, run: { type: 'string' }, reviewers: { type: 'string' } } });
const print = (l: string) => process.stdout.write(`${l}\n`);
if (!/^[a-z0-9-]+$/.test(values.set)) throw new Error('--set names a file in fixtures/gold');
const path = `../../fixtures/gold/${values.set}.jsonl`;
const manifestPath = path.replace('.jsonl', '.manifest.json');
const cases = loadGold(path);
const manifest = GoldManifest.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
const need = (name: 'a' | 'b' | 'settled' | 'reviewers'): string => {
  const v = values[name];
  if (!v) throw new Error(`--${name} is required`);
  return v;
};
/** Paths are relative to where the command was typed, not to this package. */
const readTyped = (file: string) => readFileSync(resolve(process.env.INIT_CWD ?? '.', file), 'utf8');
const sheet = (file: string) => readSheet(readTyped(file), cases);
mkdirSync(values.out, { recursive: true });

switch (positionals[0]) {
  case 'sheet': {
    for (const [who, seed] of [['reviewer-1', 1], ['reviewer-2', 2]] as const) {
      const random = seededRandom(seed);
      const file = `${values.out}/${values.set}-${who}.csv`;
      writeFileSync(file, blindSheet(cases, (n) => Math.floor(random() * n)));
      print(`wrote ${file}`);
    }
    print(`\nAllowed values, or "none" when the conversation does not say:\n${REVIEW_FIELDS.map((f) => `  ${f}: ${ALLOWED[f].join(', ')}`).join('\n')}`);
    break;
  }
  case 'compare': {
    const [a, b, draft] = [sheet(need('a')), sheet(need('b')), draftLabels(cases)];
    const show = (x: ReturnType<typeof agreement>) => `${((100 * x.same) / x.total).toFixed(0)}% (kappa ${x.kappa === null ? 'n/a' : x.kappa.toFixed(2)})`;
    for (const f of REVIEW_FIELDS) print(`${f.padEnd(11)} reviewers with each other ${show(agreement(a, b, f))} · first with the draft ${show(agreement(a, draft, f))} · second with the draft ${show(agreement(b, draft, f))}`);
    const all = disagreements(cases, a, b);
    const file = `${values.out}/${values.set}-to-settle.csv`;
    writeFileSync(file, settlingSheet(cases, a, b));
    print(`\n${all.filter((d) => d.a !== d.b).length} labels to settle, without the draft: ${file}`);
    // For whoever keeps the set, not for the two reviewers: here both contradict the draft.
    const against = `${values.out}/${values.set}-against-draft.csv`;
    writeFileSync(against, toCsv([['id', 'field', 'both reviewers', 'draft'], ...all.filter((d) => d.a === d.b).map((d) => [d.id, d.field, d.a, d.draft])]));
    print(`${all.filter((d) => d.a === d.b).length} labels where both agree against the draft (their answer stands): ${against}`);
    break;
  }
  case 'apply': {
    const reviewers = need('reviewers').split(',').map((r) => r.trim()).filter(Boolean);
    if (new Set(reviewers).size < 2) throw new Error('--reviewers needs the names of the two people who labelled the set');
    if (reviewers.some((r) => /\b(ai|claude|gpt|chatgpt|gemini|copilot|assistant|bot|model)\b/i.test(r))) throw new Error('--reviewers names people. Labels checked by an AI are not human-reviewed.');
    const body = applyLabels(cases, settle(cases, sheet(need('a')), sheet(need('b')), readTyped(need('settled')))).map((c) => `${JSON.stringify(c)}\n`).join('');
    writeFileSync(path, body);
    writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, sha256: createHash('sha256').update(body).digest('hex'), review: { status: 'reviewed', reviewers, reviewedAt: new Date().toISOString().slice(0, 10), notes: 'Labelled independently by both reviewers from blind sheets, then settled together.' } }, null, 2)}\n`);
    print(`${values.set} is marked as reviewed by ${reviewers.join(' and ')}. Run pnpm eval:report to publish results on it.`);
    break;
  }
  case 'texts': {
    const runs = values.run ? readTyped(values.run).split('\n').filter(Boolean).map((l) => JSON.parse(l) as CaseRun) : [];
    if (!values.run) await runGoldEval({ path, onCase: (r) => runs.push(r) });
    const file = `${values.out}/${values.set}-texts.csv`;
    writeFileSync(file, textSheet(cases, new Map(runs.flatMap((r) => (r.record ? [[r.id, r.record] as const] : [])))));
    print(`wrote ${file}: ${runs.length} conversations. Each person fills in a copy: "right" and "shown by the quote", yes or no.`);
    break;
  }
  case 'texts-score': {
    for (const s of scoreTexts(readTyped(need('a')), readTyped(need('b')))) print(`${s.field.padEnd(9)} right ${s.right} of ${s.judged} · shown by the quote ${s.shown} · disputed ${s.disputed}`);
    break;
  }
  default:
    throw new Error('use one of: sheet, compare, apply, texts, texts-score');
}
