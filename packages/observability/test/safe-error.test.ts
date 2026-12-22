import { describe, expect, it } from 'vitest';
import { sqlStateOf, toSafeErrorLog, toSafeLogMessage } from '../src/safe-error';

class PrismaClientValidationError extends Error {}
class PrismaClientKnownRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

describe('toSafeErrorLog (D4)', () => {
  it('keeps type, code and stack frames but never the message', () => {
    const error = new PrismaClientValidationError(
      'Invalid `tx.transcriptSegment.createMany()` invocation:\n data: [{ text: "my card is 4111 1111 1111 1111", externalId: "conv-77" }]',
    );
    const safe = toSafeErrorLog(error);
    const text = JSON.stringify(safe);
    expect(safe.type).toBe('PrismaClientValidationError');
    expect(safe.frames?.length).toBeGreaterThan(0);
    expect(text).not.toContain('4111');
    expect(text).not.toContain('conv-77');
    expect(text).not.toContain('invocation');
  });

  it('reports an allowlisted SQLSTATE and a machine code, but nothing else from the text', () => {
    const error = new PrismaClientKnownRequestError('Transaction failed: deadlock detected (40P01). Row: my code ABCDE', 'P2034');
    const safe = toSafeErrorLog(error);
    expect(safe).toMatchObject({ type: 'PrismaClientKnownRequestError', code: 'P2034', sqlState: '40P01' });
    expect(JSON.stringify(safe)).not.toContain('ABCDE');
  });

  it('ignores codes that are not identifiers and follows the cause chain', () => {
    const inner = Object.assign(new Error('secret inner text'), { code: 'ECONNRESET' });
    const outer = Object.assign(new Error('outer secret', { cause: inner }), { code: 'has spaces and data' });
    const safe = toSafeErrorLog(outer);
    expect(safe.code).toBeUndefined();
    expect(safe.cause).toMatchObject({ type: 'Error', code: 'ECONNRESET' });
    expect(JSON.stringify(safe)).not.toContain('secret');
  });

  it('describes non-errors by type only', () => {
    expect(toSafeErrorLog('a string with 415-555-0134')).toEqual({ type: 'string' });
    expect(toSafeErrorLog(null)).toEqual({ type: 'null' });
  });
});

describe('toSafeLogMessage (D4)', () => {
  // Review N10: free text is never logged, not even "plain" one-line messages, so this test now
  // checks the fixed categories instead of the earlier keep-plain-text behaviour.
  it('reduces every message to a fixed category, never its text', () => {
    expect(toSafeLogMessage('Connection pool timeout reached')).toBe('pool_timeout');
    expect(toSafeLogMessage('Failing row contains (abc, my phone 415)')).toBe('other');
    expect(toSafeLogMessage('Invalid `prisma.x()` invocation')).toBe('query_error');
    expect(toSafeLogMessage('Key "external_id"=x')).toBe('other');
    expect(toSafeLogMessage('first line\nsecond line with data')).toBe('other');
    for (const message of ['Failing row contains (abc, my phone 415)', 'user jordan lee could not connect']) {
      expect(toSafeLogMessage(message)).not.toMatch(/415|jordan|abc/);
    }
  });

  it('extracts only allowlisted SQLSTATE codes', () => {
    expect(sqlStateOf('ERROR: deadlock detected, code 40P01')).toBe('40P01');
    expect(sqlStateOf('customer said 12345 and ZZZZZ')).toBeUndefined();
  });
});
