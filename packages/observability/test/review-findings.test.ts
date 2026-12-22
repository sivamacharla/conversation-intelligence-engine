/** Review findings N09-N10 (log safety). Written against ad04d48 before the fixes. */
import { describe, expect, it } from 'vitest';
import { toSafeErrorLog, toSafeLogMessage } from '../src/safe-error';

describe('N09 stack-frame injection through the error message', () => {
  it('message lines that look like stack frames are not logged as frames', () => {
    const error = new Error('boom\n    at secret card 4111 1111 1111 1111 (C:\\data\\jordan-lee.ts:1:1)\n    at Customer said my SSN is 123-45-6789');
    const safe = toSafeErrorLog(error);
    const text = JSON.stringify(safe);
    expect(text).not.toContain('4111');
    expect(text).not.toContain('123-45-6789');
    expect(text).not.toContain('jordan');
    expect(text).not.toContain('Customer said');
    expect(safe.frames?.length).toBeGreaterThan(0);
  });

  it('a stack that does not start with the error header is not trusted at all', () => {
    const error = new Error('x');
    error.stack = 'Error: x\n    at transcript text here (file.ts:1:1)';
    error.message = 'changed after capture';
    expect(toSafeErrorLog(error).frames).toBeUndefined();
  });
});

describe('N10 driver messages are never logged as free text', () => {
  it.each([
    'connection refused for user alice smith',
    'Timed out fetching a new connection from the connection pool',
    'Error in PostgreSQL connection: Error kind Closed',
  ])('"%s" becomes an allowlisted category', (message) => {
    const logged = toSafeLogMessage(message);
    expect(['connection_error', 'pool_timeout', 'engine_error', 'query_error', 'other']).toContain(logged);
  });
});
