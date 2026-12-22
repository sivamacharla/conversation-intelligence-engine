import { PoisonEventError } from '@cie/db';
import type { Queue } from 'bullmq';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from '../../src/config';
import { publishEvent, redisConnection } from '../../src/queue';

const base = { DATABASE_URL: 'postgresql://u:db-secret@127.0.0.1:5442/cie' };

describe('worker configuration', () => {
  it('defaults to the mock provider and safe timings', () => {
    const c = loadWorkerConfig(base);
    expect(c.provider).toEqual({ provider: 'mock' });
    expect(c).toMatchObject({ REDIS_URL: 'redis://127.0.0.1:6390', QUEUE_PREFIX: 'cie', WORKER_CONCURRENCY: 2, TASK_LEASE_MS: 60_000, HEARTBEAT_MS: 15_000 });
  });

  it('refuses a heartbeat slower than half the lease, and names variables without values', () => {
    expect(() => loadWorkerConfig({ ...base, TASK_LEASE_MS: '10000', HEARTBEAT_MS: '6000' })).toThrow('HEARTBEAT_MS');
    let message = '';
    try {
      loadWorkerConfig({ DATABASE_URL: '', QUEUE_PREFIX: 'BAD PREFIX!', REDIS_URL: 'not a url' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL/);
    expect(message).toMatch(/QUEUE_PREFIX/);
    expect(message).not.toContain('BAD PREFIX!');
  });

  it('a real provider must be fully configured; the key never appears in errors', () => {
    expect(() => loadWorkerConfig({ ...base, LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-live-do-not-print' })).toThrow(/OPENAI_MODEL/);
    try {
      loadWorkerConfig({ ...base, LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-live-do-not-print' });
    } catch (e) {
      expect(String(e)).not.toContain('sk-live-do-not-print');
    }
  });
});

describe('queue helpers', () => {
  it('parses redis URLs, including credentials, database and TLS', () => {
    expect(redisConnection('redis://127.0.0.1:6390')).toEqual({ host: '127.0.0.1', port: 6390, maxRetriesPerRequest: null });
    expect(redisConnection('rediss://user:p%40ss@cache.internal/2')).toEqual({ host: 'cache.internal', port: 6379, username: 'user', password: 'p@ss', db: 2, tls: {}, maxRetriesPerRequest: null });
    expect(() => redisConnection('http://127.0.0.1:6379')).toThrow('redis://');
  });

  it('publishes only known topics with well-formed payloads, using the event id as the job id', async () => {
    const added: Array<{ name: string; data: unknown; opts: unknown }> = [];
    const queue = { add: (name: string, data: unknown, opts: unknown) => (added.push({ name, data, opts }), Promise.resolve()) } as unknown as Queue;
    const ids = { org: crypto.randomUUID(), task: crypto.randomUUID(), run: crypto.randomUUID(), event: crypto.randomUUID() };
    await publishEvent(queue, { id: ids.event, organizationId: ids.org, topic: 'agent_task.ready', payload: { taskId: ids.task, runId: ids.run } });
    expect(added).toEqual([{ name: 'task', data: { organizationId: ids.org, taskId: ids.task, runId: ids.run }, opts: { jobId: ids.event } }]);
    // This type is what makes the relay set an event aside instead of retrying it for ever.
    await expect(publishEvent(queue, { id: ids.event, organizationId: ids.org, topic: 'shell.exec', payload: {} })).rejects.toBeInstanceOf(PoisonEventError);
    await expect(publishEvent(queue, { id: ids.event, organizationId: ids.org, topic: 'agent_task.ready', payload: { taskId: 'x' } })).rejects.toBeInstanceOf(PoisonEventError);
    expect(added).toHaveLength(1);
  });
});
