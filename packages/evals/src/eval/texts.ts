import type { ExtractionRecord } from '@cie/agents';
import type { GoldCase } from './gold';
import { fromCsv, toCsv } from './review';

/**
 * Intent, issue and next step are free text. No list of right answers exists for them, and comparing
 * words would reward copying, so people judge them: is it right, and does the quote show it?
 */
export const TEXT_FIELDS = ['intent', 'issue', 'nextStep'] as const;
export type TextField = (typeof TEXT_FIELDS)[number];
const HEADER = ['id', 'field', 'conversation', 'claim', 'quotes', 'right', 'shown by the quote', 'comment'];

/** One row per claim, and one for each field left empty, because leaving something out can be wrong too. */
export function textSheet(cases: readonly GoldCase[], records: ReadonlyMap<string, ExtractionRecord>): string {
  const rows = cases.flatMap((c) => {
    const r = records.get(c.id);
    return r ? TEXT_FIELDS.map((f) => [c.id, f, c.transcript, r.fields[f].value ?? '(nothing: the system says it is not mentioned)', r.fields[f].evidence.map((e) => e.quote).join('\n'), '', '', '']) : [];
  });
  return toCsv([HEADER, ...rows]);
}

export interface TextScore {
  field: TextField;
  judged: number;
  /** Judged right by both people. */
  right: number;
  /** Right, and both people find it in the quote. */
  shown: number;
  /** The two did not agree on whether it is right. */
  disputed: number;
}

export function scoreTexts(a: string, b: string): TextScore[] {
  const read = (csv: string) => {
    const [header, ...rows] = fromCsv(csv);
    const at = (name: string) => {
      const i = (header ?? []).findIndex((h) => h.trim().toLowerCase() === name);
      if (i < 0) throw new Error(`the sheet has no column "${name}"`);
      return i;
    };
    const [id, field, right, shown] = [at('id'), at('field'), at('right'), at('shown by the quote')];
    const yes = (v: string | undefined, where: string) => {
      const x = (v ?? '').trim().toLowerCase();
      if (x !== 'yes' && x !== 'no') throw new Error(`${where}: write yes or no${x ? `, not "${x}"` : ''}`);
      return x === 'yes';
    };
    return new Map(rows.map((r) => [`${r[id]} ${r[field]}`, { field: r[field] as TextField, right: yes(r[right], `${r[id]} ${r[field]}, right`), shown: yes(r[shown], `${r[id]} ${r[field]}, shown by the quote`) }]));
  };
  const [x, y] = [read(a), read(b)];
  if (x.size !== y.size || [...x.keys()].some((k) => !y.has(k))) throw new Error('the two sheets do not judge the same claims');
  return TEXT_FIELDS.map((field) => {
    const pairs = [...x].filter(([, v]) => v.field === field).map(([k, v]) => [v, y.get(k)!] as const);
    return { field, judged: pairs.length, right: pairs.filter(([p, q]) => p.right && q.right).length, shown: pairs.filter(([p, q]) => p.right && q.right && p.shown && q.shown).length, disputed: pairs.filter(([p, q]) => p.right !== q.right).length };
  });
}
