import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { PROTOCOL_VERSION, type HubToAgent } from '@printhub/shared';
import { HubConnection, backoffDelayMs, fileUrl } from '../src/hub-connection.js';
import type { Logger } from '../src/log.js';

const KEY = `pha_${'A'.repeat(43)}`;

/** A scriptable stand-in for the hub's /api/agent/connect endpoint. */
class FakeHub {
  /** Every upgrade attempt, with the Authorization header it carried. */
  readonly attempts: { auth: string | undefined; path: string | undefined }[] = [];
  readonly sockets: WebSocket[] = [];
  readonly received: unknown[] = [];
  reject401 = false;
  /** What to do with a hello. Default: send a welcome. */
  onHello: (ws: WebSocket) => void = (ws) => ws.send(JSON.stringify({ type: 'welcome', agentId: 'a1', printers: [] }));
  private readonly wss = new WebSocketServer({ noServer: true });

  private constructor(
    private readonly http: Server,
    readonly port: number,
  ) {
    http.on('upgrade', (req, socket, head) => {
      this.attempts.push({ auth: req.headers.authorization, path: req.url });
      if (this.reject401) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.push(ws);
        ws.on('message', (d) => {
          const msg = JSON.parse(String(d)) as { type: string };
          this.received.push(msg);
          if (msg.type === 'hello') this.onHello(ws);
        });
      });
    });
  }

  static async start(port = 0): Promise<FakeHub> {
    const http = createServer((_q, r) => r.writeHead(404).end());
    await new Promise<void>((res) => http.listen(port, '127.0.0.1', res));
    return new FakeHub(http, (http.address() as AddressInfo).port);
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    for (const s of this.wss.clients) s.terminate();
    await new Promise<void>((res) => this.http.close(() => res()));
  }
}

const lines: string[] = [];
const log: Logger = {
  info: (m) => lines.push(`INFO ${m}`),
  warn: (m) => lines.push(`WARN ${m}`),
  error: (m) => lines.push(`ERROR ${m}`),
};

let hub: FakeHub | null = null;
let conn: HubConnection | null = null;
afterEach(async () => {
  vi.useRealTimers();
  await conn?.stop();
  conn = null;
  await hub?.stop();
  hub = null;
  lines.length = 0;
});

function connect(url: string, key = KEY, ffmpeg?: boolean): HubConnection {
  conn = new HubConnection({ hubUrl: url, agentKey: key, version: '1.2.3', log, ...(ffmpeg === undefined ? {} : { ffmpeg }) });
  return conn;
}

/** Fakes only the reconnect/watchdog timers; sockets keep running on real I/O. */
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

describe('backoffDelayMs', () => {
  it('1 s doubling to a 30 s cap, ±20 % jitter, never above 30 s', () => {
    const lo = (n: number) => backoffDelayMs(n, () => 0);
    const mid = (n: number) => backoffDelayMs(n, () => 0.5);
    const hi = (n: number) => backoffDelayMs(n, () => 0.999999);
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(mid)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(lo(0)).toBe(800);
    expect(hi(0)).toBeCloseTo(1200, 0);
    expect(lo(10)).toBe(24000);
    expect(hi(10)).toBe(30000);
    expect(hi(1000)).toBe(30000);
  });
});

describe('HubConnection', () => {
  it('the agent socket refuses a frame over 16 MiB', async () => {
    hub = await FakeHub.start();
    const c = connect(hub.url);
    c.start();
    await vi.waitFor(() => expect(hub!.sockets).toHaveLength(1));
    const ws = hub.sockets[0]!;
    const closed = new Promise<number>((res) => ws.on('close', (code) => res(code)));
    ws.send(Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));
    expect(await closed).toBe(1009); // message too big
  });

  it('connects to /api/agent/connect with the Bearer key, says hello, and dispatches validated hub messages', async () => {
    hub = await FakeHub.start();
    const c = connect(hub.url);
    const welcomes: HubToAgent[] = [];
    const assigns: HubToAgent[] = [];
    c.on('welcome', (m) => welcomes.push(m));
    const off = c.on('assign', (m) => assigns.push(m));
    c.start();
    await vi.waitFor(() => expect(welcomes).toHaveLength(1));
    expect(hub.attempts).toEqual([{ auth: `Bearer ${KEY}`, path: '/api/agent/connect' }]);
    expect(hub.received[0]).toEqual({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      version: '1.2.3',
      platform: `${process.platform}-${process.arch}`,
      hostname: expect.any(String),
    });

    const ws = hub.sockets[0]!;
    ws.send('not json');
    ws.send(JSON.stringify({ type: 'assign', printer: { id: 'p1' } })); // invalid: ignored
    ws.send(JSON.stringify({ type: 'assign', printer: { id: 'p1', driver: 'sim', config: {}, secrets: { k: 'sekrit' } } }));
    await vi.waitFor(() => expect(assigns).toHaveLength(1));
    off();
    ws.send(JSON.stringify({ type: 'assign', printer: { id: 'p2', driver: 'sim', config: {}, secrets: {} } }));
    c.send({ type: 'result', reqId: 'r', ok: true });
    await vi.waitFor(() => expect(hub!.received).toHaveLength(2));
    expect(assigns).toHaveLength(1);
    expect(lines.join('\n')).not.toContain(KEY);
    expect(lines.join('\n')).not.toContain('sekrit');
  });

  it('hello carries ffmpeg when the agent knows', async () => {
    hub = await FakeHub.start();
    const c = connect(hub.url, KEY, false);
    c.start();
    await vi.waitFor(() => expect(hub!.received).toHaveLength(1));
    expect(hub.received[0]).toMatchObject({ type: 'hello', ffmpeg: false });
  });

  it('hello carries features when given; without them it is the plain hello', async () => {
    hub = await FakeHub.start();
    conn = new HubConnection({ hubUrl: hub.url, agentKey: KEY, version: '1.2.3', features: ['print'], log });
    conn.start();
    await vi.waitFor(() => expect(hub!.received).toHaveLength(1));
    expect(hub.received[0]).toMatchObject({ type: 'hello', features: ['print'] });
  });

  it('hello carries the last update until a hub has welcomed it, then no more', async () => {
    hub = await FakeHub.start();
    conn = new HubConnection({
      hubUrl: hub.url,
      agentKey: KEY,
      version: '1.2.4',
      lastUpdate: { version: '1.2.4', ok: true },
      log,
      timings: { backoffBaseMs: 10, backoffCapMs: 20 },
    });
    conn.start();
    await vi.waitFor(() => expect(hub!.received).toHaveLength(1));
    expect(hub.received[0]).toMatchObject({ type: 'hello', lastUpdate: { version: '1.2.4', ok: true } });
    await vi.waitFor(() => expect(hub!.sockets).toHaveLength(1));
    hub.sockets[0]!.close(1001, 'hub restarting');
    await vi.waitFor(() => expect(hub!.received.filter((m) => (m as { type: string }).type === 'hello')).toHaveLength(2));
    expect(hub.received.filter((m) => (m as { type: string }).type === 'hello')[1]).not.toHaveProperty('lastUpdate');
  });

  it('a hub message of a type it does not know is ignored and the connection keeps working (newer hubs)', async () => {
    hub = await FakeHub.start();
    const c = connect(hub.url);
    const assigns: HubToAgent[] = [];
    c.on('assign', (m) => assigns.push(m));
    c.start();
    await vi.waitFor(() => expect(hub!.sockets).toHaveLength(1));
    const ws = hub.sockets[0]!;
    ws.send(JSON.stringify({ type: 'somethingNew', reqId: 'r1' }));
    ws.send(JSON.stringify({ type: 'assign', printer: { id: 'p1', driver: 'sim', config: {}, secrets: {} } }));
    await vi.waitFor(() => expect(assigns).toHaveLength(1));
    expect(lines).toContain('WARN ignoring an invalid message from the hub');
  });

  it('fileUrl is the http(s) download URL for a transfer, without credentials', () => {
    expect(fileUrl('ws://hub.lan:8080/', 'abc')).toBe('http://hub.lan:8080/api/agent/files/abc');
    expect(fileUrl('wss://user:pw@hub.example/printhub?x=1', 'a_b-c')).toBe('https://hub.example/printhub/api/agent/files/a_b-c');
    expect(fileUrl('https://hub.example', 'a')).toBe('https://hub.example/api/agent/files/a');
    expect(fileUrl('http://127.0.0.1:3000', 'a')).toBe('http://127.0.0.1:3000/api/agent/files/a');
  });

  it('accepts ws:// and https:// style hub URLs, with or without a trailing slash or path prefix', async () => {
    hub = await FakeHub.start();
    const c = connect(`ws://127.0.0.1:${hub.port}/`);
    const got: HubToAgent[] = [];
    c.on('welcome', (m) => got.push(m));
    c.start();
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(hub.attempts[0]!.path).toBe('/api/agent/connect');
  });

  it('send() while disconnected drops the message instead of throwing', async () => {
    const c = connect('http://127.0.0.1:1');
    expect(c.send({ type: 'result', reqId: 'r', ok: true })).toBe(false);
  });

  it('a 401 at the upgrade → retries every 60 s, not sooner; the key is never logged', async () => {
    hub = await FakeHub.start();
    hub.reject401 = true;
    fakeTimers();
    connect(hub.url).start();
    await vi.waitFor(() => expect(hub!.attempts).toHaveLength(1));
    await vi.waitFor(() => expect(lines.join('\n')).toMatch(/401/));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(hub.attempts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(hub!.attempts).toHaveLength(2));
    // once the key is accepted again, it connects normally
    hub.reject401 = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(hub!.received.some((m) => (m as { type: string }).type === 'hello')).toBe(true));
    expect(lines.join('\n')).not.toContain(KEY);
  });

  it('a 4003 close (key revoked) is treated like a 401: retry in 60 s', async () => {
    hub = await FakeHub.start();
    hub.onHello = (ws) => ws.close(4003, 'key revoked');
    fakeTimers();
    connect(hub.url).start();
    await vi.waitFor(() => expect(lines.join('\n')).toMatch(/revoked/));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(hub.attempts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(hub!.attempts).toHaveLength(2));
  });

  it('a 1001 close (hub shutting down) or an unreachable hub → backoff from 1 s, doubling; reset after a welcome', async () => {
    hub = await FakeHub.start();
    const port = hub.port;
    fakeTimers();
    const c = connect(hub.url);
    let welcomes = 0;
    c.on('welcome', () => welcomes++);
    c.start();
    await vi.waitFor(() => expect(welcomes).toBe(1));
    // hub restarts: closes with 1001 and stays down for a while
    hub.sockets[0]!.close(1001, 'hub shutting down');
    await hub.stop();
    await vi.waitFor(() => expect(lines.join('\n')).toMatch(/1001/));
    // attempts at ~1 s, ~2 s, ~4 s (±20 %) all fail with ECONNREFUSED
    for (const max of [1_200, 2_400, 4_800]) {
      const before = lines.filter((l) => /retrying in/.test(l)).length;
      await vi.advanceTimersByTimeAsync(max);
      await vi.waitFor(() => expect(lines.filter((l) => /retrying in/.test(l)).length).toBe(before + 1));
    }
    // hub is back on the same port: next attempt (≤ 9.6 s) connects
    hub = await FakeHub.start(port);
    await vi.advanceTimersByTimeAsync(9_600);
    await vi.waitFor(() => expect(welcomes).toBe(2));
    // a welcome resets the backoff: the next drop retries after ~1 s again
    hub.sockets[0]!.close(1001, 'hub shutting down');
    await vi.waitFor(() => expect(hub!.sockets[0]!.readyState).toBe(3));
    await vi.advanceTimersByTimeAsync(1_200);
    await vi.waitFor(() => expect(welcomes).toBe(3));
  });

  it('no ping or message from the hub for 30 s → the connection is dropped and re-established', async () => {
    hub = await FakeHub.start();
    fakeTimers();
    const c = connect(hub.url);
    let welcomes = 0;
    c.on('welcome', () => welcomes++);
    c.start();
    await vi.waitFor(() => expect(welcomes).toBe(1));
    const first = hub.sockets[0]!;
    // a ping keeps it alive
    await vi.advanceTimersByTimeAsync(20_000);
    first.ping();
    await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(first.readyState).toBe(1);
    // silence for 30 s → dead
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(first.readyState).toBe(3));
    await vi.advanceTimersByTimeAsync(1_200);
    await vi.waitFor(() => expect(welcomes).toBe(2));
  });

  it('stop() closes the socket and cancels any pending reconnect', async () => {
    hub = await FakeHub.start();
    hub.reject401 = true;
    fakeTimers();
    const c = connect(hub.url);
    c.start();
    await vi.waitFor(() => expect(hub!.attempts).toHaveLength(1));
    await vi.waitFor(() => expect(lines.join('\n')).toMatch(/401/));
    await c.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(hub.attempts).toHaveLength(1);

    vi.useRealTimers();
    hub.reject401 = false;
    const d = connect(hub.url);
    let welcomed = false;
    d.on('welcome', () => (welcomed = true));
    d.start();
    await vi.waitFor(() => expect(welcomed).toBe(true));
    await d.stop();
    await vi.waitFor(() => expect(hub!.sockets.at(-1)!.readyState).toBe(3));
  });
});

describe('HubConnection onStatus (the status file)', () => {
  it('reports connected after a welcome and disconnected with the reason, never the key', async () => {
    hub = await FakeHub.start();
    const seen: { connected: boolean; detail: string }[] = [];
    conn = new HubConnection({ hubUrl: hub.url, agentKey: KEY, version: '1.2.3', log, onStatus: (s) => seen.push(s) });
    conn.start();
    await vi.waitFor(() => expect(seen).toEqual([{ connected: true, detail: 'connected' }]));
    await hub.stop();
    hub = null;
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]!.connected).toBe(false);
    expect(seen[1]!.detail).toMatch(/hub/);
    expect(JSON.stringify(seen)).not.toContain(KEY);
  });
});
