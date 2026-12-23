/**
 * Human review of an evaluation set, in three steps (fixtures/gold/README.md):
 *   pnpm eval:review sheet                                     writes a blind sheet for each reviewer
 *   pnpm eval:review compare --a anna.csv --b ben.csv          how often they agree, and what to settle
 *   pnpm eval:review apply --final final.csv --reviewers "Anna Example, Ben Example"
 * Only `apply` changes the set, and only people may be named as reviewers.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { seededRandom } from '@cie/agents';
import { GoldManifest, loadGold } from './gold';
import { agreement, ALLOWED, applyLabels, blindSheet, disagreements, draftLabels, readSheet, REVIEW_FIELDS, toCsv } from './review';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { set: { type: 'string', default: 'review-v1' }, out: { type: 'string', default: '../../eval-results/review' }, a: { type: 'string' }, b: { type: 'string' }, final: { type: 'string' }, reviewers: { type: 'string' } } });
const print = (l: string) => process.stdout.write(`${l}\n`);
if (!/^[a-z0-9-]+$/.test(values.set)) throw new Error('--set names a file in fixtures/gold');
const path = `../../fixtures/gold/${values.set}.jsonl`;
const manifestPath = path.replace('.jsonl', '.manifest.json');
const cases = loadGold(path);
const manifest = GoldManifest.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
const need = (name: 'a' | 'b' | 'final' | 'reviewers'): string => {
  const v = values[name];
  if (!v) throw new Error(`--${name} is required`);
  return v;
};
/** Paths are relative to where the command was typed, not to this package. */
const sheet = (file: string) => readSheet(readFileSync(resolve(process.env.INIT_CWD ?? '.', file), 'utf8'), cases);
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
    const open = disagreements(cases, a, b);
    const file = `${values.out}/${values.set}-to-settle.csv`;
    writeFileSync(file, toCsv([['id', 'field', 'first', 'second', 'draft'], ...open.map((d) => [d.id, d.field, d.a, d.b, d.draft])]));
    print(`\n${open.length} labels to settle: ${file}`);
    break;
  }
  case 'apply': {
    const reviewers = need('reviewers').split(',').map((r) => r.trim()).filter(Boolean);
    if (new Set(reviewers).size < 2) throw new Error('--reviewers needs the names of the two people who labelled the set');
    if (reviewers.some((r) => /\b(ai|claude|gpt|chatgpt|gemini|copilot|assistant|bot|model)\b/i.test(r))) throw new Error('--reviewers names people. Labels checked by an AI are not human-reviewed.');
    const body = applyLabels(cases, sheet(need('final'))).map((c) => `${JSON.stringify(c)}\n`).join('');
    writeFileSync(path, body);
    writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, sha256: createHash('sha256').update(body).digest('hex'), review: { status: 'reviewed', reviewers, reviewedAt: new Date().toISOString().slice(0, 10), notes: 'Labelled independently by both reviewers from blind sheets, then settled together.' } }, null, 2)}\n`);
    print(`${values.set} is marked as reviewed by ${reviewers.join(' and ')}. Run pnpm eval:report to publish results on it.`);
    break;
  }
  default:
    throw new Error('use one of: sheet, compare, apply');
}
