/**
 * Marks invalid UTF-8 instead of silently decoding it to U+FFFD (D15). Each invalid byte becomes the
 * noncharacter U+FDEF, which never occurs in valid input text (normalizeText removes it), so a parser
 * can reject exactly the rows that contained invalid bytes.
 */
export const INVALID_UTF8_MARK = '\uFDEF';
const MARK_BYTES = Buffer.from(INVALID_UTF8_MARK, 'utf8');
const strict = new TextDecoder('utf-8', { fatal: true });

/** Length of the valid sequence starting at `i`, 0 if invalid, or -1 if it is cut off by the end of `buf`. */
function sequenceLength(buf: Buffer, i: number): number {
  const b0 = buf[i]!;
  if (b0 < 0x80) return 1;
  let need: number;
  let lo = 0x80;
  let hi = 0xbf;
  if (b0 >= 0xc2 && b0 <= 0xdf) need = 1;
  else if (b0 >= 0xe0 && b0 <= 0xef) {
    need = 2;
    if (b0 === 0xe0) lo = 0xa0;
    if (b0 === 0xed) hi = 0x9f; // no UTF-16 surrogates
  } else if (b0 >= 0xf0 && b0 <= 0xf4) {
    need = 3;
    if (b0 === 0xf0) lo = 0x90;
    if (b0 === 0xf4) hi = 0x8f;
  } else return 0;
  for (let k = 1; k <= need; k++) {
    if (i + k >= buf.length) return -1;
    const b = buf[i + k]!;
    if (b < (k === 1 ? lo : 0x80) || b > (k === 1 ? hi : 0xbf)) return 0;
  }
  return need + 1;
}

function repair(buf: Buffer, final: boolean): { out: Buffer; carry: Buffer } {
  const parts: Buffer[] = [];
  let start = 0;
  let i = 0;
  while (i < buf.length) {
    const len = sequenceLength(buf, i);
    if (len > 0) {
      i += len;
      continue;
    }
    if (len === -1 && !final) {
      if (i > start) parts.push(buf.subarray(start, i));
      return { out: Buffer.concat(parts), carry: buf.subarray(i) };
    }
    if (i > start) parts.push(buf.subarray(start, i));
    parts.push(MARK_BYTES);
    i += 1;
    start = i;
  }
  if (i > start) parts.push(buf.subarray(start, i));
  return { out: Buffer.concat(parts), carry: Buffer.alloc(0) };
}

/** Passes valid UTF-8 through unchanged (fast path) and replaces each invalid byte with U+FDEF. */
export async function* markInvalidUtf8(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let carry: Buffer = Buffer.alloc(0);
  for await (const chunk of source) {
    const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    // Hold back a sequence that may continue in the next chunk.
    let cut = buf.length;
    for (let back = 1; back <= 3 && back <= buf.length; back++) {
      const b = buf[buf.length - back]!;
      if (b >= 0xc0) {
        const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
        if (back < need) cut = buf.length - back;
        break;
      }
      if (b < 0x80) break;
    }
    const head = buf.subarray(0, cut);
    carry = buf.subarray(cut);
    try {
      strict.decode(head);
      if (head.length) yield head;
    } catch {
      const { out, carry: rest } = repair(head, false);
      if (out.length) yield out;
      carry = Buffer.concat([rest, carry]);
    }
  }
  if (carry.length) {
    const { out } = repair(carry, true);
    if (out.length) yield out;
  }
}
