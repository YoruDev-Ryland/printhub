import { describe, expect, it } from 'vitest';
import { DiscordBodySchema, NtfyBodySchema, PrefsBodySchema } from '../src/index.js';

const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.error?.issues.map((i) => i.message) ?? [];

describe('PrefsBodySchema', () => {
  it('rejects approval requests for everyone', () => {
    const r = PrefsBodySchema.safeParse({ approval: 'mine' });
    expect(r.success).toBe(false);
    expect(messages(r)).toContain('Approval requests can only be off or for printers you own');
  });
  it('accepts partial bodies', () => {
    expect(PrefsBodySchema.safeParse({ finished: 'all' }).success).toBe(true);
    expect(PrefsBodySchema.safeParse({ approval: 'owned' }).success).toBe(true);
  });
});

describe('NtfyBodySchema', () => {
  const ok = { server: 'https://ntfy.sh', topic: 'abc', enabled: true };
  it('rejects bad servers', () => {
    for (const server of ['ftp://x', 'https://u:p@x', 'https://x/?a=1', 'https://x/#f']) {
      const r = NtfyBodySchema.safeParse({ ...ok, server });
      expect(r.success, server).toBe(false);
      expect(messages(r)).toContain("Enter the ntfy server's address, such as https://ntfy.sh");
    }
  });
  it('rejects a bad topic', () => {
    const r = NtfyBodySchema.safeParse({ ...ok, topic: 'a b' });
    expect(messages(r)).toContain('Topics use letters, numbers, - and _ (up to 64)');
  });
  it('accepts valid settings', () => {
    expect(NtfyBodySchema.safeParse({ ...ok, server: 'https://ntfy.example.com/' }).success).toBe(true);
    expect(NtfyBodySchema.safeParse({ server: 'http://ntfy.lan:8080', topic: 'printhub_alerts-1', enabled: false, token: null }).success).toBe(true);
  });
});

describe('DiscordBodySchema', () => {
  it('accepts webhook URLs', () => {
    for (const url of [
      'https://discord.com/api/webhooks/123/abc-DEF_9',
      'https://canary.discord.com/api/v10/webhooks/1/x',
      'https://discordapp.com/api/webhooks/1/x',
    ]) {
      expect(DiscordBodySchema.safeParse({ url }).success, url).toBe(true);
    }
  });
  it('rejects other URLs', () => {
    for (const url of ['https://evil.com/api/webhooks/1/x', 'http://discord.com/api/webhooks/1/x', 'https://discord.com/api/webhooks/1/x?wait=true']) {
      const r = DiscordBodySchema.safeParse({ url });
      expect(r.success, url).toBe(false);
      expect(messages(r)).toContain("That isn't a Discord webhook URL");
    }
  });
  it('dedupes kinds', () => {
    expect(DiscordBodySchema.parse({ kinds: ['failed', 'failed', 'bed'] }).kinds).toEqual(['failed', 'bed']);
  });
});
