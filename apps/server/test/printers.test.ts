import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { auditLog, printers, users } from '../src/db/schema.js';
import { openDb, type Db } from '../src/db/client.js';
import { buildApp } from '../src/app.js';
import { ConfigError } from '../src/config.js';
import * as crypto from '../src/secrets/crypto.js';
import { defaultFactories, offlineSnapshot, simDriverFactory, type DriverFactory } from '@printhub/drivers';
import { z } from 'zod';
import { testApp, testConfig } from './helpers.js';

vi.mock('../src/secrets/crypto.js', async (orig) => {
  const m = await orig<typeof import('../src/secrets/crypto.js')>();
  return { ...m, decryptSecret: vi.fn(m.decryptSecret) };
});

const PASSWORD = 'correct horse battery';
let app: FastifyInstance;
let db: Db;

afterEach(async () => {
  await app?.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

async function boot(driverFactories?: Record<string, DriverFactory>) {
  ({ app, db } = await testApp({}, { driverFactories }));
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const adminId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
  return { admin, adminId };
}

async function addUser(admin: string, name: string): Promise<{ id: string; cookie: string }> {
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: admin }, payload: {} });
  const token = inv.json().token;
  const res = await app.inject({ method: 'POST', url: `/api/invites/${token}/accept`, payload: { username: name, password: PASSWORD } });
  return { id: res.json().id, cookie: cookieOf(res) };
}

const mkPrinter = (cookie: string, ownerUserIds: string[], extra: object = {}) =>
  app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie },
    payload: { name: 'P1', driver: 'sim', config: { profile: 'creator5pro' }, ownerUserIds, ...extra },
  });

const put = (cookie: string, pid: string, uid: string, body: object) =>
  app.inject({ method: 'PUT', url: `/api/printers/${pid}/access/${uid}`, headers: { cookie }, payload: body });

const actions = () => db.select().from(auditLog).all().map((r) => r.action);

describe('printer registry and roles', () => {
  it('creates a printer for owners; secrets never appear in summaries or the DB in plaintext', async () => {
    const { admin } = await boot();
    const bob = await addUser(admin, 'bob');
    const res = await mkPrinter(admin, [bob.id], { secrets: { accessCode: 'TOPSECRET' } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toEqual({ id: expect.any(String), name: 'P1', driver: 'sim', grant: { role: null, estop: false }, agent: null, timelapse: true, activeJob: null });
    const row = db.select().from(printers).get()!;
    expect(row.secretsEnc).toMatch(/^v2:/);
    expect(row.secretsEnc).not.toContain('TOPSECRET');
    expect(actions()).toContain('printer_created');
    expect(JSON.stringify(db.select().from(auditLog).all())).not.toContain('TOPSECRET');

    const list = await app.inject({ url: '/api/printers', headers: { cookie: bob.cookie } });
    expect(list.json()).toEqual([{ id: body.id, name: 'P1', driver: 'sim', grant: { role: 'owner', estop: false }, agent: null, timelapse: true, activeJob: null }]);
    const sec = await app.inject({ url: `/api/printers/${body.id}/secrets`, headers: { cookie: bob.cookie } });
    expect(sec.json()).toEqual({ accessCode: 'TOPSECRET' });
  });

  it('validates create: admin only, owners non-empty/existing/enabled, driver enum', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    expect((await mkPrinter(bob.cookie, [bob.id])).statusCode).toBe(403);
    expect((await mkPrinter(admin, [])).statusCode).toBe(400);
    expect((await mkPrinter(admin, ['nope'])).statusCode).toBe(400);
    expect((await mkPrinter(admin, [adminId], { driver: 'octoprint' })).statusCode).toBe(400);
    db.update(users).set({ disabledAt: Date.now() }).where(eq(users.id, bob.id)).run();
    expect((await mkPrinter(admin, [bob.id])).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/printers', payload: {} })).statusCode).toBe(401);
  });

  it('no grant: empty list and 404 on access; viewer sees it but gets 403 on access/secrets', async () => {
    const { admin } = await boot();
    const bob = await addUser(admin, 'bob');
    const carol = await addUser(admin, 'carol');
    const dave = await addUser(admin, 'dave');
    const pid = (await mkPrinter(admin, [bob.id])).json().id;

    expect((await app.inject({ url: '/api/printers', headers: { cookie: carol.cookie } })).json()).toEqual([]);
    expect((await app.inject({ url: `/api/printers/${pid}/access`, headers: { cookie: carol.cookie } })).statusCode).toBe(404);

    expect((await put(bob.cookie, pid, dave.id, { role: 'viewer', estop: false })).statusCode).toBe(204);
    const list = (await app.inject({ url: '/api/printers', headers: { cookie: dave.cookie } })).json();
    expect(list).toHaveLength(1);
    expect(list[0].grant).toEqual({ role: 'viewer', estop: false });
    expect((await app.inject({ url: `/api/printers/${pid}/access`, headers: { cookie: dave.cookie } })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/printers/${pid}/secrets`, headers: { cookie: dave.cookie } })).statusCode).toBe(403);
    expect((await put(dave.cookie, pid, dave.id, { role: 'owner', estop: false })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: `/api/printers/${pid}/secrets`, headers: { cookie: dave.cookie }, payload: { a: 'b' } })).statusCode).toBe(403);
  });

  it('owner lists/sets roles and replaces secrets; removal with null; audited without values', async () => {
    const { admin } = await boot();
    const bob = await addUser(admin, 'bob');
    const carol = await addUser(admin, 'carol');
    const pid = (await mkPrinter(admin, [bob.id])).json().id;

    expect((await put(bob.cookie, pid, carol.id, { role: 'operator', estop: true })).statusCode).toBe(204);
    const access = (await app.inject({ url: `/api/printers/${pid}/access`, headers: { cookie: bob.cookie } })).json();
    expect(access).toEqual(
      expect.arrayContaining([
        { userId: bob.id, username: 'bob', role: 'owner', estop: false },
        { userId: carol.id, username: 'carol', role: 'operator', estop: true },
      ]),
    );
    expect(actions()).toContain('printer_access_changed');

    const w = await app.inject({ method: 'PUT', url: `/api/printers/${pid}/secrets`, headers: { cookie: bob.cookie }, payload: { code: 'S3CRET' } });
    expect(w.statusCode).toBe(204);
    expect((await app.inject({ url: `/api/printers/${pid}/secrets`, headers: { cookie: bob.cookie } })).json()).toEqual({ code: 'S3CRET' });
    await app.inject({ method: 'PUT', url: `/api/printers/${pid}/secrets`, headers: { cookie: bob.cookie }, payload: { other: 'x' } });
    expect((await app.inject({ url: `/api/printers/${pid}/secrets`, headers: { cookie: bob.cookie } })).json()).toEqual({ other: 'x' });
    expect(actions()).toContain('printer_secrets_changed');
    expect(JSON.stringify(db.select().from(auditLog).all())).not.toMatch(/S3CRET/);

    expect((await put(bob.cookie, pid, carol.id, { role: null, estop: false })).statusCode).toBe(204);
    expect((await app.inject({ url: '/api/printers', headers: { cookie: carol.cookie } })).json()).toEqual([]);
    expect((await put(bob.cookie, pid, 'ghost', { role: 'viewer', estop: false })).statusCode).toBe(404);
    expect((await put(bob.cookie, pid, carol.id, { role: 'god', estop: false })).statusCode).toBe(400);
  });

  it('admin with no role cannot use a printer (404) until an audited owner override', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const pid = (await mkPrinter(admin, [bob.id], { secrets: { k: 'v' } })).json().id;

    expect((await app.inject({ url: `/api/printers/${pid}/secrets`, headers: { cookie: admin } })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/printers', headers: { cookie: admin } })).json()).toEqual([]);
    expect(actions()).not.toContain('admin_owner_override');

    expect((await put(admin, pid, adminId, { role: 'owner', estop: false })).statusCode).toBe(204);
    expect(actions()).toContain('admin_owner_override');
    expect((await app.inject({ url: `/api/printers/${pid}/secrets`, headers: { cookie: admin } })).json()).toEqual({ k: 'v' });
    expect((await app.inject({ url: '/api/printers', headers: { cookie: admin } })).json()).toHaveLength(1);
  });

  it('admin sees and changes who uses a printer someone else owns, and is no more than the role they pick', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const carol = await addUser(admin, 'carol');
    const pid = (await mkPrinter(admin, [bob.id], { secrets: { k: 'v' } })).json().id;
    const access = async () =>
      (await app.inject({ url: `/api/printers/${pid}/access`, headers: { cookie: admin } })).json().map((e: { username: string; role: string }) => [e.username, e.role]);
    expect(await access()).toEqual([['bob', 'owner']]);

    expect((await put(admin, pid, adminId, { role: 'viewer', estop: false })).statusCode).toBe(204);
    expect((await put(admin, pid, carol.id, { role: 'operator', estop: true })).statusCode).toBe(204);
    expect((await access()).slice(1)).toEqual([['bob', 'owner'], ['carol', 'operator']]);
    expect((await app.inject({ url: '/api/printers', headers: { cookie: admin } })).json()).toMatchObject([{ id: pid, grant: { role: 'viewer', estop: false } }]);
    expect((await app.inject({ url: `/api/printers/${pid}/secrets`, headers: { cookie: admin } })).statusCode).toBe(403);
    expect(actions().filter((a) => a === 'admin_access_override')).toHaveLength(2);

    // the last owner stays, for admins too
    expect((await put(admin, pid, bob.id, { role: 'viewer', estop: false })).statusCode).toBe(409);
    expect((await put(admin, pid, adminId, { role: null, estop: false })).statusCode).toBe(204);
    expect((await app.inject({ url: '/api/printers', headers: { cookie: admin } })).json()).toEqual([]);
    expect((await app.inject({ url: '/api/printers/missing/access', headers: { cookie: admin } })).statusCode).toBe(404);
    expect((await put(admin, 'missing', carol.id, { role: 'viewer', estop: false })).statusCode).toBe(404);
  });

  it('admin with a viewer role may still make anyone owner; non-admins cannot change access', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const carol = await addUser(admin, 'carol');
    const pid = (await mkPrinter(admin, [bob.id])).json().id;
    await put(bob.cookie, pid, adminId, { role: 'viewer', estop: false });
    // non-admin never gets the override
    expect((await put(carol.cookie, pid, carol.id, { role: 'owner', estop: false })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/printers/${pid}/access`, headers: { cookie: carol.cookie } })).statusCode).toBe(404);
    // admin can make anyone owner
    expect((await put(admin, pid, carol.id, { role: 'owner', estop: false })).statusCode).toBe(204);
    expect(actions()).toContain('admin_owner_override');
    expect((await put(admin, 'missing', carol.id, { role: 'owner', estop: false })).statusCode).toBe(404);
  });

  it('refuses to remove or demote the last owner (409), allows it when another owner exists', async () => {
    const { admin } = await boot();
    const bob = await addUser(admin, 'bob');
    const carol = await addUser(admin, 'carol');
    const pid = (await mkPrinter(admin, [bob.id])).json().id;
    const r = await put(bob.cookie, pid, bob.id, { role: null, estop: false });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'A printer needs at least one owner' });
    expect((await put(bob.cookie, pid, bob.id, { role: 'operator', estop: false })).statusCode).toBe(409);
    expect((await put(bob.cookie, pid, bob.id, { role: 'owner', estop: true })).statusCode).toBe(204);
    await put(bob.cookie, pid, carol.id, { role: 'owner', estop: false });
    expect((await put(bob.cookie, pid, bob.id, { role: 'viewer', estop: false })).statusCode).toBe(204);
  });

  it('admin deletes a printer (204, audited); others cannot; 404 when missing', async () => {
    const { admin } = await boot();
    const bob = await addUser(admin, 'bob');
    const pid = (await mkPrinter(admin, [bob.id])).json().id;
    expect((await app.inject({ method: 'DELETE', url: `/api/printers/${pid}`, headers: { cookie: bob.cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/printers/${pid}`, headers: { cookie: admin } })).statusCode).toBe(204);
    expect(actions()).toContain('printer_deleted');
    expect(db.select().from(printers).all()).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: `/api/printers/${pid}`, headers: { cookie: admin } })).statusCode).toBe(404);
  });
});

describe('secret key mismatch', () => {
  it('refuses to boot with a different key before any decrypt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'printhub-'));
    try {
      const keyA = randomBytes(32);
      const dbA = openDb(dir);
      const appA = await buildApp({ config: testConfig({ dataDir: dir, secretKey: keyA }), db: dbA });
      await appA.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
      const login = await appA.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } });
      const cookie = cookieOf(login);
      const uid = dbA.select().from(users).get()!.id;
      const created = await appA.inject({
        method: 'POST', url: '/api/printers', headers: { cookie },
        payload: { name: 'P', driver: 'sim', config: { profile: 'creator5pro' }, secrets: { accessCode: '12345678' }, ownerUserIds: [uid] },
      });
      expect(created.statusCode).toBe(201);
      await appA.close();
      dbA.$client.close();

      vi.mocked(crypto.decryptSecret).mockClear();
      const dbB = openDb(dir);
      await expect(buildApp({ config: testConfig({ dataDir: dir, secretKey: randomBytes(32) }), db: dbB })).rejects.toBeInstanceOf(ConfigError);
      expect(crypto.decryptSecret).not.toHaveBeenCalled();
      dbB.$client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('printer commands', () => {
  const cmd = (cookie: string, pid: string, body: object) =>
    app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie }, payload: body });
  const simPrinter = async (admin: string, adminId: string, config: object = { profile: 'creator5pro' }) =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/printers',
        headers: { cookie: admin },
        payload: { name: 'S', driver: 'sim', config, ownerUserIds: [adminId] },
      })
    ).json().id as string;

  it('enforces the permission map: anonymous 401, no view 404, viewer pause 403, owner ok', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const pid = await simPrinter(admin, adminId);
    expect((await app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, payload: { kind: 'pause' } })).statusCode).toBe(401);
    expect((await cmd(bob.cookie, pid, { kind: 'pause' })).statusCode).toBe(404);
    await put(admin, pid, bob.id, { role: 'viewer', estop: false });
    expect((await cmd(bob.cookie, pid, { kind: 'pause' })).statusCode).toBe(403);
    expect((await cmd(bob.cookie, pid, { kind: 'setTemp', target: 'bed', celsius: 50 })).statusCode).toBe(403);
    expect((await cmd(admin, pid, { kind: 'setTemp', target: 'bed', celsius: 50 })).statusCode).toBe(202);
    expect((await cmd(admin, pid, { kind: 'bogus' })).statusCode).toBe(400);
  });

  it('new controls: setSpeed range 400, operator setFan 403, owner setFan 202', async () => {
    const { admin, adminId } = await boot();
    const op = await addUser(admin, 'olga');
    const pid = await simPrinter(admin, adminId);
    await put(admin, pid, op.id, { role: 'operator', estop: false });
    expect((await cmd(admin, pid, { kind: 'setSpeed', pct: 301 })).statusCode).toBe(400);
    expect((await cmd(admin, pid, { kind: 'setSpeed', pct: 9 })).statusCode).toBe(400);
    expect((await cmd(admin, pid, { kind: 'setFan', fan: 'part', pct: 101 })).statusCode).toBe(400);
    expect((await cmd(op.cookie, pid, { kind: 'setFan', fan: 'part', pct: 50 })).statusCode).toBe(403);
    expect((await cmd(admin, pid, { kind: 'setFan', fan: 'part', pct: 50 })).statusCode).toBe(202);
    expect((await cmd(admin, pid, { kind: 'setLight', on: false })).statusCode).toBe(202);
  });

  it('viewer with an estop grant can estop (sim goes to error); operator confirmBedClear returns to idle; audited', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const op = await addUser(admin, 'olga');
    const pid = await simPrinter(admin, adminId);
    await put(admin, pid, bob.id, { role: 'viewer', estop: true });
    await put(admin, pid, op.id, { role: 'operator', estop: false });
    expect((await cmd(op.cookie, pid, { kind: 'estop' })).statusCode).toBe(403);
    expect((await cmd(bob.cookie, pid, { kind: 'estop' })).statusCode).toBe(202);
    expect(app.drivers.get(pid)!.snapshot().state).toBe('error');
    expect((await cmd(op.cookie, pid, { kind: 'confirmBedClear' })).statusCode).toBe(202);
    expect(app.drivers.get(pid)!.snapshot().state).toBe('idle');
    const rows = db.select().from(auditLog).where(eq(auditLog.action, 'printer_command')).all();
    expect(rows.map((r) => r.detailJson)).toEqual([JSON.stringify({ kind: 'estop' }), JSON.stringify({ kind: 'confirmBedClear' })]);
    expect(rows.every((r) => r.printerId === pid)).toBe(true);
  });

  it('maps driver errors: read-only 409 with reason, wrong state 409, no driver 409', async () => {
    const { admin, adminId } = await boot();
    const ro = await simPrinter(admin, adminId, { profile: 'h2c', readOnly: true });
    const res = await cmd(admin, ro, { kind: 'pause' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('Needs Bambu Developer Mode');
    const sim = await simPrinter(admin, adminId);
    const st = await cmd(admin, sim, { kind: 'pause' });
    expect(st.statusCode).toBe(409);
    expect(st.json().error).toMatch(/Cannot pause/);
    const bad = await simPrinter(admin, adminId);
    db.update(printers).set({ configJson: JSON.stringify({ profile: 'nope' }) }).where(eq(printers.id, bad)).run();
    await app.drivers.reload(bad);
    const off = await cmd(admin, bad, { kind: 'pause' });
    expect(off.statusCode).toBe(409);
    expect(off.json().error).toBe('Printer is not connected');
    expect(actions().filter((a) => a === 'printer_command')).toEqual([]);
  });
});

describe('driver availability on create', () => {
  it('rejects a driver with no registered factory and a config failing the driver schema', async () => {
    // Every allowed driver is registered by default: leave one out.
    const { bambu: _bambu, ...factories } = defaultFactories();
    const { admin, adminId } = await boot(factories);
    const res = await app.inject({
      method: 'POST', url: '/api/printers', headers: { cookie: admin },
      payload: { name: 'X', driver: 'bambu', config: {}, ownerUserIds: [adminId] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/not available/);
    // Moonraker is registered: its config schema rejects a host with a scheme.
    const mr = await app.inject({
      method: 'POST', url: '/api/printers', headers: { cookie: admin },
      payload: { name: 'X', driver: 'moonraker', config: { host: 'http://printer.lan' }, ownerUserIds: [adminId] },
    });
    expect(mr.statusCode).toBe(400);
    expect(mr.json().error).toMatch(/host/);
    const bad = await mkPrinter(admin, [adminId], { config: { profile: 'nope' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/profile/);
    expect(db.select().from(printers).all()).toHaveLength(0);
  });
});

describe('secrets on create', () => {
  it('a driver with a secrets schema (bambu) needs its secrets: none → 400 with the schema message, nothing stored', async () => {
    const { admin, adminId } = await boot();
    const create = (extra: Record<string, unknown>) =>
      app.inject({
        method: 'POST', url: '/api/printers', headers: { cookie: admin },
        payload: { name: 'H2C', driver: 'bambu', config: { host: '192.168.1.20' }, ownerUserIds: [adminId], ...extra },
      });
    const none = await create({});
    expect(none.statusCode).toBe(400);
    expect(none.json().error).toBe(
      'Invalid secrets for driver "bambu": serial: serial: 10–20 letters/digits as shown on the printer; accessCode: access code: the 8 characters shown on the printer',
    );
    expect(db.select().from(printers).all()).toHaveLength(0);
    const ok = await create({ secrets: { serial: '31B000000000001', accessCode: '12345678' } });
    expect(ok.statusCode).toBe(201);
    // A driver whose secrets are all optional (moonraker) is still created without any.
    const mr = await app.inject({
      method: 'POST', url: '/api/printers', headers: { cookie: admin },
      payload: { name: 'V', driver: 'moonraker', config: { host: 'printer.lan' }, ownerUserIds: [adminId] },
    });
    expect(mr.statusCode).toBe(201);
  });
});

describe('driver lifecycle off the request path', () => {
  type Factory = import('@printhub/drivers').DriverFactory;
  const fakeFactory = (start: () => Promise<void>, seen: Record<string, string>[] = []): Factory =>
    ((p) => {
      seen.push(p.secrets);
      return {
        printerId: p.id,
        start,
        stop: async () => {},
        snapshot: () => offlineSnapshot(p.id),
        command: async () => {},
        onSnapshot: () => () => {},
      };
    }) as Factory;

  async function bootWith(factory: Factory) {
    const config = testConfig();
    db = openDb(config.dataDir);
    app = await buildApp({ config, db, driverFactories: { sim: factory } });
    await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
    const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
    const adminId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
    return { admin, adminId };
  }

  it('POST /api/printers returns 201 without waiting for the driver to connect', async () => {
    const { admin, adminId } = await bootWith(fakeFactory(() => new Promise<void>(() => {})));
    const res = await Promise.race([
      mkPrinter(admin, [adminId]),
      new Promise<null>((r) => setTimeout(() => r(null), 1000)),
    ]);
    expect(res?.statusCode).toBe(201);
  });

  it('PUT /api/printers/:id/secrets reloads the driver with the new secrets', async () => {
    const seen: Record<string, string>[] = [];
    const { admin, adminId } = await bootWith(fakeFactory(async () => {}, seen));
    const id = (await mkPrinter(admin, [adminId], { secrets: { apiKey: 'old' } })).json().id;
    await vi.waitFor(() => expect(seen.at(-1)).toEqual({ apiKey: 'old' }));
    const res = await app.inject({
      method: 'PUT', url: `/api/printers/${id}/secrets`, headers: { cookie: admin }, payload: { apiKey: 'new' },
    });
    expect(res.statusCode).toBe(204);
    await vi.waitFor(() => expect(seen.at(-1)).toEqual({ apiKey: 'new' }));
  });
});

describe('size caps and secrets schema', () => {
  const strictFactory = Object.assign(
    (p: { id: string }) => ({ ...(simDriverFactory as any)({ id: p.id, config: { profile: 'creator5pro' }, secrets: {} }) }),
    { secretsSchema: z.object({ serial: z.string().min(3, 'serial is too short') }) },
  ) as unknown as DriverFactory;

  it('rejects a config over 4 KiB on create', async () => {
    const { admin, adminId } = await boot();
    const res = await mkPrinter(admin, [adminId], { config: { profile: 'creator5pro', pad: 'x'.repeat(5 * 1024) } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('config is too large (max 4 KiB)');
  });

  it('rejects too many secret keys and oversized values on PUT /secrets', async () => {
    const { admin, adminId } = await boot();
    const id = (await mkPrinter(admin, [adminId])).json().id;
    const putSecrets = (body: object) =>
      app.inject({ method: 'PUT', url: `/api/printers/${id}/secrets`, headers: { cookie: admin }, payload: body });
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']));
    expect((await putSecrets(many)).statusCode).toBe(400);
    expect((await putSecrets({ k: 'x'.repeat(1025) })).statusCode).toBe(400);
    expect((await putSecrets({ ['k'.repeat(65)]: 'v' })).statusCode).toBe(400);
    expect((await putSecrets({ k: 'x'.repeat(1024) })).statusCode).toBe(204);
  });

  it('runs the factory secretsSchema on create and PUT', async () => {
    await app?.close();
    ({ app, db } = await testApp({}, { driverFactories: { sim: strictFactory } }));
    await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
    const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
    const adminId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
    const bad = await mkPrinter(admin, [adminId], { secrets: { serial: 'x' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('serial is too short');
    const ok = await mkPrinter(admin, [adminId], { secrets: { serial: 'abcdef' } });
    expect(ok.statusCode).toBe(201);
    const put = await app.inject({ method: 'PUT', url: `/api/printers/${ok.json().id}/secrets`, headers: { cookie: admin }, payload: { serial: 'x' } });
    expect(put.statusCode).toBe(400);
    expect(put.json().error).toContain('serial is too short');
  });
});
