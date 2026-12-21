import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, isSafeRequestId } from '../src/index';

function capture() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });
  return { lines, destination };
}

const fakeScrub = (s: string) => s.replace(/[\w.]+@example\.com/g, '[EMAIL]');

describe('createLogger', () => {
  it('censors credential headers and nested secrets', () => {
    const { lines, destination } = capture();
    const log = createLogger({ name: 'test', destination });
    log.info({ req: { headers: { authorization: 'Bearer abc123', cookie: 'cie_session=xyz' } }, cfg: { password: 'p' } }, 'request');
    const out = lines.join('');
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('xyz');
    expect(out).toContain('[REDACTED]');
  });

  it('passes messages, fields and error text through the scrubber', () => {
    const { lines, destination } = capture();
    const log = createLogger({ name: 'test', destination, scrub: fakeScrub });
    log.warn({ note: 'from jane.doe@example.com', nested: { list: ['a@example.com'] } }, 'contact %s', 'b@example.com');
    log.error({ err: new Error('failed for c@example.com') }, 'boom');
    const out = lines.join('');
    expect(out).not.toMatch(/@example\.com/);
    expect(out.match(/\[EMAIL\]/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it('keeps error details (type, message, stack) after scrubbing', () => {
    const { lines, destination } = capture();
    const log = createLogger({ name: 'test', destination, scrub: fakeScrub });
    log.error({ err: Object.assign(new TypeError('bad input'), { code: 'E_BAD' }), at: new Date(0) }, 'failed');
    const entry = JSON.parse(lines[0] ?? '{}') as { err: Record<string, string>; at: string };
    expect(entry.err.type).toBe('TypeError');
    expect(entry.err.message).toBe('bad input');
    expect(entry.err.code).toBe('E_BAD');
    expect(entry.err.stack).toContain('TypeError');
    expect(entry.at).toBe('1970-01-01T00:00:00.000Z');
  });
});

describe('isSafeRequestId', () => {
  it('accepts UUID-like IDs and rejects injection attempts', () => {
    expect(isSafeRequestId('3f2a9c1e-0b7d-4c55-9a1e-2b9f6c7d8e90')).toBe(true);
    expect(isSafeRequestId('short')).toBe(false);
    expect(isSafeRequestId('abc\n{"level":"fatal"}')).toBe(false);
    expect(isSafeRequestId(42)).toBe(false);
  });
});
