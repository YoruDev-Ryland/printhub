import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { eq } from 'drizzle-orm';
import { FRAME_ERROR_FFMPEG_MISSING, type PrinterSnapshot } from '@printhub/shared';
import { SIM_CAMERA_SOURCE, offlineSnapshot, simDriverFactory, type DriverFactory } from '@printhub/drivers';
import { users } from '../src/db/schema.js';
import type { Db } from '../src/db/client.js';
import { relay } from '../src/cameras/routes.js';
import { testApp } from './helpers.js';
import { TestAgent } from './support/test-agent.js';
import { FAKE_JPEG, FakeGo2rtc } from './support/fake-go2rtc.js';

const PASSWORD = 'correct horse battery';
/** A camera URL with credentials, as a Moonraker webcam might report it. Must never leave the hub or agent. */
const SECRET_SOURCE = 'http://camuser:hunter2@cam.lan:8081/stream?token=s3cretTok';

let app: FastifyInstance;
let db: Db;
/** ws://127.0.0.1:<port>: streams use real sockets (injectWS never reports a close from the other side). */
let base = '';
let fake: FakeGo2rtc | null = null;
const agentsOpen: TestAgent[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const a of agentsOpen.splice(0)) a.close();
  for (const s of sockets.splice(0)) s.terminate();
  await app?.close();
  await fake?.stop();
  fake = null;
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

/** A sim driver whose camera source carries credentials (like a real network camera). */
const secretSim: DriverFactory = Object.assign(
  (p: Parameters<DriverFactory>[0]) => {
    const d = simDriverFactory(p);
    d.cameraSource = (cam: string) => (cam === 'chamber' ? SECRET_SOURCE : null);
    return d;
  },
  { configSchema: simDriverFactory.configSchema },
);

async function boot(opts: { go2rtc?: boolean; secret?: boolean; emptyFrames?: boolean } = {}) {
  if (opts.go2rtc !== false) fake = await FakeGo2rtc.start({ emptyFrames: opts.emptyFrames });
  ({ app, db } = await testApp(
    { go2rtcUrl: fake ? fake.url : null },
    opts.secret ? { driverFactories: { sim: secretSim } } : {},
  ));
  base = (await app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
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

async function mkPrinter(admin: string, ownerId: string, agentId?: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie: admin },
    payload: { name: 'P', driver: 'sim', config: { profile: 'h2c' }, ownerUserIds: [ownerId], ...(agentId ? { agentId } : {}) },
  });
  expect(res.statusCode).toBe(201);
  const id = res.json().id as string;
  await app.drivers.reload(id);
  return id;
}

const setAccess = (cookie: string, pid: string, uid: string, role: string | null) =>
  app.inject({ method: 'PUT', url: `/api/printers/${pid}/access/${uid}`, headers: { cookie }, payload: { role, estop: false } });

const frame = (cookie: string, pid: string, cam = 'chamber') =>
  app.inject({ method: 'GET', url: `/api/printers/${pid}/cameras/${cam}/frame.jpeg`, headers: { cookie } });

/** A snapshot from an agent: an idle printer with a chamber camera. */
function agentSnapshot(printerId: string): PrinterSnapshot {
  const s = offlineSnapshot(printerId);
  return { ...s, state: 'idle', bedClear: true, capabilities: { ...s.capabilities, cameras: [{ id: 'chamber', label: 'Chamber' }] } };
}

/** An agent printer whose agent is connected and has reported its cameras. */
async function agentPrinter(admin: string, adminId: string) {
  const a = await mkAgent(admin);
  const pid = await mkPrinter(admin, adminId, a.id);
  const conn = await TestAgent.connect(base, a.key);
  agentsOpen.push(conn);
  await conn.handshake();
  conn.send({ type: 'snapshot', snapshot: agentSnapshot(pid) });
  await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().capabilities.cameras).toHaveLength(1));
  return { a, pid, conn };
}

interface CamSocket {
  ws: WebSocket;
  msgs: { data: Buffer; binary: boolean }[];
  closed: Promise<{ code: number; reason: string }>;
}

/** Opens a real WebSocket and resolves once it is open (rejects with the HTTP status if the upgrade is refused). */
function dial(url: string, headers: Record<string, string>, onInit: (ws: WebSocket) => void = () => {}): Promise<WebSocket> {
  const ws = new WebSocket(url, { headers });
  sockets.push(ws);
  onInit(ws);
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`Unexpected server response: ${res.statusCode}`)));
    ws.once('error', reject);
  });
}

async function openCam(cookie: string, pid: string, cam = 'chamber', headers: Record<string, string> = {}): Promise<CamSocket> {
  const msgs: CamSocket['msgs'] = [];
  let resolveClosed!: (v: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((r) => (resolveClosed = r));
  const ws = await dial(`${base}/api/printers/${pid}/cameras/${cam}/ws`, { cookie, ...headers }, (s) => {
    s.on('message', (data, binary) => msgs.push({ data: Buffer.from(data as Buffer), binary }));
    s.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString() }));
  });
  return { ws, msgs, closed };
}

/** Plays the agent side of an openStream: dials the stream socket with the agent key and echoes everything. */
async function agentDialsStream(conn: TestAgent, key: string, predicate: (streamId: string) => boolean = () => true) {
  const msg = await conn.next('openStream', (m) => predicate(m.streamId));
  const closeInfo: { code?: number } = {};
  const ws = await dial(`${base}/api/agent/streams/${msg.streamId}`, { authorization: `Bearer ${key}` }, (w) =>
    w.on('close', (code) => (closeInfo.code = code)),
  );
  ws.on('message', (data, binary) => ws.send(data, { binary }));
  return { ws, msg, closeInfo };
}

describe('camera frames', () => {
  it('built-in sim: viewer gets a frame; fake recorded PUT name=ph_… src=<sim source>', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const pid = await mkPrinter(admin, adminId);
    expect((await setAccess(admin, pid, bob.id, 'viewer')).statusCode).toBe(204);

    const res = await frame(bob.cookie, pid);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.rawPayload.equals(FAKE_JPEG)).toBe(true);
    expect(fake!.puts).toHaveLength(1);
    expect(fake!.puts[0]!.name).toMatch(/^ph_[a-z0-9_]+$/);
    expect(fake!.puts[0]!.src).toBe(SIM_CAMERA_SOURCE);

    // A second frame reuses the registered stream.
    expect((await frame(bob.cookie, pid)).statusCode).toBe(200);
    expect(fake!.puts).toHaveLength(1);
    // go2rtc restarted (forgot its streams): the hub registers again.
    fake!.restart();
    expect((await frame(bob.cookie, pid)).statusCode).toBe(200);
    expect(fake!.puts).toHaveLength(2);
  });

  it('remote agent printer: viewer gets a frame relayed through the agent', async () => {
    const { admin, adminId } = await boot({ go2rtc: false });
    const bob = await addUser(admin, 'bob');
    const { pid, conn } = await agentPrinter(admin, adminId);
    await setAccess(admin, pid, bob.id, 'viewer');

    const pending = frame(bob.cookie, pid);
    const req = await conn.next('frameRequest');
    expect(req).toMatchObject({ printerId: pid, cameraId: 'chamber' });
    // ~136 KiB of base64: over the 64 KiB browser limit, so this only works with the agent route's own limit.
    conn.send({ type: 'frame', reqId: req.reqId, jpegBase64: FAKE_JPEG.toString('base64') });
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.rawPayload.equals(FAKE_JPEG)).toBe(true);
    expect(conn.closeInfo).toBeNull();

    // An agent-side camera error is a plain 503.
    const failing = frame(bob.cookie, pid);
    const req2 = await conn.next('frameRequest', (m) => m.reqId !== req.reqId);
    conn.send({ type: 'frame', reqId: req2.reqId, error: 'Camera unavailable' });
    const res2 = await failing;
    expect(res2.statusCode).toBe(503);
    expect(res2.json()).toEqual({ error: 'Camera unavailable' });
  });

  it('agent that reported ffmpeg:false and answers ffmpeg-missing → 503 "Camera snapshots need ffmpeg on <agent name>"', async () => {
    const { admin, adminId } = await boot({ go2rtc: false });
    const a = await mkAgent(admin, 'garage-pc');
    const pid = await mkPrinter(admin, adminId, a.id);
    const conn = await TestAgent.connect(base, a.key);
    agentsOpen.push(conn);
    conn.hello({ ffmpeg: false });
    await conn.next('welcome');
    conn.send({ type: 'snapshot', snapshot: agentSnapshot(pid) });
    await vi.waitFor(() => expect(app.drivers.get(pid)!.snapshot().capabilities.cameras).toHaveLength(1));

    const pending = frame(admin, pid);
    const req = await conn.next('frameRequest');
    conn.send({ type: 'frame', reqId: req.reqId, error: FRAME_ERROR_FFMPEG_MISSING });
    const res = await pending;
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Camera snapshots need ffmpeg on garage-pc' });
  });

  it('an older agent (hello without ffmpeg) answering ffmpeg-missing still gets the plain 503', async () => {
    const { admin, adminId } = await boot({ go2rtc: false });
    const { pid, conn } = await agentPrinter(admin, adminId);
    const pending = frame(admin, pid);
    const req = await conn.next('frameRequest');
    conn.send({ type: 'frame', reqId: req.reqId, error: FRAME_ERROR_FFMPEG_MISSING });
    const res = await pending;
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Camera unavailable' });
  });

  it('a camera whose source is null right now (offline Bambu) → 503 Camera unavailable for frame and ws, built-in', async () => {
    const nullSim: DriverFactory = Object.assign(
      (p: Parameters<DriverFactory>[0]) => Object.assign(simDriverFactory(p), { cameraSource: () => null }),
      { configSchema: simDriverFactory.configSchema },
    );
    fake = await FakeGo2rtc.start();
    ({ app, db } = await testApp({ go2rtcUrl: fake.url }, { driverFactories: { sim: nullSim } }));
    base = (await app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
    await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
    const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
    const adminId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
    const pid = await mkPrinter(admin, adminId);
    const res = await frame(admin, pid);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Camera unavailable' });
    const cam = await openCam(admin, pid);
    expect((await cam.closed).code).not.toBe(1000);
    expect(fake.puts).toEqual([]);
  });

  it('agent that does not answer in 8 s → 504 Camera did not respond', async () => {
    const { admin, adminId } = await boot({ go2rtc: false });
    const { pid, conn } = await agentPrinter(admin, adminId);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = frame(admin, pid);
    await conn.next('frameRequest');
    await vi.advanceTimersByTimeAsync(8_000);
    const res = await pending;
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: 'Camera did not respond' });
  });

  it('go2rtc not configured → 503', async () => {
    const { admin, adminId } = await boot({ go2rtc: false });
    const pid = await mkPrinter(admin, adminId);
    const res = await frame(admin, pid);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Camera relay is not configured' });
    await expect(app.injectWS(`/api/printers/${pid}/cameras/chamber/ws`, { headers: { cookie: admin } })).rejects.toThrow(/503/);
  });

  it('go2rtc returns no image → 503 Camera unavailable', async () => {
    const { admin, adminId } = await boot({ emptyFrames: true });
    const pid = await mkPrinter(admin, adminId);
    const res = await frame(admin, pid);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Camera unavailable' });
  });

  it('agent offline → 503 Camera unavailable', async () => {
    const { admin, adminId } = await boot({ go2rtc: false });
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, a.id);
    const res = await frame(admin, pid);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Camera unavailable' });
    await expect(app.injectWS(`/api/printers/${pid}/cameras/chamber/ws`, { headers: { cookie: admin } })).rejects.toThrow(/503/);
  });

  it('unknown camera → 404', async () => {
    const { admin, adminId } = await boot();
    const pid = await mkPrinter(admin, adminId);
    const res = await frame(admin, pid, 'toolheads'); // the h2c profile has only a chamber camera
    expect(res.statusCode).toBe(404);
    await expect(app.injectWS(`/api/printers/${pid}/cameras/nope/ws`, { headers: { cookie: admin } })).rejects.toThrow(/404/);
    expect(fake!.puts).toEqual([]);
  });
});

describe('latest frame', () => {
  const latest = (cookie: string, pid: string, cam = 'chamber') =>
    app.inject({ method: 'GET', url: `/api/printers/${pid}/cameras/${cam}/frame.jpeg?latest=1`, headers: { cookie } });

  it('answers at once with the last frame fetched, with its time, even after the agent goes offline', async () => {
    const { admin, adminId } = await boot({ go2rtc: false });
    const bob = await addUser(admin, 'bob');
    const { pid, conn } = await agentPrinter(admin, adminId);
    await setAccess(admin, pid, bob.id, 'viewer');

    // Nothing kept yet: ?latest=1 fetches a fresh frame like a plain request.
    const first = latest(bob.cookie, pid);
    const req = await conn.next('frameRequest');
    conn.send({ type: 'frame', reqId: req.reqId, jpegBase64: FAKE_JPEG.toString('base64') });
    const res = await first;
    expect(res.statusCode).toBe(200);
    const at = Number(res.headers['x-frame-at']);
    expect(at).toBeGreaterThan(Date.now() - 60_000);

    conn.close();
    await vi.waitFor(() => expect((app.drivers.get(pid) as unknown as { isAgentConnected(): boolean }).isAgentConnected()).toBe(false));
    expect((await frame(bob.cookie, pid)).statusCode).toBe(503);
    const kept = await latest(bob.cookie, pid);
    expect(kept.statusCode).toBe(200);
    expect(kept.rawPayload.equals(FAKE_JPEG)).toBe(true);
    expect(Number(kept.headers['x-frame-at'])).toBe(at);
  });

  it('is only for people who can view the printer, and goes with the printer', async () => {
    const { admin, adminId } = await boot({ go2rtc: false });
    const bob = await addUser(admin, 'bob');
    const { pid } = await agentPrinter(admin, adminId);
    app.cameras.remember(pid, 'chamber', FAKE_JPEG);
    expect((await latest(bob.cookie, pid)).statusCode).toBe(404);
    expect((await latest(admin, pid)).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/printers/${pid}`, headers: { cookie: admin } })).statusCode).toBeLessThan(300);
    expect(app.cameras.latestFrame(pid, 'chamber')).toBeNull();
  });
});

describe('camera access', () => {
  it('no grant → 404 for frame and ws (built-in and agent)', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const local = await mkPrinter(admin, adminId);
    const { pid: remote, conn } = await agentPrinter(admin, adminId);
    for (const pid of [local, remote]) {
      expect((await frame(bob.cookie, pid)).statusCode).toBe(404);
      await expect(app.injectWS(`/api/printers/${pid}/cameras/chamber/ws`, { headers: { cookie: bob.cookie } })).rejects.toThrow(/404/);
      // anonymous → 401
      expect((await app.inject({ method: 'GET', url: `/api/printers/${pid}/cameras/chamber/frame.jpeg` })).statusCode).toBe(401);
    }
    // admin status grants nothing: an admin without a grant on a printer gets 404 too
    const carol = await addUser(admin, 'carol');
    const carolsPrinter = await mkPrinter(admin, carol.id);
    expect((await frame(admin, carolsPrinter)).statusCode).toBe(404);
    // nothing reached the cameras
    expect(fake!.puts).toEqual([]);
    expect(conn.of('frameRequest')).toEqual([]);
    expect(conn.of('openStream')).toEqual([]);
  });

  it('cross-origin ws upgrade → 403', async () => {
    const { admin, adminId } = await boot();
    const pid = await mkPrinter(admin, adminId);
    await expect(
      app.injectWS(`/api/printers/${pid}/cameras/chamber/ws`, { headers: { cookie: admin, origin: 'http://evil.example' } }),
    ).rejects.toThrow(/403/);
    expect(fake!.opened).toEqual([]);
  });

  it('stream socket with a wrong agent key or unknown streamId → 401/404', async () => {
    const { admin, adminId } = await boot({ go2rtc: false });
    const { a, pid, conn } = await agentPrinter(admin, adminId);
    const other = await mkAgent(admin, 'other-pc');
    await openCam(admin, pid);
    const msg = await conn.next('openStream');
    const url = `/api/agent/streams/${msg.streamId}`;
    await expect(app.injectWS(url, { headers: { authorization: 'Bearer pha_wrong' } })).rejects.toThrow(/401/);
    await expect(app.injectWS(url, { headers: { authorization: `Bearer ${other.key}` } })).rejects.toThrow(/404/);
    await expect(app.injectWS('/api/agent/streams/unknown', { headers: { authorization: `Bearer ${a.key}` } })).rejects.toThrow(/404/);
  });
});

describe('camera streams', () => {
  it('ws relays binary both ways for built-in and agent printers', async () => {
    const { admin, adminId } = await boot();
    const local = await mkPrinter(admin, adminId);
    const { a, pid: remote, conn } = await agentPrinter(admin, adminId);

    // Built-in: browser → hub → go2rtc (echo) → hub → browser. Sent before the upstream is open: buffered, not lost.
    const cam = await openCam(admin, local);
    cam.ws.send(JSON.stringify({ type: 'mse', value: 'avc1.640029' }));
    cam.ws.send(Buffer.from([1, 2, 3]));
    await vi.waitFor(() => expect(cam.msgs).toHaveLength(2));
    expect(cam.msgs[0]).toEqual({ data: Buffer.from('{"type":"mse","value":"avc1.640029"}'), binary: false });
    expect(cam.msgs[1]).toEqual({ data: Buffer.from([1, 2, 3]), binary: true });
    expect(fake!.opened).toHaveLength(1);
    expect(fake!.opened[0]!.src).toBe(fake!.puts[0]!.name);
    // Large segments from go2rtc (over 64 KiB) reach the browser.
    const big = Buffer.alloc(200 * 1024, 7);
    fake!.broadcastBinary(big);
    await vi.waitFor(() => expect(cam.msgs).toHaveLength(3));
    expect(cam.msgs[2]!.data.equals(big)).toBe(true);

    // Agent: browser → hub → agent stream socket (echo) → hub → browser, including a segment over 64 KiB.
    const rcam = await openCam(admin, remote);
    const { ws: agentSide, msg } = await agentDialsStream(conn, a.key);
    expect(msg).toMatchObject({ printerId: remote, cameraId: 'chamber' });
    rcam.ws.send(Buffer.from([9, 8, 7]));
    await vi.waitFor(() => expect(rcam.msgs).toHaveLength(1));
    expect(rcam.msgs[0]).toEqual({ data: Buffer.from([9, 8, 7]), binary: true });
    agentSide.send(big);
    await vi.waitFor(() => expect(rcam.msgs).toHaveLength(2));
    expect(rcam.msgs[1]!.data.equals(big)).toBe(true);
    expect(conn.closeInfo).toBeNull();

    // Either side closing closes the other: the browser leaves → go2rtc's consumer and the agent's stream close.
    cam.ws.close();
    await vi.waitFor(() => expect(fake!.opened[0]!.closed).toBe(true));
    const agentClosed = new Promise<number>((r) => agentSide.once('close', (code) => r(code)));
    rcam.ws.close();
    await agentClosed;
  });

  it('the camera side closing closes the browser socket', async () => {
    const { admin, adminId } = await boot();
    const { a, pid, conn } = await agentPrinter(admin, adminId);
    const rcam = await openCam(admin, pid);
    const { ws: agentSide } = await agentDialsStream(conn, a.key);
    agentSide.close(1000, 'done');
    expect((await rcam.closed).code).toBeGreaterThanOrEqual(1000);
  });

  it('revoking view while streaming closes with 1008 (built-in and agent)', async () => {
    const { admin, adminId } = await boot();
    const bob = await addUser(admin, 'bob');
    const local = await mkPrinter(admin, adminId);
    const { a, pid: remote, conn } = await agentPrinter(admin, adminId);
    await setAccess(admin, local, bob.id, 'viewer');
    await setAccess(admin, remote, bob.id, 'viewer');

    const lcam = await openCam(bob.cookie, local);
    lcam.ws.send(Buffer.from([1]));
    await vi.waitFor(() => expect(lcam.msgs).toHaveLength(1));
    const rcam = await openCam(bob.cookie, remote);
    const { closeInfo } = await agentDialsStream(conn, a.key);

    // A grant change that keeps view does not close anything.
    await setAccess(admin, local, bob.id, 'operator');
    await new Promise((r) => setTimeout(r, 50));
    expect(lcam.ws.readyState).toBe(lcam.ws.OPEN);

    expect((await setAccess(admin, local, bob.id, null)).statusCode).toBe(204);
    expect((await lcam.closed).code).toBe(1008);
    await vi.waitFor(() => expect(fake!.opened[0]!.closed).toBe(true));

    expect((await setAccess(admin, remote, bob.id, null)).statusCode).toBe(204);
    expect((await rcam.closed).code).toBe(1008);
    await vi.waitFor(() => expect(closeInfo.code).toBeDefined());
  });

  it('deleting the printer while streaming closes with 1008', async () => {
    const { admin, adminId } = await boot();
    const local = await mkPrinter(admin, adminId);
    const cam = await openCam(admin, local);
    cam.ws.send(Buffer.from([1]));
    await vi.waitFor(() => expect(cam.msgs).toHaveLength(1));
    expect((await app.inject({ method: 'DELETE', url: `/api/printers/${local}`, headers: { cookie: admin } })).statusCode).toBe(204);
    expect((await cam.closed).code).toBe(1008);
  });

  it("rotating the agent's key closes its open stream sockets with 4003", async () => {
    const { admin, adminId } = await boot();
    const { a, pid, conn } = await agentPrinter(admin, adminId);
    const rcam = await openCam(admin, pid);
    const { closeInfo } = await agentDialsStream(conn, a.key);
    rcam.ws.send(Buffer.from([1]));
    await vi.waitFor(() => expect(rcam.msgs).toHaveLength(1));

    expect((await app.inject({ method: 'POST', url: `/api/admin/agents/${a.id}/rotate-key`, headers: { cookie: admin } })).statusCode).toBe(200);
    await vi.waitFor(() => expect(closeInfo.code).toBe(4003));
    expect((await rcam.closed).code).toBeGreaterThanOrEqual(1000);
  });

  it('agent stream sockets close with 4003 on agent deletion even without a viewer-side close', async () => {
    const { admin, adminId } = await boot();
    const a = await mkAgent(admin);
    const pid = await mkPrinter(admin, adminId, a.id);
    const conn = await TestAgent.connect(base, a.key);
    agentsOpen.push(conn);
    await conn.handshake();
    // An internal stream (no browser): the hub tracks the socket itself.
    const opening = app.agents.openStream(a.id, pid, 'chamber');
    const { closeInfo } = await agentDialsStream(conn, a.key);
    const hubSide = await opening;
    sockets.push(hubSide);
    await app.inject({ method: 'DELETE', url: `/api/printers/${pid}`, headers: { cookie: admin } });
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/agents/${a.id}`, headers: { cookie: admin } })).statusCode).toBe(204);
    await vi.waitFor(() => expect(closeInfo.code).toBe(4003));
  });

  it('browser messages over 64 KiB are refused with 1009 (agent routes keep their larger limit)', async () => {
    const { admin, adminId } = await boot();
    const local = await mkPrinter(admin, adminId);
    const cam = await openCam(admin, local);
    cam.ws.send(Buffer.alloc(65 * 1024));
    expect((await cam.closed).code).toBe(1009);
  });

  it('agent offline mid-stream closes the browser socket', async () => {
    const { admin, adminId } = await boot();
    const { a, pid, conn } = await agentPrinter(admin, adminId);
    const rcam = await openCam(admin, pid);
    const { closeInfo } = await agentDialsStream(conn, a.key);
    conn.close();
    await vi.waitFor(() => expect(closeInfo.code).toBeDefined());
    expect((await rcam.closed).code).toBeGreaterThanOrEqual(1000);
  });
});

describe('camera secrets', () => {
  it('no camera source in any response body or snapshot', async () => {
    const { admin, adminId } = await boot({ secret: true });
    const bob = await addUser(admin, 'bob');
    const pid = await mkPrinter(admin, adminId);
    await setAccess(admin, pid, bob.id, 'viewer');
    const bodies: string[] = [];
    const leaks = (s: string) => s.includes('hunter2') || s.includes('s3cretTok') || s.includes('cam.lan');

    // Live snapshots
    const live: string[] = [];
    const liveWs = await app.injectWS('/api/live', { headers: { cookie: bob.cookie } }, {
      onInit: (s) => s.on('message', (d) => live.push(String(d))),
    });
    sockets.push(liveWs);

    for (const cookie of [admin, bob.cookie]) {
      for (const url of [
        '/api/printers',
        `/api/printers/${pid}/cameras/chamber/frame.jpeg`,
        `/api/printers/${pid}/cameras/nope/frame.jpeg`,
        `/api/printers/${pid}/access`,
        `/api/printers/${pid}/secrets`,
      ]) {
        const res = await app.inject({ method: 'GET', url, headers: { cookie } });
        bodies.push(res.body);
      }
    }
    expect(fake!.puts[0]!.src).toBe(SECRET_SOURCE); // go2rtc (and only go2rtc) got it

    // go2rtc error messages can name the source: the hub replaces them before they reach the browser.
    const cam = await openCam(bob.cookie, pid);
    cam.ws.send('{"type":"mjpeg"}');
    await vi.waitFor(() => expect(cam.msgs).toHaveLength(1));
    fake!.broadcastText(JSON.stringify({ type: 'error', value: `mjpeg: streams: wrong response on ${SECRET_SOURCE}` }));
    await vi.waitFor(() => expect(cam.msgs).toHaveLength(2));
    expect(JSON.parse(cam.msgs[1]!.data.toString())).toEqual({ type: 'error', value: 'Camera unavailable' });
    bodies.push(...cam.msgs.map((m) => m.data.toString()));

    // The snapshot the driver manager holds
    bodies.push(JSON.stringify(app.drivers.get(pid)!.snapshot()));
    await vi.waitFor(() => expect(live.length).toBeGreaterThan(0));
    bodies.push(...live);
    expect(bodies.filter(leaks)).toEqual([]);
  });
});

describe('relay', () => {
  class MockSocket extends EventEmitter {
    readonly OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    sent: { data: unknown; binary: boolean }[] = [];
    closedWith: { code?: number; reason?: string } | null = null;
    send(data: unknown, opts: { binary?: boolean } = {}): void {
      this.sent.push({ data, binary: opts.binary ?? false });
    }
    close(code?: number, reason?: string): void {
      if (this.closedWith) return;
      this.closedWith = { code, reason };
      this.readyState = 3;
      this.emit('close', code ?? 1005, Buffer.from(reason ?? ''));
    }
    terminate(): void {
      this.close(1006);
    }
    resume(): void {}
  }

  it('a browser with over 4 MiB buffered is closed with 1013, and so is the camera side', () => {
    const browser = new MockSocket();
    const upstream = new MockSocket();
    relay(browser as unknown as WebSocket, upstream as unknown as WebSocket);
    upstream.emit('message', Buffer.from([1]), true);
    expect(browser.sent).toHaveLength(1);
    browser.bufferedAmount = 4 * 1024 * 1024 + 1;
    upstream.emit('message', Buffer.from([2]), true);
    expect(browser.sent).toHaveLength(1);
    expect(browser.closedWith?.code).toBe(1013);
    expect(upstream.closedWith).not.toBeNull();
  });

  it('a browser that falls behind misses MJPEG pictures instead of losing the stream', () => {
    const browser = new MockSocket();
    const upstream = new MockSocket();
    const onSkip = vi.fn();
    relay(browser as unknown as WebSocket, upstream as unknown as WebSocket, { onSkip });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
    upstream.emit('message', jpeg, true);
    browser.bufferedAmount = 5 * 1024 * 1024;
    upstream.emit('message', jpeg, true);
    upstream.emit('message', jpeg, true);
    expect(browser.sent).toHaveLength(1);
    expect(onSkip).toHaveBeenCalledTimes(2);
    expect(browser.closedWith).toBeNull();
    // text (go2rtc's replies) still goes through, and pictures again once the browser caught up
    browser.bufferedAmount = 300 * 1024;
    upstream.emit('message', Buffer.from('{"type":"mjpeg"}'), false);
    browser.bufferedAmount = 0;
    upstream.emit('message', jpeg, true);
    expect(browser.sent).toHaveLength(3);
  });

  it('either side closing closes the other', () => {
    const browser = new MockSocket();
    const upstream = new MockSocket();
    relay(browser as unknown as WebSocket, upstream as unknown as WebSocket);
    browser.close(1000);
    expect(upstream.closedWith).not.toBeNull();

    const b2 = new MockSocket();
    const u2 = new MockSocket();
    relay(b2 as unknown as WebSocket, u2 as unknown as WebSocket);
    u2.close(1006);
    expect(b2.closedWith?.code).toBe(1011);
  });
});
