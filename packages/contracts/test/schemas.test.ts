import { describe, expect, it } from 'vitest';
import { hasPermission } from '../src/auth';
import { PageQuery } from '../src/common';
import { ConversationListQuery } from '../src/conversations';

describe('PageQuery', () => {
  it('defaults and bounds the page size', () => {
    expect(PageQuery.parse({}).limit).toBe(25);
    expect(PageQuery.parse({ limit: '100' }).limit).toBe(100);
    expect(PageQuery.safeParse({ limit: '101' }).success).toBe(false);
    expect(PageQuery.safeParse({ limit: '0' }).success).toBe(false);
  });
});

describe('ConversationListQuery', () => {
  it('rejects non-ISO dates and one-character searches', () => {
    expect(ConversationListQuery.safeParse({ from: 'yesterday' }).success).toBe(false);
    expect(ConversationListQuery.safeParse({ q: 'a' }).success).toBe(false);
    expect(ConversationListQuery.safeParse({ from: '2026-01-01T00:00:00Z', q: 'refund' }).success).toBe(true);
  });

  it('rejects a malformed batch id', () => {
    expect(ConversationListQuery.safeParse({ batchId: 'not-a-uuid' }).success).toBe(false);
  });
});

describe('permissions', () => {
  it('lets only admins and analysts create ingestion batches', () => {
    expect(hasPermission('admin', 'ingestion:create')).toBe(true);
    expect(hasPermission('analyst', 'ingestion:create')).toBe(true);
    expect(hasPermission('approver', 'ingestion:create')).toBe(false);
    expect(hasPermission('viewer', 'ingestion:create')).toBe(false);
    expect(hasPermission('viewer', 'conversation:read')).toBe(true);
  });
});
