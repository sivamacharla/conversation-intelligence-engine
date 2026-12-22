/** Phase B: file names are stored redacted and truncated at a character boundary. */
import { describe, expect, it } from 'vitest';
import { sanitizeFileName } from '../src/ingestion-service';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('B-privacy: file names', () => {
  it('defect: truncation never splits an emoji or a ZWJ sequence', () => {
    for (let n = 250; n <= 256; n++) {
      for (const tail of ['\u{1F600}', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', 'e\u0301']) {
        const name = sanitizeFileName(`${'a'.repeat(n)}${tail}.jsonl`)!;
        expect(LONE_SURROGATE.test(name), `n=${n}`).toBe(false);
        expect([...name].length).toBeLessThanOrEqual(255);
      }
    }
  });

  it('identifiers in file names are masked; paths and control characters are dropped', () => {
    expect(sanitizeFileName('C:\\Users\\jordan\\calls 415-555-0134.jsonl')).toBe('calls [PHONE].jsonl');
    expect(sanitizeFileName('card 4111111111111111\u0007.csv')).toBe('card [CARD].csv');
    expect(sanitizeFileName('  ')).toBeNull();
  });
});
