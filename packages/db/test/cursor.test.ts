import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, TimeIdCursor } from '../src/cursor';
import { previewOf } from '../src/ingestion-sink';
import { sanitizeFileName } from '../src/ingestion-service';

describe('cursor', () => {
  it('round-trips a keyset position', () => {
    const value = { t: '2026-01-05T10:00:00.000Z', id: '3f2a9c1e-0b7d-4c55-9a1e-2b9f6c7d8e90' };
    expect(decodeCursor(encodeCursor(value), TimeIdCursor)).toEqual(value);
  });

  it('returns null for tampered or malformed cursors', () => {
    expect(decodeCursor('%%%', TimeIdCursor)).toBeNull();
    expect(decodeCursor(encodeCursor({ t: 'yesterday', id: 'x' }), TimeIdCursor)).toBeNull();
    expect(decodeCursor(Buffer.from('{"t":').toString('base64url'), TimeIdCursor)).toBeNull();
  });
});

describe('previewOf', () => {
  it('collapses whitespace and never splits a surrogate pair', () => {
    const text = `${'a'.repeat(199)}😀tail`;
    const preview = previewOf(text);
    expect(Array.from(preview)).toHaveLength(200);
    expect(preview.endsWith('😀')).toBe(true);
    expect(previewOf('line one\nline  two')).toBe('line one line two');
  });
});

describe('sanitizeFileName', () => {
  it('keeps only a redacted base name', () => {
    expect(sanitizeFileName('C:\\Users\\someone\\calls.csv')).toBe('calls.csv');
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('calls for pat@example.com.csv')).toBe('calls for [EMAIL]');
    expect(sanitizeFileName('  ')).toBeNull();
    expect(sanitizeFileName(null)).toBeNull();
  });
});
