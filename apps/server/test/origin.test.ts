import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { testApp } from './helpers.js';

let app: FastifyInstance;

afterEach(async () => {
  await app?.close();
});

const logout = (headers: Record<string, string>) =>
  app.inject({ method: 'POST', url: '/api/auth/logout', headers: { host: 'printhub.test', ...headers } });

describe('same-origin check', () => {
  it('refuses a mutating /api request from another origin', async () => {
    ({ app } = await testApp());
    const res = await logout({ origin: 'http://evil.example' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'Cross-origin request refused' });
  });

  it('refuses a malformed Origin', async () => {
    ({ app } = await testApp());
    expect((await logout({ origin: 'null' })).statusCode).toBe(403);
  });

  it('allows an absent Origin and a matching Origin', async () => {
    ({ app } = await testApp());
    expect((await logout({})).statusCode).not.toBe(403);
    expect((await logout({ origin: 'http://printhub.test' })).statusCode).not.toBe(403);
  });

  it('does not apply to GET requests', async () => {
    ({ app } = await testApp());
    const res = await app.inject({ url: '/api/health', headers: { host: 'printhub.test', origin: 'http://evil.example' } });
    expect(res.statusCode).toBe(200);
  });

  it('refuses a live socket upgrade from another origin', async () => {
    ({ app } = await testApp());
    await app.ready(); // injectWS hangs on an app that has not finished booting
    await expect(app.injectWS('/api/live', { headers: { origin: 'http://evil.example' } })).rejects.toThrow(/403/);
  });

  it('accepts the proxied host from X-Forwarded-Host of a trusted proxy, case-insensitively, last value only', async () => {
    ({ app } = await testApp({ trustedProxies: ['127.0.0.1'] }));
    const proxied = (xfh: string, origin = 'https://hub.tail.ts.net') =>
      logout({ host: '127.0.0.1:8080', origin, 'x-forwarded-host': xfh });
    expect((await proxied('hub.tail.ts.net')).statusCode).not.toBe(403);
    expect((await proxied('internal, HUB.tail.ts.net')).statusCode).not.toBe(403);
    expect((await proxied('evil.example')).statusCode).toBe(403);
    expect((await proxied('hub.tail.ts.net, evil.example')).statusCode).toBe(403);
  });

  it('ignores X-Forwarded-Host from a peer that is not a trusted proxy', async () => {
    ({ app } = await testApp());
    const res = await logout({ host: '127.0.0.1:8080', origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' });
    expect(res.statusCode).toBe(403);
  });

  it('compares the Host header case-insensitively', async () => {
    ({ app } = await testApp());
    expect((await logout({ host: 'PrintHub.Test', origin: 'http://printhub.test' })).statusCode).not.toBe(403);
    expect((await logout({ host: 'printhub.test', origin: 'http://PRINTHUB.TEST' })).statusCode).not.toBe(403);
  });

  it('applies a trusted X-Forwarded-Host to the live socket upgrade', async () => {
    ({ app } = await testApp({ trustedProxies: ['127.0.0.1'] }));
    await app.ready();
    // injectWS has no socket of its own; give the upgrade request the trusted proxy's address. This relies on
    // injectWS spreading its context into the raw request; if an upgrade drops that, the 401 below turns into 403.
    const upgrade = (xfh: string) =>
      app.injectWS('/api/live', {
        headers: { origin: 'https://hub.tail.ts.net', host: '127.0.0.1:8080', 'x-forwarded-host': xfh },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as Parameters<typeof app.injectWS>[1]);
    await expect(upgrade('evil.example')).rejects.toThrow(/403/);
    // matching forwarded host passes the origin check and is then refused for lack of a session
    await expect(upgrade('hub.tail.ts.net')).rejects.toThrow(/401/);
  });
});
