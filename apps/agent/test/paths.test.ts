import { describe, expect, it } from 'vitest';
import { configFile, dataDir } from '../src/paths.js';

describe('paths.configFile', () => {
  it('uses the fixed per-OS location', () => {
    expect(configFile({ ProgramData: 'D:\\PD' }, 'win32')).toBe('D:\\PD\\Printhub Agent\\agent.json');
    expect(configFile({}, 'win32')).toBe('C:\\ProgramData\\Printhub Agent\\agent.json');
    expect(configFile({}, 'linux')).toBe('/etc/printhub-agent/agent.json');
    expect(configFile({}, 'darwin')).toBe('/Library/Application Support/Printhub Agent/agent.json');
  });

  it('PRINTHUB_AGENT_CONFIG overrides it', () => {
    expect(configFile({ PRINTHUB_AGENT_CONFIG: '/tmp/a.json' }, 'win32')).toBe('/tmp/a.json');
  });
});

describe('paths.dataDir', () => {
  it("is systemd's STATE_DIRECTORY when set (its first entry), else the config file's directory", () => {
    expect(dataDir('/etc/printhub-agent/agent.json', { STATE_DIRECTORY: '/var/lib/printhub-agent' })).toBe('/var/lib/printhub-agent');
    expect(dataDir('/etc/printhub-agent/agent.json', { STATE_DIRECTORY: '/var/lib/a:/var/lib/b' })).toBe('/var/lib/a');
    expect(dataDir('/etc/printhub-agent/agent.json', { STATE_DIRECTORY: '' })).toBe('/etc/printhub-agent');
    expect(dataDir('/etc/printhub-agent/agent.json', {})).toBe('/etc/printhub-agent');
  });
});
