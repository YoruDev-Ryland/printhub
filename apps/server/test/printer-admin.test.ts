import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { moonrakerConfigSchema, offlineSnapshot, type DriverFactory } from '@printhub/drivers';
import { auditLog, users } from '../src/db/schema.js';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db/client.js';
import { testConfig } from './helpers.js';
import { TestAgent } from './support/test-agent.js';

const PASSWORD = 'correct horse battery';
let app: FastifyInstance;
let db: Db;
const agentsOpen: TestAgent[] = [];

afterEach(async () => {
  for (const a of agentsOpen.splice(0)) a.close();
  await app?.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

type Created = { id: string; config: unknown; secrets: Record<string, string>; stopped: boolean };

async function boot() {
  const created: Created[] = [];
  const spy = ((p: { id: string; config: unknown; secrets: Record<string, string> }) => {
    const rec: Created = { id: p.id, config: p.config, secrets: p.secrets, stopped: false };
    created.push(rec);
    return {
      printerId: p.id,
      start: async () => {},
      stop: async () => { rec.stopped = true; },
      snapshot: () => offlineSnapshot(p.id),
      command: async () => {},
      onSnapshot: () => () => {},
    };
  }) as unknown as DriverFactory;
  Object.assign(spy, { configSchema: moonrakerConfigSchema });
  const config = testConfig();
  db = openDb(config.dataDir);
  app = await buildApp({ config, db, driverFactories: { sim: spy, moonraker: spy } });
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const adminId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
  return { admin, adminId, created };
}

async function addUser(admin: string, name: string) {
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: admin }, payload: {} });
  const res = await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username: name, password: PASSWORD } });
  return { id: res.json().id as string, cookie: cookieOf(res) };
}

const HOST = { host: 'printer.lan', port: 7125, tls: false };

async function mkPrinter(admin: string, owners: string[], extra: object = {}) {
  const res = await app.inject({
    method: 'POST', url: '/api/printers', headers: { cookie: admin },
    payload: { name: 'P1', driver: 'moonraker', config: HOST, secrets: { apiKey: 'KEY-OLD' }, ownerUserIds: owners, ...extra },
  });
  expect(res.statusCode).toBe(201);
  await app.drivers.reload(res.json().id);
  return res.json().id as string;
}

const patch = (cookie: string, id: string, body: object) =>
  app.inject({ method: 'PATCH', url: `/api/printers/${id}`, headers: { cookie }, payload: body });
const get = (cookie: string, url: string) => app.inject({ url, headers: { cookie } });

async function mkAgent(admin: string, name = 'garage-pc') {
  const res = await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie: admin }, payload: { name } });
  return { id: res.json().agent.id as string, key: res.json().key as string };
}

describe('GET /api/printers/:id/temps', () => {
  it('404 without a grant, samples with view', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const id = await mkPrinter(admin, [adminId]);
    expect((await get(bob.cookie, `/api/printers/${id}/temps`)).statusCode).toBe(404);
    const ok = await get(admin, `/api/printers/${id}/temps`);
    expect(ok.statusCode).toBe(200);
    expect(Array.isArray(ok.json())).toBe(true);
  });
});

describe('GET /api/printers/:id/hotends', () => {
  it('404 without a grant, recorded hotends with view', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const id = await mkPrinter(admin, [adminId]);
    const hotend = { serial: 'HA0001', mountedOn: 0, typeCode: 'HS01', diameterMm: 0.4, runtimeS: 3600, filamentId: null, colorHex: null, raw: { tm: null, wear: null, stat: null } };
    app.bus.publish({ type: 'snapshot', snapshot: { ...offlineSnapshot(id), state: 'idle', hotends: [hotend] } });
    expect((await get(bob.cookie, `/api/printers/${id}/hotends`)).statusCode).toBe(404);
    const ok = await get(admin, `/api/printers/${id}/hotends`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual([expect.objectContaining({ serial: 'HA0001', runtimeS: 3600, mountedOn: 0 })]);
  });
});

describe('GET /api/printers/:id/config', () => {
  it('returns config and secret names only; manage required', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const id = await mkPrinter(admin, [adminId]);
    await app.inject({ method: 'PUT', url: `/api/printers/${id}/access/${bob.id}`, headers: { cookie: admin }, payload: { role: 'operator', estop: false } });
    expect((await get(bob.cookie, `/api/printers/${id}/config`)).statusCode).toBe(403);
    const res = await get(admin, `/api/printers/${id}/config`);
    expect(res.json()).toEqual({ name: 'P1', driver: 'moonraker', agent: null, model: null, config: HOST, secretKeys: ['apiKey'], requireApproval: true, discordShared: false, timelapse: false, hasDiscordWebhook: false, sharedDiscordConfigured: false });
    expect(res.body).not.toContain('KEY-OLD');
    await patch(admin, id, { name: 'Renamed' });
    expect(JSON.stringify(db.select().from(auditLog).all())).not.toContain('KEY-OLD');
  });
});

describe('PATCH /api/printers/:id', () => {
  it('permissions: operator 403, owner non-admin setting agentId 403, no grant 404', async () => {
    const { admin, adminId } = await boot();
    const op = await addUser(admin, 'op');
    const owner = await addUser(admin, 'owner');
    const stranger = await addUser(admin, 'stranger');
    const id = await mkPrinter(admin, [owner.id]);
    await app.inject({ method: 'PUT', url: `/api/printers/${id}/access/${op.id}`, headers: { cookie: owner.cookie }, payload: { role: 'operator', estop: false } });
    expect((await patch(op.cookie, id, { name: 'x' })).statusCode).toBe(403);
    expect((await patch(owner.cookie, id, { agentId: null })).statusCode).toBe(403);
    expect((await patch(stranger.cookie, id, { name: 'x' })).statusCode).toBe(404);
    expect((await patch(admin, id, { name: 'x' })).statusCode).toBe(404); // admin without a grant has no printer powers
    const ok = await patch(owner.cookie, id, { name: 'Renamed' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ id, name: 'Renamed', driver: 'moonraker', grant: { role: 'owner', estop: false }, agent: null, timelapse: false, activeJob: null });
    const row = db.select().from(auditLog).where(eq(auditLog.action, 'printer_updated')).all();
    expect(row.map((r) => JSON.parse(r.detailJson!))).toEqual([{ fields: ['name'] }]);
    void adminId;
  });

  it('moving a printer to another agent needs site admin AND manage: no grant 404, view only 403', async () => {
    const { admin, adminId } = await boot();
    const owner = await addUser(admin, 'owner');
    const id = await mkPrinter(admin, [owner.id]);
    const a = await mkAgent(admin);
    // The agent the admin controls must not receive the printer (or its decrypted secrets).
    const conn = await TestAgent.connect(app, a.key);
    agentsOpen.push(conn);
    await conn.handshake();

    const none = await patch(admin, id, { agentId: a.id });
    expect(none.statusCode).toBe(404);
    expect(none.json()).toEqual({ error: 'Printer not found' });
    await app.inject({ method: 'PUT', url: `/api/printers/${id}/access/${adminId}`, headers: { cookie: owner.cookie }, payload: { role: 'operator', estop: false } });
    const viewOnly = await patch(admin, id, { agentId: a.id });
    expect(viewOnly.statusCode).toBe(403);
    expect(viewOnly.json()).toEqual({ error: 'Not allowed' });
    expect((await patch(admin, id, { agentId: null })).statusCode).toBe(403);
    await new Promise((r) => setTimeout(r, 30));
    expect(conn.of('assign')).toEqual([]);
    expect(JSON.stringify(conn.messages)).not.toContain('KEY-OLD');

    // admin + owner (manage): allowed
    await app.inject({ method: 'PUT', url: `/api/printers/${id}/access/${adminId}`, headers: { cookie: owner.cookie }, payload: { role: 'owner', estop: false } });
    const ok = await patch(admin, id, { agentId: a.id });
    expect(ok.statusCode).toBe(200);
    expect((await conn.next('assign', (m) => m.printer.id === id)).printer.secrets).toEqual({ apiKey: 'KEY-OLD' });
  });

  it('validates body and config; unknown or deleted agent is 400', async () => {
    const { admin, adminId } = await boot();
    const id = await mkPrinter(admin, [adminId]);
    expect((await patch(admin, id, { config: { host: 'http://x', port: 7125, tls: false } })).statusCode).toBe(400);
    expect((await patch(admin, id, { bogus: 1 })).statusCode).toBe(400);
    expect((await patch(admin, id, {})).statusCode).toBe(400);
    expect((await patch(admin, id, { agentId: 'nope' })).statusCode).toBe(400);
    const gone = await mkAgent(admin, 'gone');
    await app.inject({ method: 'DELETE', url: `/api/admin/agents/${gone.id}`, headers: { cookie: admin } });
    expect((await patch(admin, id, { agentId: gone.id })).statusCode).toBe(400);
  });

  it('PATCH config then PUT secrets → exactly one driver runs, with the new host and key; old one stopped', async () => {
    const { admin, adminId, created } = await boot();
    const id = await mkPrinter(admin, [adminId]);
    const res = await patch(admin, id, { config: { host: 'new.lan', port: 7125, tls: false } });
    expect(res.statusCode).toBe(200);
    await app.inject({ method: 'PUT', url: `/api/printers/${id}/secrets`, headers: { cookie: admin }, payload: { apiKey: 'KEY-NEW' } });
    await app.drivers.reload(id); // queued behind both routes' reloads
    const running = created.filter((c) => !c.stopped);
    expect(running).toHaveLength(1);
    expect(running[0]!.config).toMatchObject({ host: 'new.lan' });
    expect(running[0]!.secrets).toEqual({ apiKey: 'KEY-NEW' });
  });

  it('moving a printer from built-in to an agent → agent receives assign; back → unassign', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const id = await mkPrinter(admin, [adminId]);
    const conn = await TestAgent.connect(app, a.key);
    agentsOpen.push(conn);
    await conn.handshake();
    const to = await patch(admin, id, { agentId: a.id });
    expect(to.statusCode).toBe(200);
    expect(to.json().agent).toEqual({ id: a.id, name: 'garage-pc' });
    const assign = await conn.next('assign', (m) => m.printer.id === id);
    expect(assign.printer.secrets).toEqual({ apiKey: 'KEY-OLD' });
    const back = await patch(admin, id, { agentId: null });
    expect(back.json().agent).toBeNull();
    await conn.next('unassign', (m) => m.printerId === id);
    expect((await app.inject({ url: '/api/printers', headers: { cookie: admin } })).json()[0].agent).toBeNull();
  });
});

describe('GET /api/admin/printers', () => {
  it('403 for non-admins; admins see all printers with owners, agent and myRole', async () => {
    const { admin } = await boot();
    const bob = await addUser(admin, 'bob');
    const a = await mkAgent(admin);
    const id = await mkPrinter(admin, [bob.id], { agentId: a.id });
    expect((await get(bob.cookie, '/api/admin/printers')).statusCode).toBe(403);
    const res = await get(admin, '/api/admin/printers');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { id, name: 'P1', driver: 'moonraker', agent: { id: a.id, name: 'garage-pc' }, owners: [{ id: bob.id, username: 'bob' }], myRole: null },
    ]);
    expect(res.body).not.toContain('KEY-OLD');
  });
});
