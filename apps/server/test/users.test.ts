import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { auditLog, invites, sessions, users } from '../src/db/schema.js';
import type { Db } from '../src/db/client.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
let app: FastifyInstance;
let db: Db;

afterEach(async () => {
  await app?.close();
});

function cookieOf(res: { cookies: { name: string; value: string }[] }): string {
  const c = res.cookies.find((x) => x.name === 'ph_session');
  if (!c) throw new Error('no ph_session cookie');
  return `ph_session=${c.value}`;
}

async function setupAdmin(): Promise<string> {
  ({ app, db } = await testApp());
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } });
  return cookieOf(res);
}

async function createInvite(cookie: string, makeAdmin?: boolean) {
  const res = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie }, payload: { makeAdmin } });
  return res;
}

async function accept(token: string, username = 'bob', password = PASSWORD) {
  return app.inject({ method: 'POST', url: `/api/invites/${token}/accept`, payload: { username, password } });
}

const actions = () => db.select().from(auditLog).all().map((r) => r.action);

describe('invites', () => {
  it('admin creates an invite; new user accepts and is logged in', async () => {
    const cookie = await setupAdmin();
    const created = await createInvite(cookie);
    expect(created.statusCode).toBe(201);
    const { token, path, expiresAt } = created.json();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(path).toBe(`/invite/${token}`);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 6.9 * 24 * 3600 * 1000);
    // raw token is never stored
    expect(db.select().from(invites).all()[0]!.tokenHash).not.toBe(token);

    expect((await app.inject(`/api/invites/${token}`)).json()).toEqual({ valid: true });

    const res = await accept(token);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ username: 'bob', isAdmin: false });
    const me = await app.inject({ url: '/api/me', headers: { cookie: cookieOf(res) } });
    expect(me.json()).toMatchObject({ username: 'bob' });
    expect(actions()).toEqual(expect.arrayContaining(['invite_created', 'invite_accepted']));
  });

  it('makeAdmin invite creates an admin', async () => {
    const cookie = await setupAdmin();
    const token = (await createInvite(cookie, true)).json().token;
    expect((await accept(token)).json().isAdmin).toBe(true);
  });

  it('non-admin and anonymous cannot create invites', async () => {
    const cookie = await setupAdmin();
    const bob = await accept((await createInvite(cookie)).json().token);
    expect((await createInvite(cookieOf(bob))).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/invites', payload: {} })).statusCode).toBe(401);
  });

  it('second accept -> 410 used, no extra user', async () => {
    const cookie = await setupAdmin();
    const token = (await createInvite(cookie)).json().token;
    expect((await accept(token)).statusCode).toBe(201);
    const again = await accept(token, 'carol');
    expect(again.statusCode).toBe(410);
    expect(again.json()).toMatchObject({ reason: 'used' });
    expect((await app.inject(`/api/invites/${token}`)).json()).toMatchObject({ reason: 'used' });
    expect(db.select().from(users).all()).toHaveLength(2);
  });

  it('expired -> 410 expired, no user', async () => {
    const cookie = await setupAdmin();
    const token = (await createInvite(cookie)).json().token;
    db.update(invites).set({ expiresAt: Date.now() - 1 }).run();
    const res = await accept(token);
    expect(res.statusCode).toBe(410);
    expect(res.json()).toMatchObject({ reason: 'expired' });
    expect((await app.inject(`/api/invites/${token}`)).statusCode).toBe(410);
    expect(db.select().from(users).all()).toHaveLength(1);
  });

  it('garbage -> 410 unknown, no user', async () => {
    await setupAdmin();
    const res = await accept('nope');
    expect(res.statusCode).toBe(410);
    expect(res.json()).toMatchObject({ reason: 'unknown' });
    expect((await app.inject('/api/invites/nope')).json()).toMatchObject({ reason: 'unknown' });
    expect(db.select().from(users).all()).toHaveLength(1);
  });

  it('taken username -> 409 and invite stays usable; weak password -> 400', async () => {
    const cookie = await setupAdmin();
    const token = (await createInvite(cookie)).json().token;
    expect((await accept(token, 'alice')).statusCode).toBe(409);
    expect((await accept(token, 'bob', 'short')).statusCode).toBe(400);
    expect((await accept(token, 'bob')).statusCode).toBe(201);
  });

  it('concurrent accepts: only one wins', async () => {
    const cookie = await setupAdmin();
    const token = (await createInvite(cookie)).json().token;
    const rs = await Promise.all([accept(token, 'bob'), accept(token, 'carol')]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 410]);
    expect(db.select().from(users).all()).toHaveLength(2);
  });
});

describe('user management', () => {
  async function twoUsers() {
    const cookie = await setupAdmin();
    const bob = await accept((await createInvite(cookie)).json().token);
    const bobCookie = cookieOf(bob);
    return { cookie, bobCookie, bobId: bob.json().id as string };
  }
  const patch = (cookie: string, id: string, payload: object) =>
    app.inject({ method: 'PATCH', url: `/api/users/${id}`, headers: { cookie }, payload });

  it('lists users for admins only', async () => {
    const { cookie, bobCookie } = await twoUsers();
    const list = await app.inject({ url: '/api/users', headers: { cookie } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toHaveLength(2);
    expect(list.json()[0]).toEqual({
      id: expect.any(String),
      username: expect.any(String),
      isAdmin: expect.any(Boolean),
      disabled: false,
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    });
    expect(JSON.stringify(list.json())).not.toContain('hash');
    expect((await app.inject({ url: '/api/users', headers: { cookie: bobCookie } })).statusCode).toBe(403);
    expect((await patch(bobCookie, 'x', { isAdmin: true })).statusCode).toBe(403);
  });

  it('promotes and demotes with audit; 404 for unknown user', async () => {
    const { cookie, bobId } = await twoUsers();
    const up = await patch(cookie, bobId, { isAdmin: true });
    expect(up.statusCode).toBe(200);
    expect(up.json()).toMatchObject({ id: bobId, isAdmin: true });
    expect((await patch(cookie, bobId, { isAdmin: false })).json().isAdmin).toBe(false);
    expect(actions()).toEqual(expect.arrayContaining(['user_admin_granted', 'user_admin_revoked']));
    expect((await patch(cookie, 'missing', { isAdmin: true })).statusCode).toBe(404);
  });

  it('disable deletes sessions, blocks login; enable restores; both audited', async () => {
    const { cookie, bobCookie, bobId } = await twoUsers();
    expect((await patch(cookie, bobId, { disabled: true })).json().disabled).toBe(true);
    expect(db.select().from(sessions).where(eq(sessions.userId, bobId)).all()).toHaveLength(0);
    expect((await app.inject({ url: '/api/me', headers: { cookie: bobCookie } })).statusCode).toBe(401);
    expect((await patch(cookie, bobId, { disabled: false })).json().disabled).toBe(false);
    expect(actions()).toEqual(expect.arrayContaining(['user_disabled', 'user_enabled']));
  });

  it('last enabled admin cannot be demoted or disabled', async () => {
    const { cookie } = await twoUsers();
    const aliceId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
    for (const body of [{ isAdmin: false }, { disabled: true }]) {
      const res = await patch(cookie, aliceId, body);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'At least one site admin is required' });
    }
    expect(db.select().from(users).where(eq(users.id, aliceId)).get()).toMatchObject({ isAdmin: true, disabledAt: null });
  });

  it('a disabled admin does not count as an enabled admin', async () => {
    const { cookie, bobId } = await twoUsers();
    await patch(cookie, bobId, { isAdmin: true });
    await patch(cookie, bobId, { disabled: true });
    const aliceId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
    expect((await patch(cookie, aliceId, { isAdmin: false })).statusCode).toBe(409);
  });

  it('with two enabled admins one may step down', async () => {
    const { cookie, bobId } = await twoUsers();
    await patch(cookie, bobId, { isAdmin: true });
    const aliceId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
    expect((await patch(cookie, aliceId, { isAdmin: false })).statusCode).toBe(200);
  });
});

describe('user directory', () => {
  it('any signed-in user gets enabled users as {id, username}, sorted; anonymous 401', async () => {
    const cookie = await setupAdmin();
    const bob = await accept((await createInvite(cookie)).json().token, 'bob');
    const carol = await accept((await createInvite(cookie)).json().token, 'carol');
    await accept((await createInvite(cookie)).json().token, 'aaron');
    await app.inject({ method: 'PATCH', url: `/api/users/${carol.json().id}`, headers: { cookie }, payload: { disabled: true } });

    const res = await app.inject({ url: '/api/users/directory', headers: { cookie: cookieOf(bob) } });
    expect(res.statusCode).toBe(200);
    expect(res.json().map((u: { username: string }) => u.username)).toEqual(['aaron', 'alice', 'bob']);
    for (const u of res.json()) expect(Object.keys(u).sort()).toEqual(['id', 'username']);

    expect((await app.inject({ url: '/api/users/directory' })).statusCode).toBe(401);
  });
});
