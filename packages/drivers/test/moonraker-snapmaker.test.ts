import { get } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { PrinterSnapshot } from '@printhub/shared';
import { MoonrakerDriver } from '../src/index.js';
import { StillCamera, type StillCameraOptions } from '../src/moonraker/still-camera.js';
import { FakeMoonraker, type FakeMoonrakerOptions } from './support/fake-moonraker.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const TASK = {
  filament_type: ['PLA', 'PETG', 'TPU', 'NONE'],
  filament_sub_type: ['Basic', 'NONE', '', 'NONE'],
  filament_vendor: ['Snapmaker', 'NONE', 'Generic', 'NONE'],
  filament_color_rgba: ['FF6A00FF', '112233FF', 'ABCDEFFF', 'FFFFFFFF'],
  filament_exist: [true, true, false, true],
};
const U1 = {
  print_task_config: TASK,
  'led cavity_led': { color_data: [[0, 0, 0, 1]] },
  'temperature_sensor cavity': { temperature: 34.2 },
};

async function u1(opts: FakeMoonrakerOptions = {}, loopbackCameras = true, apiKey?: string) {
  const f = await FakeMoonraker.start({ chamber: null, lightPin: null, extraStatus: U1, ...opts });
  cleanups.push(() => f.stop());
  const d = new MoonrakerDriver('p1', { host: '127.0.0.1', port: f.port, tls: false }, { apiKey }, undefined, { loopbackCameras });
  cleanups.push(() => d.stop());
  await d.start();
  return { f, d };
}

async function until(d: MoonrakerDriver, ok: (s: PrinterSnapshot) => boolean): Promise<PrinterSnapshot> {
  for (let i = 0; i < 300; i++) {
    const s = d.snapshot();
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out: ${JSON.stringify(d.snapshot())}`);
}

const picture = (n: number): Buffer => Buffer.from([0xff, 0xd8, n, n, n, 0xff, 0xd9]);

/** Collects the pictures of an MJPEG stream until closed. */
function watch(url: string) {
  const seen: Buffer[] = [];
  let ended = false;
  let raw = Buffer.alloc(0);
  const req = get(url, (res) => {
    res.on('data', (c: Buffer) => {
      raw = Buffer.concat([raw, c]);
      for (;;) {
        const head = raw.indexOf('\r\n\r\n');
        if (head < 0) return;
        const length = Number(/Content-Length: (\d+)/.exec(raw.subarray(0, head).toString())![1]);
        if (raw.length < head + 4 + length + 2) return;
        seen.push(raw.subarray(head + 4, head + 4 + length));
        raw = raw.subarray(head + 4 + length + 2);
      }
    });
    res.on('close', () => (ended = true));
    res.on('error', () => {});
  });
  req.on('error', () => (ended = true));
  cleanups.push(() => req.destroy());
  return { seen, close: () => req.destroy(), ended: () => ended };
}

async function soon(ok: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('Snapmaker U1', () => {
  it('reports the filament in each toolhead, and leaves an empty toolhead empty', async () => {
    const { d, f } = await u1();
    const s = await until(d, (x) => x.state === 'idle');
    expect(s.slots.map(({ material, colorHex, brand }) => ({ material, colorHex, brand }))).toEqual([
      { material: 'PLA', colorHex: '#ff6a00', brand: 'Snapmaker' },
      { material: 'PETG', colorHex: '#112233', brand: null },
      { material: null, colorHex: null, brand: null }, // remembered as TPU, but nothing is loaded
      { material: null, colorHex: null, brand: null },
    ]);
    f.setStatus({ print_task_config: { filament_exist: [true, true, true, true] } });
    const loaded = await until(d, (x) => x.slots[2]!.material === 'TPU');
    expect(loaded.slots[2]).toMatchObject({ colorHex: '#abcdef', brand: 'Generic' });
  });

  it('shows and switches the light in the chamber', async () => {
    const { d, f } = await u1();
    const s = await until(d, (x) => x.light === true);
    expect(s.capabilities).toMatchObject({ light: true, commands: { setLight: true } });
    await d.command({ kind: 'setLight', on: false });
    await until(d, (x) => x.light === false);
    await d.command({ kind: 'setLight', on: true });
    await until(d, (x) => x.light === true);
    expect(f.calls.filter((c) => c.method === 'printer.gcode.script').map((c) => (c.params as { script: string }).script)).toEqual([
      'SET_LED LED=cavity_led RED=0 GREEN=0 BLUE=0 WHITE=0',
      'SET_LED LED=cavity_led RED=1 GREEN=1 BLUE=1 WHITE=1',
    ]);
  });

  it('shows the cavity sensor as the chamber, not as an extra sensor', async () => {
    const { d } = await u1();
    const s = await until(d, (x) => x.state === 'idle');
    expect(s.chamber).toEqual({ current: 34.2, target: null });
    expect(s.sensors).toEqual([]);
  });

  it('streams its own camera: wakes it only when watched, with the API key, and never shows an old picture', async () => {
    const { d, f } = await u1({ apiKey: 'k3y' }, true, 'k3y');
    f.monitor = { jpeg: picture(1), writtenAt: Date.now() - 3_600_000 };
    f.onWake = () => (f.monitor = { jpeg: picture(2), writtenAt: Date.now() });
    const s = await until(d, (x) => x.capabilities.cameras.length === 1);
    expect(s.capabilities).toMatchObject({ cameras: [{ id: 'snapmaker', label: 'Chamber' }], cameraHint: null });
    const source = d.cameraSource('snapmaker')!;
    expect(source).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]{20,}$/);
    expect(JSON.stringify(s)).not.toContain(source);
    const woken = () => f.calls.filter((c) => c.method === 'camera.start_monitor');
    expect(woken()).toHaveLength(0);
    const w = watch(source);
    await soon(() => w.seen.length > 0, 'a picture');
    expect(w.seen[0]).toEqual(picture(2));
    expect(woken()).toHaveLength(1);
    expect(woken()[0]!.params).toMatchObject({ domain: 'lan', req_id: 1 });
    expect(f.monitorHeaders[0]!['x-api-key']).toBe('k3y');
    await d.stop();
    await soon(w.ended, 'the stream to end');
    expect(d.cameraSource('snapmaker')).toBeNull();
  });

  it('says how to get the camera where the relay cannot be reached', async () => {
    const { d } = await u1({}, false);
    const s = await until(d, (x) => x.state === 'idle');
    expect(s.capabilities).toMatchObject({ cameras: [], cameraHint: 'Connect this printer through an agent to see its camera' });
  });

  it('uses the MJPEG stream of camera-streamer when the printer lists that instead', async () => {
    const cam = { name: 'case', uid: 'u-case', service: 'webrtc-camerastreamer', stream_url: '/webcam/webrtc', snapshot_url: '/webcam/snapshot.jpg', enabled: true };
    const { d } = await u1({ webcams: [cam] });
    const s = await until(d, (x) => x.state === 'idle');
    expect(s.capabilities.cameras).toEqual([{ id: 'u-case', label: 'case' }]);
    expect(d.cameraSource('u-case')).toBe('http://127.0.0.1/webcam/stream.mjpg');
    expect(d.cameraSource('snapmaker')).toBeNull();
  });

  it('other Klipper printers are offered no such camera', async () => {
    const { d } = await u1({ extraStatus: {} });
    const s = await until(d, (x) => x.state === 'idle');
    expect(s.capabilities).toMatchObject({ cameras: [], cameraHint: null });
  });
});

describe('StillCamera', () => {
  async function relay(timings: StillCameraOptions['timings'] = {}) {
    const f = await FakeMoonraker.start();
    cleanups.push(() => f.stop());
    f.monitor = { jpeg: picture(1), writtenAt: Date.now() };
    let wakes = 0;
    const cam = new StillCamera({
      url: `http://127.0.0.1:${f.port}/server/files/camera/monitor.jpg`,
      headers: {},
      wake: async () => void wakes++,
      timings: { pollMs: 5, ...timings },
    });
    cleanups.push(() => cam.stop());
    await cam.start();
    return { f, cam, wakes: () => wakes };
  }

  it('sends each picture once, skips half-written ones, and stops reading when nobody watches', async () => {
    const { f, cam, wakes } = await relay();
    const w = watch(cam.source!);
    await soon(() => w.seen.length === 1, 'the first picture');
    f.monitor = { jpeg: picture(2).subarray(0, 4), writtenAt: Date.now() };
    await new Promise((r) => setTimeout(r, 50));
    f.monitor = { jpeg: picture(2), writtenAt: Date.now() };
    await soon(() => w.seen.length === 2, 'the second picture');
    await new Promise((r) => setTimeout(r, 50));
    expect(w.seen).toEqual([picture(1), picture(2)]);
    expect(wakes()).toBe(1);
    w.close();
    await new Promise((r) => setTimeout(r, 100));
    const reads = f.monitorHeaders.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(f.monitorHeaders.length).toBe(reads);
  });

  it('wakes a camera that went quiet again, and ends the stream when it stays quiet', async () => {
    const { cam, wakes } = await relay({ rewakeMs: 40, giveUpMs: 200 });
    const w = watch(cam.source!);
    await soon(w.ended, 'the stream to end');
    expect(wakes()).toBeGreaterThan(2);
  });

  it('keeps a watched camera awake', async () => {
    const { f, cam, wakes } = await relay({ keepAwakeMs: 60, rewakeMs: 10_000, giveUpMs: 20_000 });
    let n = 2;
    const timer = setInterval(() => (f.monitor = { jpeg: picture(n++ % 200), writtenAt: Date.now() }), 10);
    cleanups.push(() => clearInterval(timer));
    watch(cam.source!);
    await soon(() => wakes() >= 3, 'more wake requests');
  });

  it('answers nothing without the secret path', async () => {
    const { cam } = await relay();
    expect((await fetch(new URL('/', cam.source!))).status).toBe(404);
  });
});
