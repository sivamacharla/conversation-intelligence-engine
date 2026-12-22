/**
 * Property-based tests and fuzzing (fast-check). Each property runs CIE_FUZZ_RUNS cases (default
 * 200); a failure prints the seed and the shrunk counterexample, which reproduce it exactly.
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  IngestionFileError,
  ingestStream,
  luhnValid,
  maskAcrossTurns,
  redactWithSpans,
  REDACTION_TYPES,
  type IngestionSink,
  type NormalizedConversation,
  type RedactedTurn,
  type RowRejection,
} from '../src';

const RUNS = Number(process.env.CIE_FUZZ_RUNS ?? 200);
const params = { numRuns: RUNS };

/** A Luhn-valid 16-digit number: 15 random digits and the check digit. */
const card = fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 15, maxLength: 15 }).map((body) => {
  const digits = [...body];
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    let d = digits[14 - i]!;
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  digits.push((10 - (sum % 10)) % 10);
  return digits.join('');
});

/** Formats digits in groups with one separator style, as people type them. */
const SEPARATORS = [' ', '-', '.', '', '  ', ' - '] as const;
const GROUPINGS = [[4, 4, 4, 4], [4, 6, 6], [16]] as const;
function format(digits: string, sep: string, groups: readonly number[]): string {
  const parts: string[] = [];
  let at = 0;
  for (const g of groups) {
    parts.push(digits.slice(at, at + g));
    at += g;
  }
  return parts.join(sep);
}

const words = fc.array(fc.constantFrom('my', 'card', 'is', 'number', 'please', 'charge', 'it', 'thanks', 'ok', 'the'), { maxLength: 6 }).map((w) => w.join(' '));

const digitsOf = (s: string) => s.replace(/\D/g, '');

describe('property: redaction', () => {
  it('a Luhn-valid card number in any common format never survives', async () => {
    let cases = 0;
    await fc.assert(
      fc.property(card, fc.constantFrom(...SEPARATORS), fc.constantFrom(...GROUPINGS), words, words, (number, sep, groups, before, after) => {
        cases++;
        expect(luhnValid(number)).toBe(true);
        const out = redactWithSpans(`${before} ${format(number, sep, groups)} ${after}`).text;
        expect(digitsOf(out)).not.toContain(number);
      }),
      params,
    );
    expect(cases).toBe(RUNS);
  });

  it('a formatted SSN never survives', async () => {
    const ssn = fc.tuple(fc.integer({ min: 1, max: 665 }), fc.integer({ min: 1, max: 99 }), fc.integer({ min: 1, max: 9999 })).map(([a, g, s]) => [String(a).padStart(3, '0'), String(g).padStart(2, '0'), String(s).padStart(4, '0')]);
    await fc.assert(
      fc.property(ssn, fc.constantFrom('-', ' ', ' - '), words, ([a, g, s], sep, ctx) => {
        const out = redactWithSpans(`${ctx} ssn ${a}${sep}${g}${sep}${s} ${ctx}`).text;
        expect(digitsOf(out)).not.toContain(`${a}${g}${s}`);
      }),
      params,
    );
  });

  it('an email address never survives', async () => {
    const local = fc.stringMatching(/^[a-z][a-z0-9._%+-]{0,20}[a-z0-9]$/);
    const domain = fc.stringMatching(/^[a-z][a-z0-9-]{0,15}[a-z0-9]$/);
    await fc.assert(
      fc.property(local, domain, fc.constantFrom('com', 'org', 'example', 'co.uk'), words, (l, d, tld, ctx) => {
        const email = `${l}@${d}.${tld}`;
        const out = redactWithSpans(`${ctx} ${email} ${ctx}`).text;
        expect(out).not.toContain(email);
        expect(out).not.toContain(`@${d}.${tld}`);
      }),
      params,
    );
  });

  it('on arbitrary text: never throws, spans are sorted, disjoint, in bounds and read [TYPE]; redaction is idempotent', async () => {
    const text = fc.oneof(fc.string({ unit: 'binary', maxLength: 400 }), fc.string({ unit: fc.constantFrom(...'0123456789 -.@abc\n٣𝟕'.split('')), maxLength: 120 }).map((s) => s));
    await fc.assert(
      fc.property(text, (input) => {
        const once = redactWithSpans(input);
        let last = -1;
        for (const s of once.spans) {
          expect(REDACTION_TYPES).toContain(s.type);
          expect(s.start).toBeGreaterThanOrEqual(last);
          expect(s.end).toBeLessThanOrEqual(once.text.length);
          expect(once.text.slice(s.start, s.end)).toBe(`[${s.type}]`);
          last = s.end;
        }
        expect(redactWithSpans(once.text).text).toBe(once.text);
      }),
      params,
    );
  });
});

describe('property: cross-turn masking', () => {
  it('a card number dictated across consecutive turns of one speaker never survives', async () => {
    await fc.assert(
      fc.property(card, fc.integer({ min: 2, max: 4 }), (number, pieces) => {
        const size = Math.ceil(number.length / pieces);
        const chunks = Array.from({ length: pieces }, (_, i) => number.slice(i * size, (i + 1) * size)).filter(Boolean);
        const turns: RedactedTurn[] = chunks.map((c) => {
          const r = redactWithSpans(c);
          return { speaker: 'customer', text: r.text, spans: r.spans, counts: r.counts };
        });
        maskAcrossTurns(turns);
        expect(digitsOf(turns.map((t) => t.text).join(''))).not.toContain(number);
      }),
      params,
    );
  });
});

class CollectingSink implements IngestionSink {
  readonly stored = new Map<string, NormalizedConversation>();
  readonly rejections: RowRejection[] = [];
  persistChunk(records: NormalizedConversation[]) {
    const inserted: string[] = [];
    let duplicates = 0;
    for (const r of records) {
      if (this.stored.has(r.externalId)) duplicates++;
      else {
        this.stored.set(r.externalId, r);
        inserted.push(r.externalId);
      }
    }
    return Promise.resolve({ insertedExternalIds: inserted, duplicates, conflicts: [] });
  }
  recordRejections(rejections: RowRejection[]) {
    this.rejections.push(...rejections);
    return Promise.resolve();
  }
}

async function ingest(bytes: Uint8Array | string, fileName: string) {
  const sink = new CollectingSink();
  async function* source() {
    yield typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  }
  return { sink, summary: await ingestStream({ source: source(), fileName, limits: { ...DEFAULT_LIMITS, maxRows: 500 }, sink }) };
}

/** Either a summary whose counts add up, or a file-level IngestionFileError. Nothing else. */
async function wellBehaved(bytes: Uint8Array | string, fileName: string) {
  try {
    const { sink, summary } = await ingest(bytes, fileName);
    expect(summary.accepted + summary.duplicates + summary.rejected).toBe(summary.totalRows);
    expect(summary.accepted).toBe(sink.stored.size);
    expect(sink.rejections.length).toBe(summary.rejected);
    for (const c of sink.stored.values()) {
      for (const s of c.segments) expect(c.transcriptText.slice(s.charStart, s.charEnd)).toBe(s.text);
    }
  } catch (error) {
    expect(error).toBeInstanceOf(IngestionFileError);
  }
}

describe('fuzz: ingestion parsers', () => {
  it('random bytes as .csv and .jsonl', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 2_000 }), fc.constantFrom('x.csv', 'x.jsonl'), (bytes, name) => wellBehaved(bytes, name)),
      params,
    );
  });

  it('structured JSONL with random field values and types', async () => {
    const value = fc.oneof(fc.string({ maxLength: 40 }), fc.integer(), fc.boolean(), fc.constant(null), fc.array(fc.string({ maxLength: 10 }), { maxLength: 3 }), fc.dictionary(fc.string({ maxLength: 5 }), fc.string({ maxLength: 5 }), { maxKeys: 2 }));
    const row = fc.record(
      {
        external_id: fc.oneof(fc.stringMatching(/^[a-z0-9-]{1,20}$/), value),
        started_at: fc.oneof(fc.constant('2026-10-01T10:00:00Z'), fc.constant('2026-13-40T99:00:00'), value),
        timezone: fc.oneof(fc.constant('America/New_York'), fc.constant('Mars/Olympus'), value),
        transcript: fc.oneof(fc.string({ maxLength: 300 }).map((s) => `Agent: ${s}\nCustomer: ${s}`), value),
        segments: fc.array(fc.record({ speaker: fc.oneof(fc.constantFrom('agent', 'customer', 'Speaker 1'), value), text: fc.oneof(fc.string({ maxLength: 80 }), value) }, { requiredKeys: [] }), { maxLength: 4 }),
        product: value,
      },
      { requiredKeys: [] },
    );
    await fc.assert(
      fc.asyncProperty(fc.array(row, { maxLength: 20 }), (rows) => wellBehaved(rows.map((r) => JSON.stringify(r)).join('\n'), 'x.jsonl')),
      params,
    );
  });

  it('CSV built from awkward cells: quotes, commas, newlines, BOMs and control characters', async () => {
    const cell = fc.string({ unit: fc.constantFrom('a', 'b', ',', '"', '\n', '\r', ' ', '\uFEFF', '\u0000', 'é', '😀', '1', '-'), maxLength: 30 });
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(cell, cell, cell), { maxLength: 15 }), fc.boolean(), (rows, quote) => {
        const q = (c: string) => (quote ? `"${c.replace(/"/g, '""')}"` : c);
        const csv = ['external_id,started_at,transcript', ...rows.map(([a, b, c]) => `${q(a)},${q(b || '2026-10-01T10:00:00Z')},${q(`Agent: ${c}`)}`)].join('\n');
        return wellBehaved(csv, 'x.csv');
      }),
      params,
    );
  });
});
