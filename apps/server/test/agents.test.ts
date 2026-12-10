import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { eq } from 'drizzle-orm';
import type { AgentSummary, PrinterSnapshot } from '@printhub/shared';
import { CommandStateError, offlineSnapshot } from '@printhub/drivers';
import { agents, auditLog, users } from '../src/db/schema.js';
import type { BusEvent } from '../src/bus/event-bus.js';
import type { Db } from '../src/db/client.js';
import { testApp } from './helpers.js';
import { TestAgent } from './support/test-agent.js';

const PASSWORD = 'correct horse battery';
let app: FastifyInstance;
let db: Db;
const agentsOpen: TestAgent[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const a of agentsOpen.splice(0)) a.close();
  for (const s of sockets.splice(0)) s.terminate();
  await app?.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

async function boot() {
  ({ app, db } = await testApp());
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const admin = cookieOf(
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }),
  );
  const adminId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
  return { admin, adminId };
}

async function addUser(admin: string, name: string): Promise<{ id: string; cookie: string }> {
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: admin }, payload: {} });
  const res = await app.inject({
    method: 'POST',
    url: `/api/invites/${inv.json().token}/accept`,
    payload: { username: name, password: PASSWORD },
  });
  return { id: res.json().id, cookie: cookieOf(res) };
}

async function mkAgent(admin: string, name = 'garage-pc'): Promise<{ id: string; key: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie: admin }, payload: { name } });
  expect(res.statusCode).toBe(201);
  return { id: res.json().agent.id, key: res.json().key };
}

const MOONRAKER = { host: 'printer.lan', port: 7125, tls: false };

async function mkPrinter(
  admin: string,
  ownerId: string,
  opts: { name?: string; agentId?: string; driver?: string; config?: object; secrets?: Record<string, string> } = {},
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie: admin },
    payload: {
      name: opts.name ?? 'P',
      driver: opts.driver ?? 'sim',
      config: opts.config ?? { profile: 'creator5pro' },
      ...(opts.secrets ? { secrets: opts.secrets } : {}),
      ownerUserIds: [ownerId],
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
    },
  });
  expect(res.statusCode).toBe(201);
  const id = res.json().id as string;
  await app.drivers.reload(id); // queued behind the route's reload: the driver is running when this resolves
  return id;
}

async function agent(key: string | null, opts = {}): Promise<TestAgent> {
  const a = await TestAgent.connect(app, key, opts);
  agentsOpen.push(a);
  return a;
}

const listAgents = async (admin: string): Promise<AgentSummary[]> =>
  (await app.inject({ method: 'GET', url: '/api/admin/agents', headers: { cookie: admin } })).json();

const setAccess = (cookie: string, pid: string, uid: string, role: string | null, estop = false) =>
  app.inject({ method: 'PUT', url: `/api/printers/${pid}/access/${uid}`, headers: { cookie }, payload: { role, estop } });

const cmd = (cookie: string, pid: string, body: object) =>
  app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie }, payload: body });

function idleSnapshot(printerId: string): PrinterSnapshot {
  const s = offlineSnapshot(printerId);
  return { ...s, state: 'idle', bedClear: true, info: { firmware: 'Klipper v0.12', latencyMs: 5, model: null } };
}

type LiveMsg = { type: string; snapshot?: PrinterSnapshot };
async function live(cookie: string): Promise<LiveMsg[]> {
  const msgs: LiveMsg[] = [];
  const ws = await app.injectWS('/api/live', { headers: { cookie } }, {
    onInit: (s) => s.on('message', (d) => msgs.push(JSON.parse(d.toString()))),
  });
  sockets.push(ws);
  return msgs;
}

describe('agent registry', () => {
  it('create agent → key shown once; GET lists it without the key', async () => {
    const { admin } = await boot();
    const bob = await addUser(admin, 'bob');
    expect((await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie: bob.cookie }, payload: { name: 'x' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/admin/agents', headers: { cookie: bob.cookie } })).statusCode).toBe(403);

    const res = await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie: admin }, payload: { name: 'garage-pc' } });
    expect(res.statusCode).toBe(201);
    const { agent: summary, key } = res.json();
    expect(key).toMatch(/^pha_[A-Za-z0-9_-]{43}$/);
    expect(summary).toEqual({
      id: expect.any(String),
      name: 'garage-pc',
      connected: false,
      lastSeenAt: null,
      version: null,
      platform: null,
      printerCount: 0,
      canPrint: null,
      canUpdate: null,
      autoUpdate: true,
      updateTo: null,
      update: null,
      busyPrinters: 0,
    });

    const row = db.select().from(agents).where(eq(agents.id, summary.id)).get()!;
    expect(row.keyHash).toBe(createHash('sha256').update(key).digest('hex'));

    const list = await app.inject({ method: 'GET', url: '/api/admin/agents', headers: { cookie: admin } });
    expect(list.json()).toEqual([summary]);
    expect(list.body).not.toContain(key);
    expect(list.body).not.toContain(row.keyHash);

    const audits = db.select().from(auditLog).where(eq(auditLog.action, 'agent_created')).all();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.detailJson).not.toContain(key.slice(4));
    expect(audits[0]!.detailJson).not.toContain(row.keyHash);

    // names are unique among live agents
    expect((await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie: admin }, payload: { name: 'garage-pc' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie: admin }, payload: { name: ' ' } })).statusCode).toBe(400);
  });

  it('POST /api/printers accepts an existing agentId and rejects unknown or deleted agents', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const gone = await mkAgent(admin, 'old-pc');
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/agents/${gone.id}`, headers: { cookie: admin } })).statusCode).toBe(204);
    const post = (agentId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/printers',
        headers: { cookie: admin },
        payload: { name: 'P', driver: 'sim', config: { profile: 'creator5pro' }, ownerUserIds: [adminId], agentId },
      });
    expect((await post('nope')).statusCode).toBe(400);
    expect((await post(gone.id)).statusCode).toBe(400);
    expect((await post(a.id)).statusCode).toBe(201);
    expect((await listAgents(admin)).map((x) => [x.name, x.printerCount])).toEqual([['garage-pc', 1]]);
  });

  it('delete agent with printers → 409', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    const del = await app.inject({ method: 'DELETE', url: `/api/admin/agents/${a.id}`, headers: { cookie: admin } });
    expect(del.statusCode).toBe(409);
    expect(del.json().error).toMatch(/printers/i);

    const conn = await agent(a.key);
    await conn.handshake();
    await app.inject({ method: 'DELETE', url: `/api/printers/${pid}`, headers: { cookie: admin } });
    await conn.next('unassign', (m) => m.printerId === pid);
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/agents/${a.id}`, headers: { cookie: admin } })).statusCode).toBe(204);
    expect((await conn.closed()).code).toBe(4003);
    await expect(TestAgent.connect(app, a.key)).rejects.toThrow(/401/);
    expect(await listAgents(admin)).toEqual([]);
    expect(db.select().from(agents).where(eq(agents.id, a.id)).get()!.revokedAt).not.toBeNull();
    expect(db.select().from(auditLog).where(eq(auditLog.action, 'agent_deleted')).all()).toHaveLength(1);
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/agents/${a.id}`, headers: { cookie: admin } })).statusCode).toBe(404);
    // a deleted PC's name can be reused
    await mkAgent(admin, 'garage-pc');
  });
});

describe('agent connection', () => {
  it('agent connects with its key and receives welcome with exactly its printers incl. decrypted secrets', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin, 'garage-pc');
    const b = await mkAgent(admin, 'office-pc');
    const pa = await mkPrinter(admin, adminId, { name: 'A', agentId: a.id, driver: 'moonraker', config: MOONRAKER, secrets: { apiKey: 'sekrit-a' } });
    await mkPrinter(admin, adminId, { name: 'B', agentId: b.id, driver: 'moonraker', config: MOONRAKER, secrets: { apiKey: 'sekrit-b' } });
    await mkPrinter(admin, adminId, { name: 'Local' });

    const conn = await agent(a.key);
    conn.hello({ version: '1.2.3', platform: 'win32-x64' });
    const welcome = await conn.next('welcome');
    expect(welcome).toEqual({
      type: 'welcome',
      agentId: a.id,
      printers: [{ id: pa, driver: 'moonraker', config: MOONRAKER, secrets: { apiKey: 'sekrit-a' } }],
      features: ['missed', 'console'],
    });
    expect(conn.invalid).toEqual([]);

    const summary = (await listAgents(admin)).find((x) => x.id === a.id)!;
    expect(summary).toMatchObject({ connected: true, version: '1.2.3', platform: 'win32-x64', printerCount: 1 });
    expect(summary.lastSeenAt).toEqual(expect.any(String));
    expect((await listAgents(admin)).find((x) => x.id === b.id)!.connected).toBe(false);

    // a printer added while connected is assigned live, with its secrets, to this agent only
    const pa2 = await mkPrinter(admin, adminId, { name: 'A2', agentId: a.id, secrets: { token: 't2' } });
    const assign = await conn.next('assign', (m) => m.printer.id === pa2);
    expect(assign.printer).toEqual({ id: pa2, driver: 'sim', config: { profile: 'creator5pro' }, secrets: { token: 't2' } });
    expect(conn.of('assign').map((m) => m.printer.id)).toEqual([pa2]);
  });

  it('wrong key, revoked agent, or a key rotated out → 401 before upgrade; rotating closes the live connection', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id, secrets: { apiKey: 'sekrit' } });
    await expect(TestAgent.connect(app, null)).rejects.toThrow(/401/);
    await expect(TestAgent.connect(app, 'pha_' + 'A'.repeat(43))).rejects.toThrow(/401/);
    await expect(TestAgent.connect(app, a.key.slice(0, -1))).rejects.toThrow(/401/);
    const basic = await app.inject({ method: 'GET', url: '/api/agent/connect', headers: { authorization: `Basic ${a.key}` } });
    expect(basic.statusCode).toBe(401);

    const conn = await agent(a.key);
    expect((await conn.handshake()).printers.map((p) => p.id)).toEqual([pid]);
    const before = conn.messages.length;
    const rot = await app.inject({ method: 'POST', url: `/api/admin/agents/${a.id}/rotate-key`, headers: { cookie: admin } });
    expect(rot.statusCode).toBe(200);
    const { key: newKey } = rot.json();
    expect(newKey).toMatch(/^pha_/);
    expect(newKey).not.toBe(a.key);
    expect((await conn.closed()).code).toBe(4003);
    // nothing (in particular no assign/welcome with secrets) reaches the old connection after rotation
    const p2 = await mkPrinter(admin, adminId, { name: 'P2', agentId: a.id, secrets: { apiKey: 'sekrit2' } });
    await app.drivers.reload(pid);
    await new Promise((r) => setTimeout(r, 30));
    expect(conn.messages.length).toBe(before);
    expect(conn.of('welcome')).toHaveLength(1);
    expect(conn.of('assign')).toEqual([]);
    await expect(TestAgent.connect(app, a.key)).rejects.toThrow(/401/);
    const again = await agent(newKey);
    expect((await again.handshake()).agentId).toBe(a.id);
    const audit = db.select().from(auditLog).where(eq(auditLog.action, 'agent_key_rotated')).all();
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detailJson).not.toContain(newKey.slice(4));

    // deleted (revoked) agent: its printers must go first
    for (const id of [pid, p2]) await app.inject({ method: 'DELETE', url: `/api/printers/${id}`, headers: { cookie: admin } });
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/agents/${a.id}`, headers: { cookie: admin } })).statusCode).toBe(204);
    expect((await again.closed()).code).toBe(4003);
    await expect(TestAgent.connect(app, newKey)).rejects.toThrow(/401/);
    expect((await app.inject({ method: 'POST', url: `/api/admin/agents/${a.id}/rotate-key`, headers: { cookie: admin } })).statusCode).toBe(404);
  });

  it('rotating the key retires the connection at once: offline now, later snapshots ignored, socket terminated if the peer ignores the close', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    let server: WebSocket | undefined;
    const accept = app.agents.accept.bind(app.agents);
    vi.spyOn(app.agents, 'accept').mockImplementation((socket, row) => {
      server = socket;
      accept(socket, row);
    });
    const conn = await agent(a.key);
    await conn.handshake();
    conn.send({ type: 'snapshot', snapshot: idleSnapshot(pid) });
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().state).toBe('idle'));
    const terminate = vi.spyOn(server!, 'terminate');

    const rot = await app.inject({ method: 'POST', url: `/api/admin/agents/${a.id}/rotate-key`, headers: { cookie: admin } });
    expect(rot.statusCode).toBe(200);
    // no waiting for the close handshake
    expect(app.agents.isConnected(a.id)).toBe(false);
    expect(app.drivers.get(pid)!.snapshot()).toMatchObject({ state: 'offline', error: { code: 'AGENT_OFFLINE' } });
    expect((await listAgents(admin))[0]!.connected).toBe(false);

    // the old connection can still send while its close is pending: ignored
    conn.send({ type: 'snapshot', snapshot: idleSnapshot(pid) });
    await new Promise((r) => setTimeout(r, 50));
    expect(app.drivers.get(pid)!.snapshot().state).toBe('offline');

    // this in-process peer never completes the close handshake: the hub terminates the socket after ~1 s
    expect(server!.readyState).toBe(server!.CLOSING);
    await vi.waitFor(() => expect(server!.readyState).toBe(server!.CLOSED), { timeout: 2_000, interval: 50 });
    expect(terminate).toHaveBeenCalled();
  });

  it('a key rotated between upgrade and hello → 4003, and no welcome or assign (no secrets) is sent', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    await mkPrinter(admin, adminId, { agentId: a.id, secrets: { apiKey: 'sekrit' } });
    const conn = await agent(a.key); // upgraded with the valid key, no hello yet
    const rot = await app.inject({ method: 'POST', url: `/api/admin/agents/${a.id}/rotate-key`, headers: { cookie: admin } });
    expect(rot.statusCode).toBe(200);
    // a printer assigned in the window must not reach the pre-hello socket either
    await mkPrinter(admin, adminId, { name: 'P2', agentId: a.id, secrets: { apiKey: 'sekrit2' } });
    conn.hello();
    expect(await conn.closed()).toEqual({ code: 4003, reason: 'key revoked' });
    expect(conn.of('welcome')).toEqual([]);
    expect(conn.of('assign')).toEqual([]);
    expect(conn.messages).toEqual([]);
    expect((await listAgents(admin))[0]!).toMatchObject({ connected: false, lastSeenAt: null });
  });

  it('an agent deleted between upgrade and hello → 4003, and no welcome or assign is sent', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id, secrets: { apiKey: 'sekrit' } });
    const conn = await agent(a.key); // upgraded with the valid key, no hello yet
    // delete requires the agent to have no printers
    expect((await app.inject({ method: 'DELETE', url: `/api/printers/${pid}`, headers: { cookie: admin } })).statusCode).toBe(204);
    await app.drivers.reload(pid);
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/agents/${a.id}`, headers: { cookie: admin } })).statusCode).toBe(204);
    conn.hello();
    expect(await conn.closed()).toEqual({ code: 4003, reason: 'key revoked' });
    expect(conn.of('welcome')).toEqual([]);
    expect(conn.of('assign')).toEqual([]);
    expect(conn.messages).toEqual([]);
  });

  it('hub shutting down → a socket that has not completed hello gets 1001, not 4003', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    await mkPrinter(admin, adminId, { agentId: a.id, secrets: { apiKey: 'sekrit' } });
    // closed by the shutdown itself
    const silent = await agent(a.key);
    // says hello after the shutdown began
    const late = await agent(a.key);
    const closing = app.agents.close();
    late.hello();
    expect(await silent.closed()).toEqual({ code: 1001, reason: 'hub shutting down' });
    expect(await late.closed()).toEqual({ code: 1001, reason: 'hub shutting down' });
    expect(silent.messages).toEqual([]);
    expect(late.messages).toEqual([]);
    await closing;
  });

  it('protocol mismatch → close 4000', async () => {
    const { admin } = await boot();
    const a = await mkAgent(admin);
    const wrongVersion = await agent(a.key);
    wrongVersion.hello({ protocol: 2 });
    expect(await wrongVersion.closed()).toEqual({ code: 4000, reason: 'protocol mismatch' });
    expect(wrongVersion.of('welcome')).toEqual([]);

    const notHello = await agent(a.key);
    notHello.send({ type: 'snapshot', snapshot: idleSnapshot('x') });
    expect((await notHello.closed()).code).toBe(4000);

    const garbage = await agent(a.key);
    garbage.ws.send('not json');
    expect((await garbage.closed()).code).toBe(4000);

    // nothing recorded for a failed handshake
    expect((await listAgents(admin))[0]!.lastSeenAt).toBeNull();
  });

  it('no hello within 10 s → close 4000', async () => {
    const { admin } = await boot();
    const a = await mkAgent(admin);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const silent = await agent(a.key);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(silent.closeInfo).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(silent.closeInfo).toEqual({ code: 4000, reason: 'hello timeout' }));
  });

  it('second connection with same key replaces the first', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    const first = await agent(a.key);
    await first.handshake();
    first.send({ type: 'snapshot', snapshot: idleSnapshot(pid) });
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().state).toBe('idle'));

    const second = await agent(a.key);
    const welcome = await second.handshake();
    expect(welcome.printers.map((p) => p.id)).toEqual([pid]);
    expect(await first.closed()).toEqual({ code: 4001, reason: 'replaced by a newer connection' });
    // the replaced connection's close does not take the agent offline
    await new Promise((r) => setTimeout(r, 30));
    expect((await listAgents(admin))[0]!.connected).toBe(true);
    expect(app.drivers.get(pid)!.snapshot().error?.code).not.toBe('AGENT_OFFLINE');
    // and only the new connection is listened to
    second.send({ type: 'snapshot', snapshot: { ...idleSnapshot(pid), state: 'printing' } });
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().state).toBe('printing'));
  });
});

describe('remote printers', () => {
  it("snapshot from agent reaches a viewer's /api/live; a user without view never gets it", async () => {
    const { admin, adminId } = await boot();
    const viewer = await addUser(admin, 'vera');
    const outsider = await addUser(admin, 'otto');
    const a = await mkAgent(admin);
    const b = await mkAgent(admin, 'other-pc');
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    const other = await mkPrinter(admin, adminId, { agentId: b.id });
    await setAccess(admin, pid, viewer.id, 'viewer');

    const vMsgs = await live(viewer.cookie);
    const oMsgs = await live(outsider.cookie);
    await vi.waitFor(() => expect(vMsgs.some((m) => m.snapshot?.printerId === pid)).toBe(true));
    // while the agent is away, the viewer sees why
    expect(vMsgs.find((m) => m.snapshot?.printerId === pid)!.snapshot!.error).toEqual({
      code: 'AGENT_OFFLINE',
      message: 'garage-pc agent is not connected',
      action: 'Check that the Printhub agent is running on that PC',
    });

    const conn = await agent(a.key);
    await conn.handshake();
    conn.send({ type: 'snapshot', snapshot: idleSnapshot(pid) });
    // an agent cannot report status for a printer it does not run
    conn.send({ type: 'snapshot', snapshot: { ...idleSnapshot(other), state: 'printing' } });
    await vi.waitFor(() =>
      expect(vMsgs.some((m) => m.snapshot?.printerId === pid && m.snapshot.state === 'idle')).toBe(true),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(oMsgs.filter((m) => m.type === 'snapshot')).toEqual([]);
    expect(app.drivers.get(other)!.snapshot().state).toBe('offline');
    expect(app.drivers.get(other)!.snapshot().error?.code).toBe('AGENT_OFFLINE');
  });

  it('printer changes the agent saw while away are published for its own printers only, corrected for its clock', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const b = await mkAgent(admin, 'other-pc');
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    const other = await mkPrinter(admin, adminId, { agentId: b.id });
    const missed: Extract<BusEvent, { type: 'snapshotsMissed' }>[] = [];
    const liveSnaps: PrinterSnapshot[] = [];
    app.bus.subscribe((e) => {
      if (e.type === 'snapshotsMissed') missed.push(e);
      if (e.type === 'snapshot' && e.snapshot.state === 'printing') liveSnaps.push(e.snapshot);
    });

    const conn = await agent(a.key);
    await conn.handshake();
    const printing = (printerId: string): PrinterSnapshot => ({ ...idleSnapshot(printerId), state: 'printing' });
    // a printer this agent does not run: nothing is published
    conn.send({ type: 'missed', printerId: other, sentAt: new Date().toISOString(), snapshots: [printing(other)] });
    // the agent's clock runs 1 h ahead of the hub's
    const ahead = 3_600_000;
    conn.send({
      type: 'missed',
      printerId: pid,
      sentAt: new Date(Date.now() + ahead).toISOString(),
      snapshots: [printing(pid), printing(other)],
    });
    await vi.waitFor(() => expect(missed).toHaveLength(1));
    expect(missed[0]!.printerId).toBe(pid);
    // only the snapshots of the printer the message is about
    expect(missed[0]!.snapshots.map((s) => s.printerId)).toEqual([pid]);
    expect(missed[0]!.offsetMs).toBeGreaterThan(-ahead - 1000);
    expect(missed[0]!.offsetMs).toBeLessThanOrEqual(-ahead + 1000);
    await new Promise((r) => setTimeout(r, 30));
    expect(missed).toHaveLength(1);
    // replayed snapshots are not live
    expect(liveSnaps).toEqual([]);
  });

  it('command from an operator/owner reaches the agent and its result maps to 202/409', async () => {
    const { admin, adminId } = await boot();
    const op = await addUser(admin, 'olga');
    const viewer = await addUser(admin, 'vera');
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    await setAccess(admin, pid, op.id, 'operator');
    await setAccess(admin, pid, viewer.id, 'viewer');

    // agent offline → 409 with the reason
    const offline = await cmd(admin, pid, { kind: 'pause' });
    expect(offline.statusCode).toBe(409);
    expect(offline.json().error).toBe('garage-pc agent is not connected');

    const conn = await agent(a.key);
    await conn.handshake();

    const reply = async (cookie: string, body: object, result: object) => {
      const pending = cmd(cookie, pid, body);
      const sent = await conn.next('command', (m) => !answered.has(m.reqId));
      answered.add(sent.reqId);
      conn.send({ type: 'result', reqId: sent.reqId, ...result });
      return { sent, res: await pending };
    };
    const answered = new Set<string>();

    const ok = await reply(op.cookie, { kind: 'confirmBedClear' }, { ok: true });
    expect(ok.sent).toMatchObject({ printerId: pid, cmd: { kind: 'confirmBedClear' } });
    expect(ok.res.statusCode).toBe(202);

    const state = await reply(admin, { kind: 'pause' }, { ok: false, error: { kind: 'state', message: 'Cannot pause while idle' } });
    expect(state.res.statusCode).toBe(409);
    expect(state.res.json().error).toBe('Cannot pause while idle');

    const unsupported = await reply(admin, { kind: 'setLight', on: true }, { ok: false, error: { kind: 'unsupported', message: 'no light' } });
    expect(unsupported.res.statusCode).toBe(409);

    const other = await reply(admin, { kind: 'setSpeed', pct: 120 }, { ok: false, error: { kind: 'other', message: 'boom' } });
    expect(other.res.statusCode).toBe(500);

    // permission is checked at the hub: nothing reaches the agent
    expect((await cmd(viewer.cookie, pid, { kind: 'pause' })).statusCode).toBe(403);
    expect((await cmd(op.cookie, pid, { kind: 'setTemp', target: 'bed', celsius: 60 })).statusCode).toBe(403);
    expect(conn.of('command')).toHaveLength(4);
    const audited = db.select().from(auditLog).where(eq(auditLog.action, 'printer_command')).all();
    expect(audited.map((r) => JSON.parse(r.detailJson!).kind)).toEqual(['confirmBedClear']);
  });

  it("an agent's console lines reach the owner's live socket and the console route; an agent without the feature is not sent console commands", async () => {
    const { admin, adminId } = await boot();
    const viewer = await addUser(admin, 'vera');
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    await setAccess(admin, pid, viewer.id, 'viewer');
    const conn = await agent(a.key);
    await conn.handshake();
    const ownerMsgs = await live(admin);
    const viewerMsgs = await live(viewer.cookie);
    conn.send({ type: 'console', printerId: pid, reset: true, lines: [{ t: 1, kind: 'response', text: '// ready' }] });
    conn.send({ type: 'console', printerId: pid, reset: false, lines: [{ t: 2, kind: 'command', text: 'G28' }] });
    await vi.waitFor(() => expect(ownerMsgs.filter((m) => m.type === 'console')).toHaveLength(2));
    expect(viewerMsgs.filter((m) => m.type === 'console')).toEqual([]);
    const got = await app.inject({ method: 'GET', url: `/api/printers/${pid}/console`, headers: { cookie: admin } });
    expect(got.json().lines.map((l: { text: string }) => l.text)).toEqual(['// ready', 'G28']);

    const refused = await cmd(admin, pid, { kind: 'gcode', script: 'G28' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe('Update the Printhub agent on garage-pc to use this');
    expect((await cmd(admin, pid, { kind: 'home', axes: [] })).statusCode).toBe(409);
    expect((await cmd(admin, pid, { kind: 'jog', axis: 'x', mm: 0 })).statusCode).toBe(400);
    expect((await cmd(admin, pid, { kind: 'jog', axis: 'x', mm: 101 })).statusCode).toBe(400);
    expect(conn.of('command')).toEqual([]);
  });

  it('an agent that never answers a command → CommandStateError after 10 s', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    const conn = await agent(a.key);
    await conn.handshake();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = app.drivers.get(pid)!.command({ kind: 'pause' });
    const caught = pending.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await caught;
    expect(err).toBeInstanceOf(CommandStateError);
    expect((err as Error).message).toBe('Agent did not respond');
    // a late answer is ignored
    const sent = await conn.next('command');
    conn.send({ type: 'result', reqId: sent.reqId, ok: true });
  });

  it('agent disconnect → its printers offline with AGENT_OFFLINE within 30 s', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const hung = await agent(a.key, { pong: false });
    await hung.handshake();
    hung.send({ type: 'snapshot', snapshot: idleSnapshot(pid) });
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().state).toBe('idle'));

    const published: PrinterSnapshot[] = [];
    app.bus.subscribe((e) => {
      if (e.type === 'snapshot' && e.snapshot.printerId === pid) published.push(e.snapshot);
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(app.drivers.get(pid)!.snapshot().state).toBe('idle'); // one missed pong is not dead yet
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().error?.code).toBe('AGENT_OFFLINE'));
    expect(published.at(-1)).toMatchObject({ state: 'offline', error: { code: 'AGENT_OFFLINE' } });
    expect((await listAgents(admin))[0]!.connected).toBe(false);

    // a clean close is noticed immediately
    vi.useRealTimers();
    const conn = await agent(a.key);
    await conn.handshake();
    conn.send({ type: 'snapshot', snapshot: idleSnapshot(pid) });
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().state).toBe('idle'));
    conn.close();
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().error?.code).toBe('AGENT_OFFLINE'));
  });

  it('hub shutdown does not unassign printers on the agent', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    await mkPrinter(admin, adminId, { agentId: a.id });
    const conn = await agent(a.key);
    await conn.handshake();
    await app.close();
    // a clean 1001 (not a dropped socket), answered before app.close() resolved
    expect(conn.closeInfo).toEqual({ code: 1001, reason: 'hub shutting down' });
    expect(conn.of('unassign')).toEqual([]);
  });
});

describe('camera transport (hub side, used by the camera routes)', () => {
  it('requestFrame round-trips through the agent', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    const conn = await agent(a.key);
    await conn.handshake();
    const frame = app.agents.requestFrame(a.id, pid, 'main');
    const req = await conn.next('frameRequest');
    expect(req).toMatchObject({ printerId: pid, cameraId: 'main' });
    conn.send({ type: 'frame', reqId: req.reqId, jpegBase64: Buffer.from('jpeg!').toString('base64') });
    expect((await frame).toString()).toBe('jpeg!');

    const failing = app.agents.requestFrame(a.id, pid, 'main').catch((e: unknown) => e);
    const req2 = await conn.next('frameRequest', (m) => m.reqId !== req.reqId);
    conn.send({ type: 'frame', reqId: req2.reqId, error: 'Camera unavailable' });
    expect(await failing).toBeInstanceOf(Error);
  });

  it('openStream hands over the socket the agent dials with its key; other keys and unknown ids are refused', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const b = await mkAgent(admin, 'other-pc');
    const pid = await mkPrinter(admin, adminId, { agentId: a.id });
    const conn = await agent(a.key);
    await conn.handshake();
    const opening = app.agents.openStream(a.id, pid, 'main');
    const msg = await conn.next('openStream');
    expect(msg).toMatchObject({ printerId: pid, cameraId: 'main', streamId: expect.any(String) });
    const url = `/api/agent/streams/${msg.streamId}`;
    await expect(app.injectWS(url)).rejects.toThrow(/401/);
    await expect(app.injectWS(url, { headers: { authorization: `Bearer ${b.key}` } })).rejects.toThrow(/404/);
    await expect(app.injectWS('/api/agent/streams/nope', { headers: { authorization: `Bearer ${a.key}` } })).rejects.toThrow(/404/);

    const agentSide = await app.injectWS(url, { headers: { authorization: `Bearer ${a.key}` } });
    sockets.push(agentSide);
    const hubSide = await opening;
    expect(hubSide.isPaused).toBe(true); // handed over paused: nothing is lost before the caller listens
    const got = new Promise<string>((r) => hubSide.once('message', (d) => r(String(d))));
    hubSide.resume();
    agentSide.send('hello from go2rtc');
    expect(await got).toBe('hello from go2rtc');
    // single use
    await expect(app.injectWS(url, { headers: { authorization: `Bearer ${a.key}` } })).rejects.toThrow(/404/);
    hubSide.terminate();
  });
});
