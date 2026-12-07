import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../src/config.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
const PROXY = '172.18.0.5';
const forwarded = {
  host: 'printhub:8080',
  'x-forwarded-for': '203.0.113.7',
  'x-forwarded-proto': 'https',
  'x-forwarded-host': 'printhub.example.com',
};

let app: FastifyInstance;

afterEach(async () => {
  await app?.close();
});

async function start(overrides: Partial<Config> = {}) {
  ({ app } = await testApp(overrides));
  app.get('/peer', async (req) => ({ ip: req.ip, protocol: req.protocol, host: req.host }));
}

const peer = (remoteAddress: string, headers: Record<string, string> = forwarded) =>
  app.inject({ url: '/peer', remoteAddress, headers }).then((r) => r.json());

describe('trusted proxies', () => {
  it('takes the client address, protocol and host from X-Forwarded-* sent by a trusted proxy', async () => {
    await start({ trustedProxies: [PROXY] });
    expect(await peer(PROXY)).toEqual({ ip: '203.0.113.7', protocol: 'https', host: 'printhub.example.com' });
  });

  it('accepts a CIDR range', async () => {
    await start({ trustedProxies: ['172.18.0.0/16'] });
    expect(await peer(PROXY)).toMatchObject({ ip: '203.0.113.7', protocol: 'https' });
  });

  it('ignores X-Forwarded-* from a peer that is not trusted', async () => {
    await start({ trustedProxies: [PROXY] });
    expect(await peer('172.18.0.1')).toEqual({ ip: '172.18.0.1', protocol: 'http', host: 'printhub:8080' });
  });

  it('trusts nobody by default', async () => {
    await start();
    expect(await peer(PROXY)).toEqual({ ip: PROXY, protocol: 'http', host: 'printhub:8080' });
  });

  it('skips trusted hops in X-Forwarded-For and stops at the first untrusted one', async () => {
    await start({ trustedProxies: [PROXY, '198.51.100.0/24'] });
    // spoofed by the client, then the real client added by the CDN, then the CDN edge added by the proxy
    const res = await peer(PROXY, { ...forwarded, 'x-forwarded-for': '1.1.1.1, 203.0.113.7, 198.51.100.20' });
    expect(res.ip).toBe('203.0.113.7');
  });
});

async function loginVia(remoteAddress: string, headers: Record<string, string>) {
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress,
    headers,
    payload: { username: 'alice', password: PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  return res;
}

const isSecure = (res: { cookies: { name: string; secure?: boolean }[] }) =>
  res.cookies.find((c) => c.name === 'ph_session')?.secure === true;

describe('Secure session cookie', () => {
  it('auto: Secure on HTTPS forwarded by a trusted proxy', async () => {
    await start({ trustedProxies: [PROXY], secureCookies: 'auto' });
    expect(isSecure(await loginVia(PROXY, forwarded))).toBe(true);
  });

  it('auto: not Secure on plain HTTP', async () => {
    await start({ trustedProxies: [PROXY], secureCookies: 'auto' });
    expect(isSecure(await loginVia('172.18.0.1', { host: 'host.tailnet.ts.net:8380' }))).toBe(false);
  });

  it('auto: not Secure when an untrusted peer claims HTTPS', async () => {
    await start({ trustedProxies: [PROXY], secureCookies: 'auto' });
    expect(isSecure(await loginVia('172.18.0.1', forwarded))).toBe(false);
  });

  it('true and false ignore the request protocol', async () => {
    await start({ trustedProxies: [PROXY], secureCookies: true });
    expect(isSecure(await loginVia('172.18.0.1', { host: 'h' }))).toBe(true);
    await app.close();
    await start({ trustedProxies: [PROXY], secureCookies: false });
    expect(isSecure(await loginVia(PROXY, forwarded))).toBe(false);
  });

  it('logout clears the cookie with the same attributes', async () => {
    await start({ trustedProxies: [PROXY], secureCookies: 'auto' });
    const signedIn = await loginVia(PROXY, forwarded);
    const token = signedIn.cookies.find((c) => c.name === 'ph_session')!.value;
    const out = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      remoteAddress: PROXY,
      headers: { ...forwarded, cookie: `ph_session=${token}` },
    });
    expect(out.statusCode).toBe(204);
    const cleared = out.cookies.find((c) => c.name === 'ph_session');
    expect(cleared).toMatchObject({ value: '', path: '/', httpOnly: true, sameSite: 'Lax', secure: true });
  });
});

describe('same-origin check with a public hostname and a private address', () => {
  const logout = (remoteAddress: string, headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/auth/logout', remoteAddress, headers });

  it('accepts the public https origin forwarded by a trusted proxy', async () => {
    await start({ trustedProxies: [PROXY] });
    const res = await logout(PROXY, { ...forwarded, origin: 'https://printhub.example.com' });
    expect(res.statusCode).toBe(204);
  });

  it('accepts the private http origin, whose Host reaches the hub unchanged', async () => {
    await start({ trustedProxies: [PROXY] });
    const res = await logout('172.18.0.1', { host: 'host.tailnet.ts.net:8380', origin: 'http://host.tailnet.ts.net:8380' });
    expect(res.statusCode).toBe(204);
  });

  it('refuses a forwarded host sent by a peer that is not trusted', async () => {
    await start({ trustedProxies: [PROXY] });
    const res = await logout('172.18.0.1', {
      host: 'printhub:8080',
      'x-forwarded-host': 'evil.example',
      origin: 'https://evil.example',
    });
    expect(res.statusCode).toBe(403);
  });

  it('refuses another origin even through the trusted proxy', async () => {
    await start({ trustedProxies: [PROXY] });
    const res = await logout(PROXY, { ...forwarded, origin: 'https://evil.example' });
    expect(res.statusCode).toBe(403);
  });
});
