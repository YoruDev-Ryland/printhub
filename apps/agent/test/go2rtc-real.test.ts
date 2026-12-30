// The agent's go2rtc hardening against the real pinned go2rtc binary, not a fake:
// - unauthenticated API access is refused, and the management endpoints are gone even with the credentials;
// - `exec:`/`echo:`/`expr:` sources never run a command;
// - camera frames still flow: an HTTP MJPEG camera (what Moonraker webcams are) and, when ffmpeg is installed,
//   the simulator's ffmpeg source, through the agent's Go2rtcProcess and through the hub's go2rtc config.
//
// The binary is PRINTHUB_TEST_GO2RTC if set, else the pinned release fetched (and SHA-256 checked) by
// build/fetch-go2rtc.mjs, cached in dist/.cache.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { MoonrakerDriver, SIM_CAMERA_SOURCE } from '@printhub/drivers';
import { Go2rtcProcess, streamName, type Go2rtcClient } from '../src/go2rtc.js';
import { HUB_GO2RTC_CONFIG, Go2rtcClient as HubGo2rtcClient } from '../../server/src/cameras/go2rtc.js';
import { LocalCameraBackend } from '../../server/src/cameras/backend.js';
import type { Logger } from '../src/log.js';
import { FakeMoonraker } from '../../../packages/drivers/test/support/fake-moonraker.js';

const AGENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A 32x24 baseline JPEG (ffmpeg testsrc2). */
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgUFBcUFxsbGxsbGyAeICEhISAgICAhISEkJCQqKiokJCQhISQkKCgqKi4vLisrKisvLzIyMjw8OTlGRkhWVmf/xAB6AAADAQAAAAAAAAAAAAAAAAAEBgUHAQEBAQEAAAAAAAAAAAAAAAAGBAUCEAACAQMCBAcAAwEAAAAAAAABAhESAANBUQQhEzFhMyIyFIGxI0JxUhEAAQIEBgEFAQEAAAAAAAAAAQIREgADBDFBISJxMmGBsTRRshMz/8AAEQgAGAAgAwEiAAIRAAMRAD8Ay4nM+RlTQT/UAACSSTyA/wBNuGLi+PxsVDwSob24op/6qimPGbk4iCeISKmbpEJMFwhlgDvG3Pa2BSvQ6NPr9/SkzTXVTO9Onu8Lxb26NyregEPoFboQpi+uQwwA0xncq26f7bi5RHCfLkQjQsSBkX8Tmn82DIJ9JiQfSQQR3BEgjxFs3DcVxcsMb6SeSQANSSIAsfKafiIIxOrO1LGekHepKidhzM89xZvDmr5KmMjMytAPmUuS1JG47Rz2Fo13dZVOIqJ5UcI4YsWZt3b1zmRVJKqS6RJgJBKciWCmb7cN1xylcy+cfr8slNbGy+cfr8slNbPHqOBPN58tXKv0qVxe4uumtyF7i66a2uXMCv8AFXI9xP8A/9k=',
  'base64',
);

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const log: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let work = '';
let binary = '';
let camera: Server;
let cameraUrl = '';

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'printhub-real-go2rtc-'));
  if (process.env.PRINTHUB_TEST_GO2RTC) {
    binary = process.env.PRINTHUB_TEST_GO2RTC;
  } else {
    const script = pathToFileURL(join(AGENT_DIR, 'build', 'fetch-go2rtc.mjs')).href;
    const { fetchVendored } = (await import(script)) as { fetchVendored: () => Promise<Record<string, Buffer>> };
    const files = await fetchVendored();
    binary = join(work, 'go2rtc');
    await writeFile(binary, files.go2rtc!);
    await chmod(binary, 0o755);
  }
  // An HTTP MJPEG camera, like a Moonraker webcam's stream_url.
  camera = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=frame' });
    const send = () => res.write(Buffer.concat([Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${JPEG.length}\r\n\r\n`), JPEG, Buffer.from('\r\n')]));
    send();
    const t = setInterval(send, 100);
    req.on('close', () => clearInterval(t));
  });
  await new Promise<void>((r) => camera.listen(0, '127.0.0.1', r));
  const addr = camera.address();
  cameraUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/stream`;
}, 120_000);

afterAll(async () => {
  camera?.closeAllConnections();
  await new Promise<void>((r) => (camera ? camera.close(() => r()) : r()));
  await rm(work, { recursive: true, force: true });
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Every way into a command that go2rtc offers, aimed at `touch <file>`. */
async function tryExec(base: string, headers: Record<string, string>, file: string): Promise<void> {
  const cmds = [`exec:touch ${file}`, `echo:touch ${file}`, `expr:touch ${file}`, `exec:/usr/bin/touch ${file}`];
  for (const src of cmds) {
    const q = encodeURIComponent(src);
    const reqs: [string, string][] = [
      ['GET', `/api/frame.jpeg?src=${q}`],
      ['PUT', `/api/streams?name=evil&src=${q}`],
      ['PATCH', `/api/streams?name=evil&src=${q}`],
      ['GET', `/api/frame.jpeg?src=evil`],
      ['GET', `/api/stream.mjpeg?src=${q}`],
    ];
    for (const [method, path] of reqs) {
      const res = await fetch(`${base}${path}`, { method, headers, signal: AbortSignal.timeout(5_000) }).catch(() => null);
      await res?.body?.cancel();
    }
  }
  // the management API: rewrite the config with an exec stream, restart, then ask for it
  for (const [method, path, body] of [
    ['PATCH', '/api/config', `streams:\n  evil2: exec:touch ${file}\n`],
    ['POST', '/api/restart', undefined],
  ] as const) {
    const res = await fetch(`${base}${path}`, { method, headers, body, signal: AbortSignal.timeout(5_000) }).catch(() => null);
    await res?.body?.cancel();
  }
  await sleep(1_000);
  const res = await fetch(`${base}/api/frame.jpeg?src=evil2`, { headers, signal: AbortSignal.timeout(5_000) }).catch(() => null);
  await res?.body?.cancel();
  await sleep(500);
}

function openWs(url: string, headers: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    cleanups.push(() => ws.terminate());
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
}

/** The first binary message after asking go2rtc's ws API for MJPEG. */
async function firstMjpegFrame(ws: WebSocket): Promise<Buffer> {
  const frame = new Promise<Buffer>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no frame within 10 s')), 10_000);
    ws.on('message', (data, binary) => {
      if (!binary) return;
      clearTimeout(t);
      resolve(Buffer.from(data as Buffer));
    });
  });
  ws.send(JSON.stringify({ type: 'mjpeg' }));
  return frame;
}

describe.skipIf(process.platform === 'win32')('agent go2rtc, real pinned binary', () => {
  let proc: Go2rtcProcess;
  let client: Go2rtcClient;

  beforeAll(async () => {
    proc = new Go2rtcProcess({ binary, log, tmpRoot: work });
    client = await proc.client();
  }, 30_000);
  afterAll(async () => {
    await proc?.stop();
  });

  it('refuses every unauthenticated request, and wrong credentials, even from 127.0.0.1', async () => {
    for (const path of ['/api', '/api/streams', '/api/config', `/api/frame.jpeg?src=x`, '/']) {
      const res = await fetch(`${client.baseUrl}${path}`);
      await res.body?.cancel();
      expect(res.status, path).toBe(401);
    }
    const wrong = await fetch(`${client.baseUrl}/api/streams`, { headers: { authorization: `Basic ${Buffer.from('admin:admin').toString('base64')}` } });
    await wrong.body?.cancel();
    expect(wrong.status).toBe(401);
    await expect(openWs(client.wsUrl('x'), {})).rejects.toThrow(/401/);
  });

  it('with the credentials, only the four endpoints the client uses exist (no config, restart, exit, UI)', async () => {
    for (const path of ['/api', '/api/streams']) {
      const res = await fetch(`${client.baseUrl}${path}`, { headers: client.headers });
      await res.body?.cancel();
      expect(res.status, path).toBe(200);
    }
    for (const [method, path] of [
      ['GET', '/api/config'],
      ['POST', '/api/restart'],
      ['POST', '/api/exit?code=0'],
      ['GET', '/api/log'],
      ['GET', '/api/ffmpeg'],
      ['GET', '/api/stream.mjpeg?src=x'],
      ['GET', '/'],
    ]) {
      const res = await fetch(`${client.baseUrl}${path}`, { method, headers: client.headers });
      await res.body?.cancel();
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it('an exec:, echo: or expr: source never runs, with or without the credentials', async () => {
    const file = join(work, 'pwned-agent');
    await tryExec(client.baseUrl, {}, file);
    await tryExec(client.baseUrl, client.headers, file);
    expect(existsSync(file)).toBe(false);
    // go2rtc is still the same, working process
    const res = await fetch(`${client.baseUrl}/api`, { headers: client.headers });
    expect(res.status).toBe(200);
    await res.body?.cancel();
  }, 60_000);

  it('an HTTP MJPEG camera: frame and ws stream through the agent go2rtc', async () => {
    const name = streamName('printer-1', 'cam');
    await client.ensureStream(name, cameraUrl);
    const res = await client.frame(name, AbortSignal.timeout(10_000));
    expect(res.status).toBe(200);
    const jpeg = Buffer.from(await res.arrayBuffer());
    expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8');
    const ws = await openWs(client.wsUrl(name), client.headers);
    expect((await firstMjpegFrame(ws)).subarray(0, 2).toString('hex')).toBe('ffd8');
  }, 30_000);

  it('a Snapmaker’s own camera, asleep at first: frame and a moving ws stream through the agent go2rtc', async () => {
    // The same picture with a counter in a comment segment, so each one differs.
    const picture = (n: number) => Buffer.concat([JPEG.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, 4, n >> 8, n & 0xff]), JPEG.subarray(2)]);
    const f = await FakeMoonraker.start({ extraStatus: { print_task_config: {} } });
    cleanups.push(() => f.stop());
    f.monitor = { jpeg: picture(0), writtenAt: Date.now() - 3_600_000 };
    let n = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    f.onWake = () => {
      timer ??= setTimeout(() => (timer = setInterval(() => (f.monitor = { jpeg: picture(++n), writtenAt: Date.now() }), 200)), 2_000);
    };
    cleanups.push(() => clearInterval(timer));
    const d = new MoonrakerDriver('u1', { host: '127.0.0.1', port: f.port, tls: false }, {}, undefined, { loopbackCameras: true });
    cleanups.push(() => d.stop());
    await d.start();
    for (let i = 0; i < 100 && d.snapshot().capabilities.cameras.length === 0; i++) await sleep(20);
    const [cam] = d.snapshot().capabilities.cameras;
    const name = streamName('u1', cam!.id);
    await client.ensureStream(name, d.cameraSource(cam!.id)!);
    const res = await client.frame(name, AbortSignal.timeout(7_500)); // the agent's own limit
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 2).toString('hex')).toBe('ffd8');
    const ws = await openWs(client.wsUrl(name), client.headers);
    const seen = new Set<string>();
    ws.on('message', (data, binary) => binary && seen.add((data as Buffer).toString('base64')));
    ws.send(JSON.stringify({ type: 'mjpeg' }));
    await sleep(3_000);
    expect(seen.size).toBeGreaterThan(9); // about five a second
  }, 30_000);

  it('rtsp server stays closed: nothing listens on :8554', async () => {
    const open = await new Promise<boolean>((resolve) => {
      const sock = connect({ host: '127.0.0.1', port: 8554 });
      sock.once('connect', () => (sock.destroy(), resolve(true)));
      sock.once('error', () => resolve(false));
    });
    expect(open).toBe(false);
  });

  it('an rtsps:// source (and the bambu ffmpeg template) is accepted by PUT /api/streams', async () => {
    // Nothing is dialled until a consumer arrives; this only proves the rtsp client module is loaded.
    await client.registerStream('bambu-direct', 'rtspx://bblp:12345678@192.0.2.9:322/streaming/live/1');
    await client.registerStream('bambu-rtsps', 'rtsps://bblp:12345678@192.0.2.9:322/streaming/live/1');
    if (hasFfmpeg) await client.registerStream('bambu-ffmpeg', 'ffmpeg:rtsps://bblp:12345678@192.0.2.9:322/streaming/live/1#input=bambu#video=copy');
    const res = await fetch(`${client.baseUrl}/api/streams?src=bambu-rtsps`, { headers: client.headers });
    expect(res.status).toBe(200);
    await res.body?.cancel();
  });

  it.skipIf(!hasFfmpeg)('the simulator camera (an ffmpeg: source, which runs through exec) still works', async () => {
    const name = streamName('sim-1', 'chamber');
    await client.ensureStream(name, SIM_CAMERA_SOURCE);
    const res = await client.frame(name, AbortSignal.timeout(15_000));
    expect(res.status).toBe(200);
    const jpeg = Buffer.from(await res.arrayBuffer());
    expect(jpeg.length).toBeGreaterThan(1_000);
    expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8');
  }, 30_000);
});

describe.skipIf(process.platform === 'win32')("hub go2rtc (compose's inline config), real pinned binary", () => {
  let child: ChildProcess;
  let base = '';
  let dir = '';

  beforeAll(async () => {
    // compose runs: go2rtc -config /config/go2rtc.yaml -config '<HUB_GO2RTC_CONFIG>' with the API on :1984.
    // Here: a free loopback port instead, everything else as in compose.
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    await new Promise<void>((r) => srv.close(() => r()));
    dir = await mkdtemp(join(tmpdir(), 'printhub-hub-go2rtc-'));
    await writeFile(join(dir, 'go2rtc.yaml'), '');
    const inline = { ...HUB_GO2RTC_CONFIG, api: { ...HUB_GO2RTC_CONFIG.api, listen: `127.0.0.1:${port}` } };
    child = spawn(binary, ['-config', join(dir, 'go2rtc.yaml'), '-config', JSON.stringify(inline)], { stdio: 'ignore' });
    base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      const ok = await fetch(`${base}/api`).then((r) => (r.body?.cancel(), r.ok), () => false);
      if (ok) return;
      await sleep(100);
    }
    throw new Error('hub go2rtc did not start');
  }, 30_000);
  afterAll(async () => {
    child?.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  });

  it('management endpoints are gone and exec: sources never run', async () => {
    for (const [method, path] of [
      ['GET', '/api/config'],
      ['POST', '/api/restart'],
      ['GET', '/'],
    ]) {
      const res = await fetch(`${base}${path}`, { method });
      await res.body?.cancel();
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const file = join(work, 'pwned-hub');
    await tryExec(base, {}, file);
    expect(existsSync(file)).toBe(false);
  }, 60_000);

  it('an HTTP MJPEG camera through the hub backend: frame and stream', async () => {
    const backend = new LocalCameraBackend(new HubGo2rtcClient(base), { get: () => ({ cameraSource: () => cameraUrl }) } as never);
    const jpeg = await backend.frame('printer-2', 'cam');
    expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8');
    const ws = await backend.openStream('printer-2', 'cam');
    cleanups.push(() => ws.terminate());
    ws.resume();
    expect((await firstMjpegFrame(ws)).subarray(0, 2).toString('hex')).toBe('ffd8');
  }, 30_000);

  it.skipIf(!hasFfmpeg)("the hub's built-in simulator camera (SIM_CAMERA_SOURCE) still works", async () => {
    const backend = new LocalCameraBackend(new HubGo2rtcClient(base), { get: () => ({ cameraSource: () => SIM_CAMERA_SOURCE }) } as never, { frameTimeoutMs: 15_000 });
    const jpeg = await backend.frame('sim-2', 'chamber');
    expect(jpeg.length).toBeGreaterThan(1_000);
    expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8');
  }, 30_000);
});
