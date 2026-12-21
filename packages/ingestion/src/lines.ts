export type Line = { lineNumber: number; text: string } | { lineNumber: number; error: 'line_too_long' | 'invalid_utf8' };

/**
 * Splits a byte stream into UTF-8 lines without ever buffering more than `maxLineBytes` for one
 * line. An over-long line is reported (and skipped) instead of being held in memory.
 */
export async function* splitLines(source: AsyncIterable<Buffer>, maxLineBytes: number): AsyncGenerator<Line> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: Buffer[] = [];
  let size = 0;
  let overflow = false;
  let lineNumber = 0;

  const finish = (last: Buffer): Line => {
    lineNumber++;
    if (overflow || size + last.length > maxLineBytes) return { lineNumber, error: 'line_too_long' };
    let buf = parts.length ? Buffer.concat([...parts, last]) : last;
    if (buf.length && buf[buf.length - 1] === 0x0d) buf = buf.subarray(0, buf.length - 1);
    try {
      let text = decoder.decode(buf);
      if (lineNumber === 1) text = text.replace(/^\uFEFF/, '');
      return { lineNumber, text };
    } catch {
      return { lineNumber, error: 'invalid_utf8' };
    }
  };

  for await (const chunk of source) {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl === -1) {
        const piece = chunk.subarray(start);
        if (!overflow) {
          if (size + piece.length > maxLineBytes) {
            overflow = true;
            parts = [];
            size = 0;
          } else if (piece.length) {
            parts.push(piece);
            size += piece.length;
          }
        }
        break;
      }
      yield finish(chunk.subarray(start, nl));
      parts = [];
      size = 0;
      overflow = false;
      start = nl + 1;
    }
  }
  if (overflow || size > 0) yield finish(Buffer.alloc(0));
}
