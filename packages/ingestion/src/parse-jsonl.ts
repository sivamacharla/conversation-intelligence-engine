import type { IngestionLimits } from './limits';
import { splitLines } from './lines';
import type { ParsedRow } from './types';

export async function* parseJsonl(source: AsyncIterable<Buffer>, limits: IngestionLimits): AsyncGenerator<ParsedRow> {
  for await (const line of splitLines(source, limits.maxLineBytes)) {
    const rowNumber = line.lineNumber;
    if ('error' in line) {
      yield line.error === 'line_too_long'
        ? { kind: 'rejection', rejection: { rowNumber, externalId: null, code: 'line_too_long', field: null, message: `line exceeds ${limits.maxLineBytes} bytes` } }
        : { kind: 'rejection', rejection: { rowNumber, externalId: null, code: 'malformed_json', field: null, message: 'line is not valid UTF-8' } };
      continue;
    }
    const text = line.text.trim();
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // The parser's message can quote the input, so it is not passed on.
      yield { kind: 'rejection', rejection: { rowNumber, externalId: null, code: 'malformed_json', field: null, message: 'line is not valid JSON' } };
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      yield { kind: 'rejection', rejection: { rowNumber, externalId: null, code: 'not_an_object', field: null, message: 'each line must be a JSON object' } };
      continue;
    }
    yield { kind: 'record', raw: { rowNumber, fields: parsed as Record<string, unknown> } };
  }
}
