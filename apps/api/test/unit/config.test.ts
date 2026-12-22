import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config';

const base = { DATABASE_URL: 'postgresql://u:secret-password@127.0.0.1:5442/cie' };

describe('loadConfig', () => {
  it('applies secure defaults', () => {
    const config = loadConfig(base);
    expect(config.demoLoginEnabled).toBe(false);
    expect(config.host).toBe('127.0.0.1');
    expect(config.llmProvider).toBe('mock');
    // M2 added the analysis-run limit and M3 the chat limit; every default is still asserted.
    expect(config.rateLimit).toEqual({ globalPerMin: 300, uploadsPerMin: 10, loginsPerMin: 20, analysisRunsPerMin: 10, chatPerMin: 20 });
    expect(config.llm).toEqual({ provider: 'mock', model: 'mock-rules-v1' });
  });

  it('refuses demo login in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', DEMO_LOGIN_ENABLED: 'true' })).toThrow(/DEMO_LOGIN_ENABLED/);
    // Everything else production requires, so that only the demo setting is under test.
    const complete = { ...base, NODE_ENV: 'production', DATABASE_URL: 'postgresql://app:x@db.internal/cie', WEB_ORIGINS: 'https://app.example.com', REDIS_URL: 'rediss://cache.internal:6379', INGEST_STORAGE_DIR: '/data' };
    expect(loadConfig(complete).demoLoginEnabled).toBe(false);
  });

  it('names invalid variables without echoing secret values', () => {
    let message = '';
    try {
      loadConfig({ DATABASE_URL: base.DATABASE_URL, API_PORT: 'not-a-port', LLM_PROVIDER: 'openai' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/API_PORT/);
    expect(message).toMatch(/LLM_PROVIDER/);
    expect(message).not.toContain('secret-password');
  });

  it('accepts a real provider only when fully configured, and never echoes its key', () => {
    let message = '';
    try {
      loadConfig({ ...base, LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-live-should-not-leak' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/OPENAI_MODEL/);
    expect(message).not.toContain('sk-live-should-not-leak');
    expect(loadConfig({ ...base, LLM_PROVIDER: 'bedrock', BEDROCK_REGION: 'us-east-1', BEDROCK_MODEL_ID: 'configured-id' }).llm).toEqual({ provider: 'bedrock', model: 'configured-id' });
  });

  it('requires DATABASE_URL and parses origins and limits', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    const config = loadConfig({ ...base, WEB_ORIGINS: ' http://a.test , http://b.test ', INGEST_MAX_ROWS: '50' });
    expect(config.webOrigins).toEqual(['http://a.test', 'http://b.test']);
    expect(config.ingest.maxRows).toBe(50);
  });
});

describe('production configuration', () => {
  const good = { NODE_ENV: 'production', DATABASE_URL: 'postgresql://app:x@db.internal/cie', WEB_ORIGINS: 'https://app.example.com', REDIS_URL: 'rediss://cache.internal:6379', INGEST_STORAGE_DIR: '/data/uploads' };
  it('starts with a complete, safe configuration, in password mode', () => {
    expect(loadConfig(good)).toMatchObject({ demoLoginEnabled: false, sessionPolicy: { allowDemo: false }, trustProxy: false });
  });
  it.each([
    ['plain http origin', { WEB_ORIGINS: 'https://app.example.com,http://app.example.com' }, /https/],
    ['no shared rate limit store', { REDIS_URL: undefined }, /REDIS_URL/],
    ['no shared storage', { INGEST_STORAGE_DIR: undefined }, /INGEST_STORAGE_DIR/],
    ['the development database password', { DATABASE_URL: 'postgresql://cie:cie_local_dev_only@db/cie' }, /development password/],
    ['demo login', { DEMO_LOGIN_ENABLED: 'true' }, /DEMO_LOGIN_ENABLED/],
  ])('refuses to start with %s, without printing the value', (_name, change, message) => {
    let text = '';
    try {
      loadConfig({ ...good, ...change });
    } catch (e) {
      text = (e as Error).message;
    }
    expect(text).toMatch(message);
    expect(text).not.toContain('cie_local_dev_only');
  });
  it('reads trusted proxies as hops or networks', () => {
    expect(loadConfig({ ...good, TRUST_PROXY: '2' }).trustProxy).toBe(2);
    expect(loadConfig({ ...good, TRUST_PROXY: '10.0.0.0/8, 127.0.0.1' }).trustProxy).toEqual(['10.0.0.0/8', '127.0.0.1']);
    expect(() => loadConfig({ ...good, TRUST_PROXY: 'everything' })).toThrow(/TRUST_PROXY/);
  });
});
