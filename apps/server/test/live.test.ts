import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { eq } from 'drizzle-orm';
import { users } from '../src/db/schema.js';
import type { Db } from '../src/db/client.js';
import { offlineSnapshot } from '@printhub/drivers';
import { createPrinter } from '../src/printers/registry.js';
import { sendLatest } from '../src/live/socket-utils.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
let app: FastifyInstance;
let db: Db;
const sockets: WebSocket[] = [];

afterEach(async () => {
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
  const token = inv.json().token;
  const res = await app.inject({
    method: 'POST',
    url: `/api/invites/${token}/accept`,
    payload: { username: name, password: PASSWORD },
  });
  return { id: res.json().id, cookie: cookieOf(res) };
}

async function mkPrinter(cookie: string, ownerUserIds: string[], name = 'P1'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie },
    payload: { name, driver: 'sim', config: { profile: 'creator5pro' }, ownerUserIds },
  });
  return res.json().id;
}

const setAccess = (cookie: string, pid: string, uid: string, role: string | null, estop = false) =>
  app.inject({
    method: 'PUT',
    url: `/api/printers/${pid}/access/${uid}`,
    headers: { cookie },
    payload: { role, estop },
  });

type Msg = { type: string; printerId?: string; snapshot?: { printerId: string } };

async function connect(cookie: string) {
  const msgs: Msg[] = [];
  let closed = false;
  const ws = await app.injectWS('/api/live', { headers: { cookie } }, {
    onInit: (s) => {
      s.on('message', (d) => msgs.push(JSON.parse(d.toString())));
      s.on('close', () => {
        closed = true;
      });
    },
  });
  sockets.push(ws);
  return { ws, msgs, isClosed: () => closed };
}

const snapshotIds = (msgs: Msg[]) => msgs.filter((m) => m.type === 'snapshot').map((m) => m.snapshot!.printerId);
const settle = () => new Promise((r) => setTimeout(r, 60));

describe('live websocket', () => {
  it('rejects an unauthenticated upgrade', async () => {
    await boot();
    await expect(app.injectWS('/api/live')).rejects.toThrow(/401/);
    await expect(app.injectWS('/api/live', { headers: { cookie: 'ph_session=bogus' } })).rejects.toThrow(/401/);
  });

  it('sends snapshots only for printers the user can view', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const visible = await mkPrinter(admin, [adminId], 'A');
    const hidden = await mkPrinter(admin, [adminId], 'B');
    await setAccess(admin, visible, bob.id, 'viewer');
    const { msgs } = await connect(bob.cookie);
    await vi.waitFor(() => expect(snapshotIds(msgs)).toEqual([visible]));
    // live updates for a hidden printer never reach bob
    app.bus.publish({ type: 'snapshot', snapshot: offlineSnapshot(hidden) });
    await settle();
    expect(snapshotIds(msgs)).toEqual([visible]);
    app.bus.publish({ type: 'snapshot', snapshot: offlineSnapshot(visible) });
    await vi.waitFor(() => expect(snapshotIds(msgs)).toEqual([visible, visible]));
  });

  it('on revoke sends removed once and no further snapshots; on regrant sends a snapshot', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const pid = await mkPrinter(admin, [adminId]);
    await setAccess(admin, pid, bob.id, 'viewer');
    const { msgs } = await connect(bob.cookie);
    await vi.waitFor(() => expect(snapshotIds(msgs)).toEqual([pid]));

    await setAccess(admin, pid, bob.id, null);
    await vi.waitFor(() => expect(msgs.filter((m) => m.type === 'removed')).toEqual([{ type: 'removed', printerId: pid }]));
    // Queue refreshes may still come (access changes affect the queue); printer messages may not.
    const printerMsgs = () => msgs.filter((m) => m.type !== 'queue');
    const n = printerMsgs().length;
    app.bus.publish({ type: 'snapshot', snapshot: offlineSnapshot(pid) });
    app.bus.publish({ type: 'grantsChanged', printerId: pid, userId: bob.id }); // no duplicate removed
    await settle();
    expect(printerMsgs().length).toBe(n);

    await setAccess(admin, pid, bob.id, 'viewer');
    await vi.waitFor(() => expect(snapshotIds(msgs)).toEqual([pid, pid]));
  });

  it('delivers a new printer to its owners and removal to viewers when it is deleted', async () => {
    const { admin, adminId } = await boot();
    const { msgs } = await connect(admin);
    const pid = await mkPrinter(admin, [adminId]);
    await vi.waitFor(() => expect(snapshotIds(msgs)).toContain(pid));
    await app.inject({ method: 'DELETE', url: `/api/printers/${pid}`, headers: { cookie: admin } });
    await vi.waitFor(() => expect(msgs).toContainEqual({ type: 'removed', printerId: pid }));
  });

  it('sends an offline snapshot for a printer whose driver failed to start, to sockets that connect later', async () => {
    const { admin, adminId } = await boot();
    const { id } = createPrinter(db, app.config.secretKey, adminId, { name: 'Ghost', driver: 'nope', config: {}, ownerUserIds: [adminId] }, app.bus);
    await app.drivers.reload(id);
    const { msgs } = await connect(admin);
    await vi.waitFor(() => expect(snapshotIds(msgs)).toEqual([id]));
    expect(msgs.find((m) => m.type === 'snapshot')!.snapshot).toMatchObject({ printerId: id, state: 'offline' });
  });

  it('tells the user when a role change keeps their view access', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const pid = await mkPrinter(admin, [adminId]);
    await setAccess(admin, pid, bob.id, 'viewer');
    const { msgs } = await connect(bob.cookie);
    await vi.waitFor(() => expect(snapshotIds(msgs)).toEqual([pid]));
    await setAccess(admin, pid, bob.id, 'operator');
    await vi.waitFor(() => expect(msgs).toContainEqual({ type: 'grantChanged', printerId: pid }));
  });

  it('closes the socket on logout, only for that session', async () => {
    const { admin } = await boot();
    const second = cookieOf(
      await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }),
    );
    const a = await connect(admin);
    const b = await connect(second);
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: admin } });
    await vi.waitFor(() => expect(a.isClosed()).toBe(true));
    await settle();
    expect(b.isClosed()).toBe(false);
  });

  it('closes all of a user’s sockets when they are disabled', async () => {
    const { admin } = await boot();
    const bob = await addUser(admin, 'bob');
    const c = await connect(bob.cookie);
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/users/${bob.id}`,
      headers: { cookie: admin },
      payload: { disabled: true },
    });
    expect(res.statusCode).toBeLessThan(300);
    await vi.waitFor(() => expect(c.isClosed()).toBe(true));
  });

  it('closes the socket with 1009 when an inbound message exceeds 64 KiB', async () => {
    const { admin } = await boot();
    const { ws, isClosed } = await connect(admin);
    const code = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    ws.send('x'.repeat(65_537));
    expect(await code).toBe(1009);
    expect(isClosed()).toBe(true);
  });

  it('sendLatest skips the send when the socket buffer is over the limit', () => {
    const send = vi.fn();
    const stub = { bufferedAmount: 2 * 1_048_576, send } as unknown as WebSocket;
    expect(sendLatest(stub, '{}')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    const ok = { bufferedAmount: 0, send } as unknown as WebSocket;
    expect(sendLatest(ok, '{}')).toBe(true);
    expect(send).toHaveBeenCalledWith('{}');
  });
});
