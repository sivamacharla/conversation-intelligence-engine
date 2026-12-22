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
    expect(loadConfig({ ...base, NODE_ENV: 'production' }).demoLoginEnabled).toBe(false);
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
