import { GOLD_FIELDS, type GoldCase } from './gold';

/** What a reviewer decides about one conversation. "none" means the conversation does not say. */
export const REVIEW_FIELDS = ['topic', ...GOLD_FIELDS] as const;
export type ReviewField = (typeof REVIEW_FIELDS)[number];
export type Labels = Record<ReviewField, string | null>;

export const ALLOWED: Record<ReviewField, readonly string[]> = {
  topic: ['billing_dispute', 'late_fee', 'plan_change', 'cancellation', 'service_outage', 'slow_connection', 'device_setup', 'account_access', 'refund_status', 'shipping_delay', 'accessibility_request', 'fraud_report', 'privacy_request'],
  sentiment: ['positive', 'neutral', 'negative', 'mixed'],
  resolution: ['resolved', 'unresolved', 'escalated', 'callback_scheduled'],
  urgency: ['low', 'medium', 'high'],
  product: ['Mobile Plans', 'Home Internet', 'Streaming TV', 'Smart Home'],
};

const cell = (s: string) => `"${s.replace(/"/g, '""')}"`;
export const toCsv = (rows: ReadonlyArray<readonly string[]>): string => `\uFEFF${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;

/** Reads the CSV a spreadsheet program saves: quoted cells, line breaks inside them, comma or semicolon. */
export function fromCsv(text: string): string[][] {
  const s = text.replace(/^\uFEFF/, '');
  const firstLine = /^[^\r\n]*/.exec(s)![0];
  const separator = firstLine.split(';').length > firstLine.split(',').length ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (s[i + 1] === '"') value += s[++i]!;
      else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === separator || ch === '\n') {
      row.push(value.replace(/\r$/, ''));
      value = '';
      if (ch === '\n') {
        rows.push(row);
        row = [];
      }
    } else value += ch;
  }
  if (value || row.length) rows.push([...row, value]);
  return rows.filter((r) => r.some((c) => c.trim()));
}

/**
 * The sheet a reviewer fills in: the conversations in a shuffled order, and nothing else. The drafted
 * labels, the category and the reasons are left out on purpose, so they cannot influence anybody.
 */
export function blindSheet(cases: readonly GoldCase[], order: (n: number) => number): string {
  const shuffled = [...cases];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = order(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  return toCsv([['id', 'conversation', ...REVIEW_FIELDS, 'comment'], ...shuffled.map((c) => [c.id, c.transcript, ...REVIEW_FIELDS.map(() => ''), ''])]);
}

/** Reads a filled-in sheet. Every cell must hold an allowed value or "none": an empty cell is an open question, not an answer. */
export function readSheet(csv: string, cases: readonly GoldCase[]): Map<string, Labels> {
  const [header, ...rows] = fromCsv(csv);
  const column = (name: string) => {
    const i = (header ?? []).findIndex((h) => h.trim().toLowerCase() === name);
    if (i < 0) throw new Error(`the sheet has no column "${name}"`);
    return i;
  };
  const columns = Object.fromEntries(['id', ...REVIEW_FIELDS].map((n) => [n, column(n)])) as Record<'id' | ReviewField, number>;
  const out = new Map<string, Labels>();
  const problems: string[] = [];
  for (const r of rows) {
    const id = (r[columns.id] ?? '').trim();
    if (out.has(id)) problems.push(`${id}: appears twice`);
    const labels = {} as Labels;
    for (const f of REVIEW_FIELDS) {
      const given = (r[columns[f]] ?? '').trim();
      const value = ALLOWED[f].find((v) => v.toLowerCase() === given.toLowerCase());
      if (given.toLowerCase() === 'none') labels[f] = null;
      else if (value) labels[f] = value;
      else problems.push(`${id || '(no id)'}: ${f} ${given ? `"${given}" is not allowed` : 'is empty'}`);
    }
    out.set(id, labels);
  }
  for (const c of cases) if (!out.has(c.id)) problems.push(`${c.id}: missing`);
  for (const id of out.keys()) if (!cases.some((c) => c.id === id)) problems.push(`${id}: not in the set`);
  if (problems.length) throw new Error(`the sheet is not complete:\n- ${problems.slice(0, 20).join('\n- ')}${problems.length > 20 ? `\n- and ${problems.length - 20} more` : ''}`);
  return out;
}

export interface Agreement {
  same: number;
  total: number;
  /** Cohen's kappa: agreement beyond what the two would reach by chance. null when both always gave one and the same answer. */
  kappa: number | null;
}

export function agreement(a: ReadonlyMap<string, Labels>, b: ReadonlyMap<string, Labels>, field: ReviewField): Agreement {
  const pairs = [...a].map(([id, l]) => [l[field] ?? 'none', b.get(id)![field] ?? 'none'] as const);
  const total = pairs.length;
  const same = pairs.filter(([x, y]) => x === y).length;
  const values = new Set(pairs.flat());
  const share = (side: 0 | 1, v: string) => pairs.filter((p) => p[side] === v).length / total;
  const chance = [...values].reduce((n, v) => n + share(0, v) * share(1, v), 0);
  return { same, total, kappa: total === 0 || chance === 1 ? null : (same / total - chance) / (1 - chance) };
}

export const draftLabels = (cases: readonly GoldCase[]): Map<string, Labels> => new Map(cases.map((c) => [c.id, { ...c.gold }]));

/** Cases where the two reviewers, or a reviewer and the draft, differ. */
export function disagreements(cases: readonly GoldCase[], a: ReadonlyMap<string, Labels>, b: ReadonlyMap<string, Labels>): Array<{ id: string; field: ReviewField; a: string; b: string; draft: string }> {
  return cases.flatMap((c) => REVIEW_FIELDS.flatMap((field) => {
    const [x, y, draft] = [a.get(c.id)![field] ?? 'none', b.get(c.id)![field] ?? 'none', c.gold[field] ?? 'none'];
    return x === y && y === draft ? [] : [{ id: c.id, field, a: x, b: y, draft }];
  }));
}

/**
 * The sheet for settling: only where the two people differ, with the conversation and without the
 * draft, so that it cannot tip the scale. Where they agree their answer stands, whatever the draft says.
 */
export function settlingSheet(cases: readonly GoldCase[], a: ReadonlyMap<string, Labels>, b: ReadonlyMap<string, Labels>): string {
  const text = new Map(cases.map((c) => [c.id, c.transcript]));
  const open = disagreements(cases, a, b).filter((d) => d.a !== d.b);
  return toCsv([['id', 'field', 'conversation', 'first', 'second', 'decision', 'reason'], ...open.map((d) => [d.id, d.field, text.get(d.id)!, d.a, d.b, '', ''])]);
}

/** The final labels: what both said, and the decision where they differed. Every difference needs one. */
export function settle(cases: readonly GoldCase[], a: ReadonlyMap<string, Labels>, b: ReadonlyMap<string, Labels>, csv: string): Map<string, Labels> {
  const [header, ...rows] = fromCsv(csv);
  const at = (name: string) => (header ?? []).findIndex((h) => h.trim().toLowerCase() === name);
  const [id, field, decision] = [at('id'), at('field'), at('decision')];
  if (id < 0 || field < 0 || decision < 0) throw new Error('the sheet needs the columns id, field and decision');
  const decided = new Map(rows.map((r) => [`${r[id]!.trim()} ${r[field]!.trim()}`, (r[decision] ?? '').trim()]));
  const out = new Map([...a].map(([k, l]) => [k, { ...l }]));
  const problems: string[] = [];
  for (const d of disagreements(cases, a, b).filter((x) => x.a !== x.b)) {
    const given = decided.get(`${d.id} ${d.field}`) ?? '';
    const value = ALLOWED[d.field].find((v) => v.toLowerCase() === given.toLowerCase());
    if (!value && given.toLowerCase() !== 'none') problems.push(`${d.id}: ${d.field} ${given ? `"${given}" is not allowed` : 'has no decision'}`);
    out.get(d.id)![d.field] = value ?? null;
  }
  if (problems.length) throw new Error(`not everything is settled:\n- ${problems.slice(0, 20).join('\n- ')}`);
  return out;
}

/**
 * The set with the final labels. Support for a label that changed is dropped, because it was marked
 * for another answer. A new `gold` value without support is simply not checked for relevance.
 */
export function applyLabels(cases: readonly GoldCase[], final: ReadonlyMap<string, Labels>): GoldCase[] {
  return cases.map((c) => {
    const gold = final.get(c.id)!;
    if (!c.support) return { ...c, gold };
    const support = Object.fromEntries(Object.entries(c.support).filter(([f]) => gold[f as ReviewField] === c.gold[f as ReviewField]));
    return { ...c, gold, support };
  });
}
