import { describe, expect, it } from 'vitest';
import { AgentConfigError, configFromEnv } from '../src/config.js';

const KEY = `pha_${'a'.repeat(43)}`;

describe('configFromEnv', () => {
  it('is null when neither variable is set', () => {
    expect(configFromEnv({})).toBeNull();
    expect(configFromEnv({ PRINTHUB_HUB_URL: '  ', PRINTHUB_AGENT_KEY: '' })).toBeNull();
  });

  it('reads the hub address and the key', () => {
    expect(configFromEnv({ PRINTHUB_HUB_URL: ' https://hub.example ', PRINTHUB_AGENT_KEY: `${KEY}\n` })).toEqual({
      hubUrl: 'https://hub.example',
      agentKey: KEY,
    });
  });

  it('needs both', () => {
    expect(() => configFromEnv({ PRINTHUB_HUB_URL: 'https://hub.example' })).toThrow(/PRINTHUB_AGENT_KEY is not/);
    expect(() => configFromEnv({ PRINTHUB_AGENT_KEY: KEY })).toThrow(/PRINTHUB_HUB_URL is not/);
  });

  it('names the variable that is wrong, never its value', () => {
    const bad = 'pha_not-a-real-key';
    let message = '';
    try {
      configFromEnv({ PRINTHUB_HUB_URL: 'ftp://hub.example', PRINTHUB_AGENT_KEY: bad });
    } catch (err) {
      expect(err).toBeInstanceOf(AgentConfigError);
      message = (err as Error).message;
    }
    expect(message).toContain('PRINTHUB_HUB_URL');
    expect(message).toContain('PRINTHUB_AGENT_KEY');
    expect(message).not.toContain(bad);
    expect(message).not.toContain('ftp://');
  });
});
