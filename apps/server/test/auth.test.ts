import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { sessions, users } from '../src/db/schema.js';
import type { Db } from '../src/db/client.js';
import { sessionUserFromToken } from '../src/auth/sessions.js';
import { requireAdmin, requireUser } from '../src/auth/guard.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
let app: FastifyInstance;
let db: Db;

afterEach(async () => {
  await app?.close();
});

async function setup(overrides = {}) {
  ({ app, db } = await testApp(overrides));
}

async function createAdmin(username = 'alice', password = PASSWORD) {
  return app.inject({ method: 'POST', url: '/api/setup', payload: { username, password } });
}

async function login(username = 'alice', password = PASSWORD) {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
}

function cookieOf(res: { cookies: { name: string; value: string }[] }): string {
  const c = res.cookies.find((x) => x.name === 'ph_session');
  if (!c) throw new Error('no ph_session cookie');
  return `ph_session=${c.value}`;
}

describe('first-run setup', () => {
  it('walks needed -> create -> not needed -> 409', async () => {
    await setup();
    expect((await app.inject('/api/setup')).json()).toEqual({ needed: true });

    const created = await createAdmin();
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ username: 'alice', isAdmin: true });
    expect(created.json().id).toEqual(expect.any(String));
    expect(created.json()).not.toHaveProperty('passwordHash');

    expect((await app.inject('/api/setup')).json()).toEqual({ needed: false });
    const again = await createAdmin('bob');
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: expect.any(String) });
  });

  it('only one of two concurrent setups wins', async () => {
    await setup();
    const results = await Promise.all([createAdmin('alice'), createAdmin('bob')]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(db.select().from(users).all()).toHaveLength(1);
  });

  it('stores an argon2id hash, not the password', async () => {
    await setup();
    await createAdmin();
    const row = db.select().from(users).get();
    expect(row?.passwordHash).toMatch(/^\$argon2id\$/);
  });

  it('rejects a 9 character password with 400', async () => {
    await setup();
    const res = await createAdmin('alice', '123456789');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: expect.any(String) });
    expect((await app.inject('/api/setup')).json()).toEqual({ needed: true });
  });

  it('rejects missing fields with 400', async () => {
    await setup();
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'x' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: expect.any(String) });
  });
});

describe('login and sessions', () => {
  it('login sets a hardened cookie and /api/me returns the admin', async () => {
    await setup();
    await createAdmin();
    const res = await login();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ username: 'alice', isAdmin: true });
    const header = String(res.headers['set-cookie']);
    expect(header).toContain('ph_session=');
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Path=/');
    expect(header).toContain(`Max-Age=${30 * 24 * 3600}`);
    expect(header).not.toContain('Secure');

    const me = await app.inject({ url: '/api/me', headers: { cookie: cookieOf(res) } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ username: 'alice', isAdmin: true });
  });

  it('sets Secure when secureCookies is on', async () => {
    await setup({ secureCookies: true });
    await createAdmin();
    expect(String((await login()).headers['set-cookie'])).toContain('Secure');
  });

  it('stores only a hash of the token', async () => {
    await setup();
    await createAdmin();
    const res = await login();
    const token = cookieOf(res).slice('ph_session='.length);
    const row = db.select().from(sessions).get();
    expect(row?.tokenHash).toBeDefined();
    expect(row?.tokenHash).not.toBe(token);
    expect(row?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('wrong password and unknown user give identical 401s', async () => {
    await setup();
    await createAdmin();
    const wrong = await login('alice', 'not the password');
    const unknown = await login('nobody', PASSWORD);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.body).toBe(unknown.body);
    expect(wrong.json()).toEqual({ error: expect.any(String) });
    expect(wrong.headers['set-cookie']).toBeUndefined();
  });

  it('login with a malformed body is 400', async () => {
    await setup();
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 5 } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: expect.any(String) });
  });

  it('/api/me is 401 without a cookie or with a garbage cookie', async () => {
    await setup();
    const none = await app.inject('/api/me');
    expect(none.statusCode).toBe(401);
    expect(none.json()).toEqual({ error: expect.any(String) });
    const bad = await app.inject({ url: '/api/me', headers: { cookie: 'ph_session=garbage' } });
    expect(bad.statusCode).toBe(401);
  });

  it('logout invalidates the cookie and deletes the session', async () => {
    await setup();
    await createAdmin();
    const cookie = cookieOf(await login());
    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect(out.statusCode).toBe(204);
    expect((await app.inject({ url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
    expect(db.select().from(sessions).all()).toHaveLength(0);
  });

  it('logout without a session is still 204', async () => {
    await setup();
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout' })).statusCode).toBe(204);
  });

  it('an expired session is 401', async () => {
    await setup();
    await createAdmin();
    const cookie = cookieOf(await login());
    db.update(sessions).set({ expiresAt: Date.now() - 1000 }).run();
    expect((await app.inject({ url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('a disabled user cannot log in and existing sessions stop working', async () => {
    await setup();
    await createAdmin();
    const cookie = cookieOf(await login());
    db.update(users).set({ disabledAt: Date.now() }).where(eq(users.username, 'alice')).run();
    expect((await app.inject({ url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
    const res = await login();
    expect(res.statusCode).toBe(401);
    expect(res.body).toBe((await login('nobody', PASSWORD)).body);
  });

  it('extends expiry on use, but only after a day has passed', async () => {
    await setup();
    await createAdmin();
    const cookie = cookieOf(await login());
    const token = cookie.slice('ph_session='.length);
    const first = db.select().from(sessions).get()!;

    // Fresh session: no write.
    await sessionUserFromToken(db, token, first.createdAt + 1000);
    expect(db.select().from(sessions).get()!.expiresAt).toBe(first.expiresAt);

    // Two days later: extended to now + 30 days.
    const later = first.createdAt + 2 * 24 * 3600 * 1000;
    expect(await sessionUserFromToken(db, token, later)).toMatchObject({ username: 'alice' });
    expect(db.select().from(sessions).get()!.expiresAt).toBe(later + 30 * 24 * 3600 * 1000);
  });

  it('re-sends the cookie with a fresh Max-Age once the expiry was extended', async () => {
    await setup();
    await createAdmin();
    const cookie = cookieOf(await login());

    const fresh = await app.inject({ url: '/api/me', headers: { cookie } });
    expect(fresh.headers['set-cookie']).toBeUndefined();

    // Pretend the session was last extended 2 days ago.
    db.update(sessions).set({ expiresAt: Date.now() + 28 * 24 * 3600 * 1000 }).run();
    const res = await app.inject({ url: '/api/me', headers: { cookie } });
    const header = String(res.headers['set-cookie']);
    expect(header).toContain(cookie);
    expect(header).toContain(`Max-Age=${30 * 24 * 3600}`);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Lax');
  });

  it('sessionUserFromToken returns null for unknown tokens', async () => {
    await setup();
    expect(await sessionUserFromToken(db, 'nope')).toBeNull();
  });
});

describe('guards', () => {
  async function withGuardRoutes() {
    await setup();
    app.get('/t/user', { preHandler: requireUser }, async (req) => ({ who: req.user?.username }));
    app.get('/t/admin', { preHandler: requireAdmin }, async () => ({ ok: true }));
    await createAdmin();
  }

  it('requireUser gives 401 JSON without a session and attaches request.user with one', async () => {
    await withGuardRoutes();
    const no = await app.inject('/t/user');
    expect(no.statusCode).toBe(401);
    expect(no.json()).toEqual({ error: expect.any(String) });
    const cookie = cookieOf(await login());
    const yes = await app.inject({ url: '/t/user', headers: { cookie } });
    expect(yes.json()).toEqual({ who: 'alice' });
  });

  it('requireAdmin: 401 anonymous, 403 non-admin, 200 admin', async () => {
    await withGuardRoutes();
    expect((await app.inject('/t/admin')).statusCode).toBe(401);

    const adminCookie = cookieOf(await login());
    expect((await app.inject({ url: '/t/admin', headers: { cookie: adminCookie } })).statusCode).toBe(200);

    db.update(users).set({ isAdmin: false }).run();
    const forbidden = await app.inject({ url: '/t/admin', headers: { cookie: adminCookie } });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({ error: expect.any(String) });
  });
});
