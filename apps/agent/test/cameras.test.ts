// Cameras on the agent. End to end: a real hub (apps/server's testApp, listening), a real HubConnection,
// AgentRuntime and AgentCameras, with the agent's go2rtc replaced by the server tests' FakeGo2rtc.
// Go2rtcProcess is tested against a fake go2rtc executable (a small node script).
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { FRAME_ERROR_FFMPEG_MISSING, type AgentToHub, type HubToAgent } from '@printhub/shared';
import { SIM_CAMERA_SOURCE, defaultFactories, simDriverFactory, type PrinterDriver } from '@printhub/drivers';
import { testApp } from '../../server/test/helpers.js';
import { FAKE_JPEG, FakeGo2rtc } from '../../server/test/support/fake-go2rtc.js';
import { users } from '../../server/src/db/schema.js';
import { HubConnection } from '../src/hub-connection.js';
import { AgentRuntime, type HubLink } from '../src/runtime.js';
import { AgentCameras, MAX_FRAME_BYTES } from '../src/cameras.js';
import { Go2rtcClient, Go2rtcProcess, type Go2rtcProvider } from '../src/go2rtc.js';
import type { Logger } from '../src/log.js';

const PASSWORD = 'correct horse battery';
const SECRET_SOURCE = 'http://camuser:hunter2@cam.lan:8081/stream?token=s3cretTok';

const logLines: string[] = [];
const log: Logger = {
  info: (m) => logLines.push(`INFO ${m}`),
  warn: (m) => logLines.push(`WARN ${m}`),
  error: (m) => logLines.push(`ERROR ${m}`),
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  // Camera sources and the agent key never reach the agent's log.
  expect(logLines.filter((l) => l.includes('pha_') || l.includes('hunter2') || l.includes('cam.lan') || l.includes('ffmpeg:'))).toEqual([]);
  logLines.length = 0;
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

/** A fixed go2rtc for AgentCameras: the fake's API instead of a child process. */
function fixedGo2rtc(url: string): Go2rtcProvider {
  const client = new Go2rtcClient(url);
  return { client: async () => client, stop: async () => {} };
}

interface Setup {
  app: FastifyInstance;
  fake: FakeGo2rtc;
  pid: string;
  viewer: string;
  base: string;
}

/** Hub + agent running one h2c sim printer (camera "chamber"), with a viewer who may watch it. */
async function setup(): Promise<Setup> {
  const fake = await FakeGo2rtc.start();
  cleanups.push(() => fake.stop());
  const { app, db } = await testApp();
  await app.drivers.startAll();
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(() => app.close());

  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const adminId = db.select().from(users).where(eq(users.username, 'alice')).get()!.id;
  const created = await app.inject({ method: 'POST', url: '/api/admin/agents', headers: { cookie: admin }, payload: { name: 'garage-pc' } });
  const { agent, key } = created.json() as { agent: { id: string }; key: string };
  const p = await app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie: admin },
    payload: { name: 'Sim', driver: 'sim', config: { profile: 'h2c' }, ownerUserIds: [adminId], agentId: agent.id },
  });
  const pid = p.json().id as string;
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: admin }, payload: {} });
  const bob = await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username: 'bob', password: PASSWORD } });
  const viewer = cookieOf(bob);
  await app.inject({ method: 'PUT', url: `/api/printers/${pid}/access/${bob.json().id}`, headers: { cookie: admin }, payload: { role: 'viewer', estop: false } });

  const conn = new HubConnection({ hubUrl: url, agentKey: key, version: '0.1.0', log });
  const runtime = new AgentRuntime(conn, defaultFactories(), log);
  const cameras = new AgentCameras({ conn, drivers: (id) => runtime.driver(id), go2rtc: fixedGo2rtc(fake.url), hubUrl: url, agentKey: key, log });
  conn.start();
  cleanups.push(async () => {
    await cameras.stop();
    await conn.stop();
    await runtime.stop();
  });
  await vi.waitFor(() => expect(app.drivers.get(pid)?.snapshot().capabilities.cameras).toHaveLength(1), { timeout: 5000 });
  return { app, fake, pid, viewer, base: url.replace(/^http/, 'ws') };
}

function openBrowser(s: Setup) {
  const msgs: { data: Buffer; binary: boolean }[] = [];
  const ws = new WebSocket(`${s.base}/api/printers/${s.pid}/cameras/chamber/ws`, { headers: { cookie: s.viewer } });
  cleanups.push(() => ws.terminate());
  ws.on('message', (data, binary) => msgs.push({ data: Buffer.from(data as Buffer), binary }));
  const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, msgs, closed, opened };
}

describe('agent cameras, end to end', () => {
  it('frame: the agent registers the sim camera with its go2rtc and the viewer gets the JPEG', async () => {
    const s = await setup();
    const res = await s.app.inject({ method: 'GET', url: `/api/printers/${s.pid}/cameras/chamber/frame.jpeg`, headers: { cookie: s.viewer } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.rawPayload.equals(FAKE_JPEG)).toBe(true);
    expect(s.fake.puts).toHaveLength(1);
    expect(s.fake.puts[0]!.name).toMatch(/^ph_[a-z0-9_]+$/);
    expect(s.fake.puts[0]!.src).toBe(SIM_CAMERA_SOURCE);
  });

  it('stream: browser ↔ hub ↔ agent ↔ go2rtc both ways; the browser leaving closes the go2rtc socket', async () => {
    const s = await setup();
    const b = openBrowser(s);
    await b.opened;
    b.ws.send('{"type":"mse","value":"avc1.640029"}');
    b.ws.send(Buffer.from([1, 2, 3]));
    await vi.waitFor(() => expect(b.msgs).toHaveLength(2), { timeout: 5000 });
    expect(b.msgs[0]).toEqual({ data: Buffer.from('{"type":"mse","value":"avc1.640029"}'), binary: false });
    expect(b.msgs[1]).toEqual({ data: Buffer.from([1, 2, 3]), binary: true });
    expect(s.fake.opened).toHaveLength(1);

    const segment = Buffer.alloc(300 * 1024, 5); // a large MSE segment
    s.fake.broadcastBinary(segment);
    await vi.waitFor(() => expect(b.msgs).toHaveLength(3));
    expect(b.msgs[2]!.data.equals(segment)).toBe(true);

    b.ws.close();
    await vi.waitFor(() => expect(s.fake.opened[0]!.closed).toBe(true));
  });

  it("go2rtc closing the stream closes the viewer's socket", async () => {
    const s = await setup();
    const b = openBrowser(s);
    await b.opened;
    b.ws.send('{"type":"mjpeg"}');
    await vi.waitFor(() => expect(s.fake.opened).toHaveLength(1));
    await vi.waitFor(() => expect(b.msgs).toHaveLength(1));
    s.fake.opened[0]!.ws.terminate();
    expect(await b.closed).toBeGreaterThanOrEqual(1000);
  });
});

/** Stands in for HubConnection for unit tests: the test plays the hub. */
class MockHub implements HubLink {
  readonly sent: AgentToHub[] = [];
  private readonly handlers = new Map<string, Set<(m: HubToAgent) => void>>();
  send(msg: AgentToHub): boolean {
    this.sent.push(msg);
    return true;
  }
  on<T extends HubToAgent['type']>(type: T, cb: (msg: Extract<HubToAgent, { type: T }>) => void): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(cb as (m: HubToAgent) => void);
    return () => set.delete(cb as (m: HubToAgent) => void);
  }
  deliver(msg: HubToAgent): void {
    for (const cb of this.handlers.get(msg.type) ?? []) cb(msg);
  }
  frames(): Extract<AgentToHub, { type: 'frame' }>[] {
    return this.sent.filter((m): m is Extract<AgentToHub, { type: 'frame' }> => m.type === 'frame');
  }
}

function secretDriver(): PrinterDriver {
  const d = simDriverFactory({ id: 'p1', config: { profile: 'h2c' }, secrets: {} });
  d.cameraSource = (cam) => (cam === 'chamber' ? SECRET_SOURCE : null);
  return d;
}

describe('AgentCameras errors', () => {
  it('unknown printer or camera, failing go2rtc or an empty frame → frame error naming no source', async () => {
    const hub = new MockHub();
    const fake = await FakeGo2rtc.start({ emptyFrames: true });
    cleanups.push(() => fake.stop());
    let go2rtc: Go2rtcProvider = fixedGo2rtc(fake.url);
    const cameras = new AgentCameras({
      conn: hub,
      drivers: (id) => (id === 'p1' ? secretDriver() : undefined),
      go2rtc: { client: () => go2rtc.client(), stop: async () => {} },
      hubUrl: 'http://127.0.0.1:1',
      agentKey: `pha_${'a'.repeat(43)}`,
      log,
    });
    cleanups.push(() => cameras.stop());

    hub.deliver({ type: 'frameRequest', reqId: 'r1', printerId: 'nope', cameraId: 'chamber' });
    hub.deliver({ type: 'frameRequest', reqId: 'r2', printerId: 'p1', cameraId: 'nope' });
    hub.deliver({ type: 'frameRequest', reqId: 'r3', printerId: 'p1', cameraId: 'chamber' }); // empty frame
    await vi.waitFor(() => expect(hub.frames()).toHaveLength(3));
    go2rtc = { client: async () => Promise.reject(new Error('go2rtc is not installed')), stop: async () => {} };
    hub.deliver({ type: 'frameRequest', reqId: 'r4', printerId: 'p1', cameraId: 'chamber' });
    await vi.waitFor(() => expect(hub.frames()).toHaveLength(4));

    for (const f of hub.frames()) expect(f).toMatchObject({ error: expect.any(String) });
    expect(JSON.stringify(hub.sent)).not.toMatch(/hunter2|cam\.lan|s3cretTok/);
    expect(fake.puts[0]!.src).toBe(SECRET_SOURCE); // only go2rtc received it
  });
});

describe('AgentCameras without ffmpeg', () => {
  it('an RTSP-family or ffmpeg: source gets the ffmpeg-missing error without touching go2rtc; an HTTP camera still goes through', async () => {
    const hub = new MockHub();
    const fake = await FakeGo2rtc.start();
    cleanups.push(() => fake.stop());
    const sources: Record<string, string> = {
      rtspx: 'rtspx://bblp:12345678@192.0.2.9:322/streaming/live/1',
      ffm: 'ffmpeg:rtsps://bblp:12345678@192.0.2.9:322/streaming/live/1#input=bambu#video=copy',
      http: 'http://cam.lan/stream',
    };
    const cameras = new AgentCameras({
      conn: hub,
      drivers: () => Object.assign(secretDriver(), { cameraSource: (cam: string) => sources[cam] ?? null }),
      go2rtc: fixedGo2rtc(fake.url),
      ffmpeg: false,
      hubUrl: 'http://127.0.0.1:1',
      agentKey: `pha_${'a'.repeat(43)}`,
      log,
    });
    cleanups.push(() => cameras.stop());
    for (const cam of ['rtspx', 'ffm', 'http']) hub.deliver({ type: 'frameRequest', reqId: `r-${cam}`, printerId: 'p1', cameraId: cam });
    await vi.waitFor(() => expect(hub.frames()).toHaveLength(3));
    const byReq = Object.fromEntries(hub.frames().map((f) => [f.reqId, f]));
    expect(byReq['r-rtspx']).toMatchObject({ error: FRAME_ERROR_FFMPEG_MISSING });
    expect(byReq['r-ffm']).toMatchObject({ error: FRAME_ERROR_FFMPEG_MISSING });
    expect(byReq['r-http']).not.toMatchObject({ error: FRAME_ERROR_FFMPEG_MISSING });
    expect(fake.puts.map((p) => p.src)).toEqual(['http://cam.lan/stream']);
  });

  it('a printer whose camera source is null (offline Bambu) → plain "not on this agent" error, no crash', async () => {
    const hub = new MockHub();
    const cameras = new AgentCameras({
      conn: hub,
      drivers: () => Object.assign(secretDriver(), { cameraSource: () => null }),
      go2rtc: { client: async () => Promise.reject(new Error('unused')), stop: async () => {} },
      hubUrl: 'http://127.0.0.1:1',
      agentKey: `pha_${'a'.repeat(43)}`,
      log,
    });
    cleanups.push(() => cameras.stop());
    hub.deliver({ type: 'frameRequest', reqId: 'r1', printerId: 'p1', cameraId: 'chamber' });
    await vi.waitFor(() => expect(hub.frames()).toHaveLength(1));
    expect(hub.frames()[0]).toMatchObject({ error: expect.any(String) });
  });
});

describe('AgentCameras frame size cap', () => {
  it('a frame over 8 MiB gets an error reply (its base64 would exceed the hub socket limit); 8 MiB exactly is sent', async () => {
    const hub = new MockHub();
    const sizes = [MAX_FRAME_BYTES + 1, MAX_FRAME_BYTES];
    let streamed = 0;
    const client = {
      ensureStream: async () => {},
      // a streamed body, so the cap must hold without trusting a content-length
      frame: async () => {
        const size = sizes.shift()!;
        const chunk = Buffer.alloc(1024 * 1024, 0x42);
        let sent = 0;
        return new Response(
          new ReadableStream({
            pull(c) {
              if (sent >= size) return c.close();
              const n = Math.min(chunk.length, size - sent);
              sent += n;
              streamed += n;
              c.enqueue(chunk.subarray(0, n));
            },
          }),
        );
      },
    } as unknown as Go2rtcClient;
    const cameras = new AgentCameras({
      conn: hub,
      drivers: (id) => (id === 'p1' ? secretDriver() : undefined),
      go2rtc: { client: async () => client, stop: async () => {} },
      hubUrl: 'http://127.0.0.1:1',
      agentKey: `pha_${'a'.repeat(43)}`,
      log,
    });
    cleanups.push(() => cameras.stop());

    expect(MAX_FRAME_BYTES).toBe(8 * 1024 * 1024);
    hub.deliver({ type: 'frameRequest', reqId: 'big', printerId: 'p1', cameraId: 'chamber' });
    await vi.waitFor(() => expect(hub.frames()).toHaveLength(1));
    expect(hub.frames()[0]).toEqual({ type: 'frame', reqId: 'big', error: 'Camera frame is too large' });
    expect(streamed).toBeLessThanOrEqual(MAX_FRAME_BYTES + 1024 * 1024); // stopped reading, not buffered whole

    hub.deliver({ type: 'frameRequest', reqId: 'max', printerId: 'p1', cameraId: 'chamber' });
    await vi.waitFor(() => expect(hub.frames()).toHaveLength(2));
    const max = hub.frames()[1] as { jpegBase64: string };
    expect(Buffer.from(max.jpegBase64, 'base64').length).toBe(MAX_FRAME_BYTES);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Go2rtcProcess against a fake executable

let binDir = '';
const FAKE_BIN = `#!${process.execPath}
// Fake go2rtc: reads -config, serves the API on api.listen, reports its config at /api/test-config.
const { readFileSync, existsSync, appendFileSync } = require('node:fs');
const http = require('node:http');
// Hang mode (FAKE_GO2RTC_HANG names an existing file): record the pid there and never listen.
if (process.env.FAKE_GO2RTC_HANG && existsSync(process.env.FAKE_GO2RTC_HANG)) {
  appendFileSync(process.env.FAKE_GO2RTC_HANG, process.pid + '\\n');
  setInterval(() => {}, 1000);
  return;
}
const file = process.argv[process.argv.indexOf('-config') + 1];
// The agent writes two-level YAML with JSON-quoted values.
const cfg = {};
let section = null;
for (const line of readFileSync(file, 'utf8').split('\\n')) {
  const top = /^(\\w+):$/.exec(line);
  const kv = /^  (\\w+): (".*")$/.exec(line);
  if (top) cfg[(section = top[1])] = {};
  else if (kv && section) cfg[section][kv[1]] = JSON.parse(kv[2]);
}
const listen = cfg.api.listen;
const i = listen.lastIndexOf(':');
http
  .createServer((req, res) => {
    if (req.url === '/api/test-config') return res.end(JSON.stringify({ file, cfg, pid: process.pid }));
    res.setHeader('content-type', 'application/json');
    res.end('{"version":"fake"}');
  })
  .listen(Number(listen.slice(i + 1)), listen.slice(0, i));
`;

beforeAll(async () => {
  binDir = await mkdtemp(join(tmpdir(), 'printhub-fake-go2rtc-'));
  await writeFile(join(binDir, 'go2rtc'), FAKE_BIN);
  await chmod(join(binDir, 'go2rtc'), 0o755);
});
afterAll(async () => {
  await rm(binDir, { recursive: true, force: true });
});

const testConfig = async (client: Go2rtcClient) =>
  (await (await fetch(`${client.baseUrl}/api/test-config`)).json()) as {
    file: string;
    cfg: Record<string, { listen: string }>;
    pid: number;
  };

describe.skipIf(process.platform === 'win32')('Go2rtcProcess', () => {
  it('spawns go2rtc on demand with a temp config: API on 127.0.0.1, RTSP and WebRTC off; deleted on stop', async () => {
    const proc = new Go2rtcProcess({ binary: join(binDir, 'go2rtc'), log });
    cleanups.push(() => proc.stop());
    const client = await proc.client();
    expect(client.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const { file, cfg } = await testConfig(client);
    expect(cfg.api!.listen).toBe(client.baseUrl.replace('http://', ''));
    expect(cfg.rtsp!.listen).toBe('');
    expect(cfg.webrtc!.listen).toBe('');
    expect(cfg.srtp!.listen).toBe('');
    expect(existsSync(file)).toBe(true);
    expect(await proc.client()).toBe(client); // one process
    await proc.stop();
    expect(existsSync(file)).toBe(false);
  });

  it('restarts go2rtc with backoff when it exits', async () => {
    const proc = new Go2rtcProcess({ binary: join(binDir, 'go2rtc'), log, timings: { backoffBaseMs: 50 } });
    cleanups.push(() => proc.stop());
    const first = await proc.client();
    const { pid, file } = await testConfig(first);
    process.kill(pid, 'SIGKILL');
    await vi.waitFor(async () => {
      const next = await proc.client();
      expect(next).not.toBe(first);
      expect((await testConfig(next)).pid).not.toBe(pid);
    }, { timeout: 5000, interval: 50 });
    expect(existsSync(file)).toBe(false); // the dead process's config is gone too
    expect(logLines.some((l) => l.includes('go2rtc exited'))).toBe(true);
  });

  it('a go2rtc that never answers is killed after the ready timeout (no orphan), and a later start works', async () => {
    const hang = join(binDir, 'hang-pids');
    await writeFile(hang, '');
    process.env.FAKE_GO2RTC_HANG = hang;
    cleanups.push(async () => {
      delete process.env.FAKE_GO2RTC_HANG;
      await rm(hang, { force: true });
    });
    const exitListeners = process.listenerCount('exit');
    const proc = new Go2rtcProcess({ binary: join(binDir, 'go2rtc'), log, timings: { readyTimeoutMs: 300 } });
    cleanups.push(() => proc.stop());
    await expect(proc.client()).rejects.toThrow(/did not start in time/);
    await expect(proc.client()).rejects.toThrow(/did not start in time/);
    const pids = (await readFile(hang, 'utf8')).trim().split('\n').map(Number);
    expect(pids).toHaveLength(2);
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(pids.filter(alive)).toEqual([]);
    expect(readdirSync(tmpdir()).filter((d) => d.startsWith('printhub-go2rtc-'))).toEqual([]);
    expect(process.listenerCount('exit')).toBe(exitListeners + 1); // one listener, however many starts

    await rm(hang); // go2rtc answers again
    const client = await proc.client();
    expect((await testConfig(client)).cfg.rtsp!.listen).toBe('');
    expect(process.listenerCount('exit')).toBe(exitListeners + 1);
    await proc.stop();
    expect(process.listenerCount('exit')).toBe(exitListeners);
  });

  it('each start writes fresh API credentials (local auth on) and the client sends them', async () => {
    const proc = new Go2rtcProcess({ binary: join(binDir, 'go2rtc'), log, timings: { backoffBaseMs: 50 } });
    cleanups.push(() => proc.stop());
    const first = await proc.client();
    const { cfg, pid } = await testConfig(first);
    const api = cfg.api as unknown as { username: string; password: string };
    expect(api.username).toBeTruthy();
    expect(first.headers.authorization).toBe(`Basic ${Buffer.from(`${api.username}:${api.password}`).toString('base64')}`);
    expect(await readFile((await testConfig(first)).file, 'utf8')).toContain('  local_auth: true\n');
    process.kill(pid, 'SIGKILL');
    let next = first;
    await vi.waitFor(async () => {
      next = await proc.client();
      expect(next).not.toBe(first);
    }, { timeout: 5000, interval: 50 });
    const again = (await testConfig(next)).cfg.api as unknown as { username: string; password: string };
    expect(again.password).not.toBe(api.password);
    expect(next.headers.authorization).not.toBe(first.headers.authorization);
  });

  it('a missing binary → client() rejects with a plain message', async () => {
    const proc = new Go2rtcProcess({ binary: join(binDir, 'does-not-exist'), log, timings: { backoffBaseMs: 50 } });
    cleanups.push(() => proc.stop());
    await expect(proc.client()).rejects.toThrow(/go2rtc/);
  });
});
