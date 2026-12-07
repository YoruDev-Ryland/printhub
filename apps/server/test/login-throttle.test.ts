import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { LoginThrottle, throttleMessage } from '../src/auth/throttle.js';
import { testApp } from './helpers.js';

// Count password work, so a refused request can be shown to do none.
const work = vi.hoisted(() => ({ verify: 0, dummy: 0 }));
vi.mock('../src/auth/password.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/auth/password.js')>();
  return {
    ...real,
    verifyPassword: async (hash: string, password: string) => {
      work.verify++;
      return real.verifyPassword(hash, password);
    },
    verifyAgainstDummy: async (password: string) => {
      work.dummy++;
      return real.verifyAgainstDummy(password);
    },
  };
});

const MIN = 60_000;
const WINDOW = 15 * MIN;

describe('throttleMessage', () => {
  it('rounds up to whole minutes, at least one, singular for one', () => {
    expect(throttleMessage(1)).toBe('Too many failed sign-ins. Try again in 1 minute');
    expect(throttleMessage(MIN)).toBe('Too many failed sign-ins. Try again in 1 minute');
    expect(throttleMessage(MIN + 1)).toBe('Too many failed sign-ins. Try again in 2 minutes');
    expect(throttleMessage(WINDOW)).toBe('Too many failed sign-ins. Try again in 15 minutes');
    expect(throttleMessage(0)).toBe('Too many failed sign-ins. Try again in 1 minute');
  });
});

describe('LoginThrottle', () => {
  let now: number;
  let t: LoginThrottle;
  beforeEach(() => {
    now = 1_000_000;
    t = new LoginThrottle({ now: () => now });
  });

  /** One attempt that does not sign in; returns the refusal if it was refused instead. */
  const fail = (ip: string, user: string) => t.begin(ip, user);

  it('allows 10 failures per address, refuses the 11th attempt', () => {
    for (let i = 0; i < 10; i++) expect(fail('203.0.113.7', `user${i}`)).toBeNull();
    expect(t.begin('203.0.113.7', 'someone-else')).toEqual({ retryAfterMs: WINDOW });
    expect(t.begin('203.0.113.8', 'someone-else')).toBeNull();
  });

  it('allows 5 failures per username across addresses, refuses the 6th', () => {
    for (let i = 0; i < 5; i++) expect(fail(`203.0.113.${i}`, 'alice')).toBeNull();
    expect(t.begin('198.51.100.1', 'alice')).toEqual({ retryAfterMs: WINDOW });
    expect(t.begin('198.51.100.1', 'bob')).toBeNull();
  });

  it('reports the time left in the window', () => {
    for (let i = 0; i < 5; i++) fail(`203.0.113.${i}`, 'alice');
    now += 10 * MIN + 30_000;
    expect(t.begin('198.51.100.1', 'alice')).toEqual({ retryAfterMs: 4 * MIN + 30_000 });
  });

  it('forgets failures once the window has passed', () => {
    for (let i = 0; i < 10; i++) fail('203.0.113.7', `user${i}`);
    now += WINDOW;
    expect(t.begin('203.0.113.7', 'user0')).toBeNull();
  });

  it('a success clears that username, and only that username\'s share of the address', () => {
    for (let i = 0; i < 8; i++) fail('203.0.113.7', `user${i}`);
    for (let i = 0; i < 4; i++) fail(`198.51.100.${i}`, 'alice');
    expect(t.begin('203.0.113.7', 'alice')).toBeNull(); // the address's 9th
    t.succeeded('203.0.113.7', 'alice');
    // alice's own attempt from this address is forgotten; the 8 failures on other usernames stay
    expect(fail('203.0.113.7', 'other1')).toBeNull();
    expect(fail('203.0.113.7', 'other2')).toBeNull();
    expect(t.begin('203.0.113.7', 'other3')).not.toBeNull();
    for (let i = 0; i < 5; i++) expect(fail(`192.0.2.${i}`, 'alice')).toBeNull();
  });

  it('an account holder sharing an address cannot reset it with their own sign-ins', () => {
    const GW = '172.18.0.1';
    expect(t.begin(GW, 'alice')).toBeNull();
    t.succeeded(GW, 'alice'); // alice signs in over the shared address, so it is known for her
    let guesses = 0;
    for (let round = 0; round < 20; round++) {
      for (let i = 0; i < 9; i++) if (!t.begin(GW, 'alice')) guesses++;
      if (!t.begin(GW, 'mallory')) t.succeeded(GW, 'mallory');
    }
    expect(guesses).toBeLessThanOrEqual(5);
  });

  it('counts an attempt while it is checked, so parallel guesses cannot slip past the limit', () => {
    for (let i = 0; i < 5; i++) expect(t.begin(`203.0.113.${i}`, 'alice')).toBeNull();
    expect(t.begin('203.0.113.9', 'alice')).not.toBeNull();
  });

  it('lets a locked username sign in from an address it signed in from before', () => {
    expect(t.begin('192.0.2.10', 'alice')).toBeNull();
    t.succeeded('192.0.2.10', 'alice');
    for (let i = 0; i < 5; i++) fail(`203.0.113.${i}`, 'alice');
    expect(t.begin('198.51.100.1', 'alice')).not.toBeNull();
    expect(t.begin('192.0.2.10', 'alice')).toBeNull();
  });

  it('allows a known address at most 5 attempts per window on a locked username', () => {
    expect(t.begin('192.0.2.10', 'alice')).toBeNull();
    t.succeeded('192.0.2.10', 'alice');
    for (let i = 0; i < 5; i++) fail(`203.0.113.${i}`, 'alice');
    for (let i = 0; i < 5; i++) expect(fail('192.0.2.10', 'alice')).toBeNull();
    expect(t.begin('192.0.2.10', 'alice')).not.toBeNull();
  });

  it('a flood of new keys never unlocks a locked username or address', () => {
    t = new LoginThrottle({ now: () => now, maxKeys: 50 });
    for (let i = 0; i < 5; i++) fail(`2001:db8:${i}::1`, 'alice');
    for (let i = 0; i < 10; i++) fail('192.0.2.1', `v${i}`);
    for (let i = 0; i < 500; i++) fail(`2001:db8:1:${i.toString(16)}::1`, `u${i}`);
    expect(t.begin('2001:db8:ff::1', 'alice')).not.toBeNull();
    expect(t.begin('192.0.2.1', 'someone')).not.toBeNull();
  });

  it('a flood of one-attempt keys does not reset a username just below its limit', () => {
    t = new LoginThrottle({ now: () => now, maxKeys: 50 });
    for (let i = 0; i < 4; i++) fail(`2001:db8:9:${i}::1`, 'alice');
    for (let a = 0; a < 600; a++) fail(`2001:db8:1:${a.toString(16)}::1`, `u${a}`);
    expect(fail('2001:db8:9:0::1', 'alice')).toBeNull(); // the 5th, from an address already tracked
    expect(t.begin('2001:db8:9:1::1', 'alice')).not.toBeNull();
  });

  it('does not let a stream of new keys push a username out of a full table', () => {
    // fill 49 of 50 username slots with entries at 2 attempts, from 10 addresses
    t = new LoginThrottle({ now: () => now, maxKeys: 50 });
    for (let k = 0; k < 49; k++) for (let r = 0; r < 2; r++) fail(`2001:db8:2:${Math.floor(k / 5).toString(16)}::1`, `fill${k}`);
    let a = 0x100;
    let perAddress = 0;
    const next = () => {
      if (++perAddress > 10) {
        a++;
        perAddress = 1;
      }
      return `2001:db8:3:${a.toString(16)}::1`;
    };
    let guesses = 0;
    for (let i = 0; i < 200; i++) {
      if (!t.begin(next(), 'alice')) guesses++;
      t.begin(next(), `junk${i}`);
    }
    expect(guesses).toBe(5);
  });

  it('a full table refuses new keys, still serves the keys it tracks, and recovers as entries expire', () => {
    t = new LoginThrottle({ now: () => now, maxKeys: 3 });
    fail('192.0.2.1', 'u1');
    now += MIN;
    fail('192.0.2.1', 'u2');
    fail('192.0.2.1', 'u3');
    now += MIN;
    expect(t.begin('192.0.2.1', 'u4')).toEqual({ retryAfterMs: WINDOW - 2 * MIN }); // until u1's window ends
    expect(fail('192.0.2.1', 'u1')).toBeNull();
    expect(fail('192.0.2.1', 'u2')).toBeNull();
    now += WINDOW - 2 * MIN; // u1's window ends
    expect(fail('192.0.2.1', 'u4')).toBeNull();
    expect(t.begin('192.0.2.2', 'u5')).not.toBeNull(); // u2 and u3 still hold their slots
    now += MIN;
    expect(fail('192.0.2.2', 'u5')).toBeNull();
  });

  it('a refused attempt evicts nothing', () => {
    t = new LoginThrottle({ now: () => now, maxKeys: 2 });
    for (let i = 0; i < 5; i++) fail('192.0.2.1', 'alice');
    for (let i = 0; i < 5; i++) fail('192.0.2.2', 'bob');
    expect(t.begin('192.0.2.3', 'carol')).not.toBeNull(); // usernames full of locked keys
    expect(t.size()).toMatchObject({ addresses: 2 });
    for (let i = 0; i < 5; i++) expect(t.begin('192.0.2.1', 'alice')).not.toBeNull();
  });

  it('when the per-address-and-username table is full, gives no exemption but does not refuse others', () => {
    t = new LoginThrottle({ now: () => now, maxKeys: 4 });
    expect(t.begin('192.0.2.10', 'alice')).toBeNull();
    t.succeeded('192.0.2.10', 'alice'); // known address for alice
    for (let i = 0; i < 5; i++) fail('192.0.2.1', 'alice'); // alice locked
    fail('192.0.2.1', 'bob');
    fail('192.0.2.2', 'carol');
    fail('192.0.2.2', 'bob'); // four pairs: the table is full
    expect(t.size()).toMatchObject({ addresses: 3, usernames: 3 });
    expect(t.begin('192.0.2.10', 'alice')).not.toBeNull(); // known, but its attempts could not be counted
    expect(t.begin('192.0.2.1', 'dave')).toBeNull();
  });

  it('refuses a new key while every tracked key is locked', () => {
    t = new LoginThrottle({ now: () => now, maxKeys: 2 });
    for (let i = 0; i < 5; i++) fail(`192.0.2.${i}`, 'alice');
    for (let i = 0; i < 5; i++) fail(`198.51.100.${i}`, 'bob');
    now += MIN;
    expect(t.begin('203.0.113.1', 'carol')).toEqual({ retryAfterMs: WINDOW - MIN });
    now += WINDOW;
    expect(t.begin('203.0.113.1', 'carol')).toBeNull();
  });

  it('counts an IPv6 client by its /64, and an IPv4-mapped address as plain IPv4', () => {
    for (let i = 0; i < 10; i++) expect(fail(`2001:db8:0:1::${(i + 1).toString(16)}`, `user${i}`)).toBeNull();
    expect(t.begin('2001:db8:0:1:ffff:ffff:ffff:ffff', 'x')).not.toBeNull();
    expect(t.begin('2001:db8:0:2::1', 'x')).toBeNull();
    for (let i = 0; i < 10; i++) fail(i % 2 ? '::ffff:192.0.2.7' : '192.0.2.7', `w${i}`);
    expect(t.begin('192.0.2.7', 'x')).not.toBeNull();
    expect(t.begin('::ffff:192.0.2.7', 'x')).not.toBeNull();
  });
});

describe('POST /api/auth/login throttling behind a trusted proxy', () => {
  it('counts two clients behind the proxy separately', async () => {
    const now = 1_000_000;
    const { app } = await testApp({ trustedProxies: ['172.18.0.5'] }, { loginThrottle: new LoginThrottle({ now: () => now }) });
    try {
      const via = (client: string, i: number) =>
        app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '172.18.0.5',
          headers: { 'x-forwarded-for': client },
          payload: { username: `nobody${i}`, password: 'wrong password' },
        });
      for (let i = 0; i < 10; i++) expect((await via('203.0.113.7', i)).statusCode).toBe(401);
      expect((await via('203.0.113.7', 10)).statusCode).toBe(429);
      expect((await via('203.0.113.8', 11)).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe('POST /api/auth/login throttling', () => {
  let app: FastifyInstance;
  let now: number;
  const PASSWORD = 'correct horse battery';

  beforeEach(async () => {
    now = 1_000_000;
    ({ app } = await testApp({}, { loginThrottle: new LoginThrottle({ now: () => now }) }));
    await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
    work.verify = 0;
    work.dummy = 0;
  });
  afterEach(async () => {
    await app.close();
  });

  const login = (username: string, password: string, remoteAddress = '203.0.113.7') =>
    app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, payload: { username, password } });

  it('answers the 11th attempt from one address with 429, Retry-After and the message', async () => {
    for (let i = 0; i < 10; i++) expect((await login(`nobody${i}`, 'wrong password')).statusCode).toBe(401);
    now += 4 * MIN + 1;
    const res = await login('alice', PASSWORD);
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('660'); // 10 min 59.999 s, rounded up
    expect(res.json()).toEqual({ error: 'Too many failed sign-ins. Try again in 11 minutes' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('answers the 6th attempt on one username from many addresses with 429', async () => {
    for (let i = 0; i < 5; i++) expect((await login('alice', 'wrong password', `198.51.100.${i}`)).statusCode).toBe(401);
    const res = await login('alice', PASSWORD, '192.0.2.50');
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe(String(15 * 60));
    expect(res.json()).toEqual({ error: 'Too many failed sign-ins. Try again in 15 minutes' });
  });

  it('does no password work for a refused request', async () => {
    for (let i = 0; i < 5; i++) await login('alice', 'wrong password', `198.51.100.${i}`);
    for (let i = 0; i < 10; i++) await login(`nobody${i}`, 'wrong password', '192.0.2.1');
    const before = { ...work };
    expect((await login('alice', PASSWORD, '192.0.2.50')).statusCode).toBe(429);
    expect((await login('nobody', PASSWORD, '192.0.2.1')).statusCode).toBe(429);
    expect(work).toEqual(before);
  });

  it('still burns a dummy check for an unknown username that is not refused', async () => {
    expect((await login('nobody', PASSWORD)).statusCode).toBe(401);
    expect(work.dummy).toBe(1);
  });

  it('a success clears the failures', async () => {
    for (let i = 0; i < 4; i++) await login('alice', 'wrong password');
    expect((await login('alice', PASSWORD)).statusCode).toBe(200);
    for (let i = 0; i < 4; i++) expect((await login('alice', 'wrong password')).statusCode).toBe(401);
    expect((await login('alice', PASSWORD)).statusCode).toBe(200);
  });

  it('lets sign-ins through again once the window has passed', async () => {
    for (let i = 0; i < 5; i++) await login('alice', 'wrong password', `198.51.100.${i}`);
    expect((await login('alice', PASSWORD, '192.0.2.50')).statusCode).toBe(429);
    now += WINDOW;
    expect((await login('alice', PASSWORD, '192.0.2.50')).statusCode).toBe(200);
  });

  it('refuses parallel guesses beyond the limit', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => login('alice', `wrong password ${i}`, `198.51.100.${i}`)),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
  });

  it('ignores X-Forwarded-For from a peer that is not trusted', async () => {
    const spoofed = (i: number) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '203.0.113.7',
        headers: { 'x-forwarded-for': `198.51.100.${i}` },
        payload: { username: `nobody${i}`, password: 'wrong password' },
      });
    for (let i = 0; i < 10; i++) expect((await spoofed(i)).statusCode).toBe(401);
    expect((await spoofed(10)).statusCode).toBe(429);
  });

  it('does not count malformed requests', async () => {
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '203.0.113.7', payload: {} });
      expect(res.statusCode).toBe(400);
    }
    expect((await login('alice', PASSWORD)).statusCode).toBe(200);
  });
});
