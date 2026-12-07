import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, configWarnings, loadConfig } from '../src/config.js';

const key = randomBytes(32).toString('base64');

describe('loadConfig', () => {
  it('defaults the ffmpeg binary and reads PRINTHUB_FFMPEG', () => {
    expect(loadConfig({ PRINTHUB_SECRET_KEY: key }).ffmpeg).toBe('ffmpeg');
    expect(loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_FFMPEG: '/opt/ffmpeg' }).ffmpeg).toBe('/opt/ffmpeg');
  });

  it('requires PRINTHUB_SECRET_KEY', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/PRINTHUB_SECRET_KEY/);
  });

  it('rejects a key that is not 32 bytes', () => {
    const short = randomBytes(16).toString('base64');
    expect(() => loadConfig({ PRINTHUB_SECRET_KEY: short })).toThrow(/32 bytes/);
  });

  it('applies defaults', () => {
    const c = loadConfig({ PRINTHUB_SECRET_KEY: key });
    expect(c.dataDir).toBe('/data');
    expect(c.host).toBe('0.0.0.0');
    expect(c.port).toBe(8080);
    expect(c.simulators).toBe(false);
    expect(c.secureCookies).toBe('auto');
    expect(c.trustedProxies).toEqual([]);
    expect(c.secretKey.length).toBe(32);
    expect(c.go2rtcUrl).toBeNull();
  });

  it('reads PRINTHUB_GO2RTC_URL (optional, http(s) only)', () => {
    expect(loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_GO2RTC_URL: 'http://go2rtc:1984/' }).go2rtcUrl).toBe('http://go2rtc:1984');
    expect(loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_GO2RTC_URL: '' }).go2rtcUrl).toBeNull();
    expect(() => loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_GO2RTC_URL: 'go2rtc:1984' })).toThrow(/PRINTHUB_GO2RTC_URL/);
  });

  it('reads PRINTHUB_PUBLIC_URL (optional, http(s) only, no trailing slash)', () => {
    expect(loadConfig({ PRINTHUB_SECRET_KEY: key }).publicUrl).toBeNull();
    expect(loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_PUBLIC_URL: 'https://h.ts.net/' }).publicUrl).toBe('https://h.ts.net');
    expect(loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_PUBLIC_URL: '' }).publicUrl).toBeNull();
    expect(() => loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_PUBLIC_URL: 'ftp://h' })).toThrow(
      'PRINTHUB_PUBLIC_URL must be the address people open Printhub at, such as https://printhub.example.ts.net',
    );
    expect(() => loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_PUBLIC_URL: 'https://h/?a=1' })).toThrow(/PRINTHUB_PUBLIC_URL/);
  });

  it('reads overrides', () => {
    const c = loadConfig({
      PRINTHUB_SECRET_KEY: key,
      PRINTHUB_DATA_DIR: '/x',
      PRINTHUB_HOST: '127.0.0.1',
      PRINTHUB_PORT: '9000',
      PRINTHUB_SIMULATORS: 'true',
      PRINTHUB_SECURE_COOKIES: 'true',
    });
    expect(c).toMatchObject({ dataDir: '/x', host: '127.0.0.1', port: 9000, simulators: true, secureCookies: true });
  });

  it('reads PRINTHUB_SECURE_COOKIES as true, false or auto (default auto)', () => {
    const sc = (v?: string) =>
      loadConfig(v === undefined ? { PRINTHUB_SECRET_KEY: key } : { PRINTHUB_SECRET_KEY: key, PRINTHUB_SECURE_COOKIES: v }).secureCookies;
    expect(sc()).toBe('auto');
    expect(sc('auto')).toBe('auto');
    expect(sc('true')).toBe(true);
    expect(sc('false')).toBe(false);
    expect(() => sc('yes')).toThrow(/PRINTHUB_SECURE_COOKIES/);
  });

  it('reads PRINTHUB_TRUSTED_PROXIES as a list of IPs and CIDR ranges', () => {
    const tp = (v: string) => loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_TRUSTED_PROXIES: v }).trustedProxies;
    expect(tp('')).toEqual([]);
    expect(tp('  ')).toEqual([]);
    expect(tp('172.18.0.5')).toEqual(['172.18.0.5']);
    expect(tp(' 172.18.0.0/16, 10.0.0.1 ,fd00::/8,::1,')).toEqual(['172.18.0.0/16', '10.0.0.1', 'fd00::/8', '::1']);
  });

  it('refuses a bad PRINTHUB_TRUSTED_PROXIES entry by name, without echoing other settings', () => {
    const sentinel = 'https://sentinel-value.example';
    for (const bad of ['traefik', '10.0.0.1/33', '10.0.0/8', 'fd00::/129', '10.0.0.1/', '/8', '10.0.0.1/abc', '0.0.0.0/0', '::/0', 'fe80::1%eth0']) {
      const run = () => loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_PUBLIC_URL: sentinel, PRINTHUB_TRUSTED_PROXIES: bad });
      expect(run).toThrow(ConfigError);
      expect(run).toThrow(/PRINTHUB_TRUSTED_PROXIES/);
      expect(run).not.toThrow(/sentinel-value/);
    }
  });

  it('accepts only PRINTHUB_TRUSTED_PROXIES entries Fastify accepts', async () => {
    const { default: Fastify } = await import('fastify');
    const entries = loadConfig({
      PRINTHUB_SECRET_KEY: key,
      PRINTHUB_TRUSTED_PROXIES: '172.18.0.5,10.0.0.0/8,1.0.0.0/1,fd00::/8,::1,::ffff:172.18.0.5,2001:db8::/32',
    }).trustedProxies;
    const app = Fastify({ trustProxy: entries });
    await app.close();
  });

  it('warns about very broad PRINTHUB_TRUSTED_PROXIES ranges', () => {
    const warn = (v: string) => configWarnings(loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_TRUSTED_PROXIES: v }));
    expect(warn('172.18.0.5,172.16.0.0/12,2001:db8::/32')).toEqual([]);
    expect(warn('1.0.0.0/1')).toEqual([expect.stringMatching(/PRINTHUB_TRUSTED_PROXIES.*1\.0\.0\.0\/1/)]);
    expect(warn('10.0.0.0/8')).toHaveLength(1);
    expect(warn('2000::/3')).toHaveLength(1);
    expect(warn('2001:db8::/24')).toHaveLength(1);
  });

  it('does not warn about the ranges Cloudflare publishes', () => {
    // The widest of Cloudflare's published ranges at the time of writing, plus a proxy address.
    const cloudflare =
      '172.30.0.2,173.245.48.0/20,103.21.244.0/22,104.16.0.0/13,104.24.0.0/14,172.64.0.0/13,131.0.72.0/22,' +
      '2400:cb00::/32,2606:4700::/32,2a06:98c0::/29,2c0f:f248::/32';
    expect(configWarnings(loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_TRUSTED_PROXIES: cloudflare }))).toEqual([]);
  });

  it('rejects an invalid port', () => {
    expect(() => loadConfig({ PRINTHUB_SECRET_KEY: key, PRINTHUB_PORT: 'abc' })).toThrow(ConfigError);
  });
});
