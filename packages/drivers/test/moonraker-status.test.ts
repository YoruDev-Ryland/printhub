import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrinterSnapshotSchema, type PrinterSnapshot } from '@printhub/shared';
import { MoonrakerDriver, moonrakerDriverFactory } from '../src/moonraker/driver.js';
import { moonrakerConfigSchema } from '../src/moonraker/config.js';
import { defaultFactories } from '../src/index.js';
import { FakeMoonraker, type FakeMoonrakerOptions } from './support/index.js';

// Real I/O (the fake's sockets) runs on real time; the driver's timers (throttle, heartbeat, backoff) run on fake time.
const realSetTimeout = globalThis.setTimeout;
const tick = (ms = 5) => new Promise<void>((r) => realSetTimeout(r, ms));

let fake: FakeMoonraker | undefined;
let drivers: MoonrakerDriver[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  await Promise.all(drivers.map((d) => d.stop()));
  drivers = [];
  await fake?.stop();
  fake = undefined;
  vi.useRealTimers();
});

async function startFake(opts: FakeMoonrakerOptions = {}): Promise<FakeMoonraker> {
  fake = await FakeMoonraker.start(opts);
  return fake;
}

function make(port: number, secrets: Record<string, string> = {}) {
  const d = moonrakerDriverFactory({ id: 'p1', config: { host: '127.0.0.1', port }, secrets }) as MoonrakerDriver;
  drivers.push(d);
  const snaps: PrinterSnapshot[] = [];
  d.onSnapshot((s) => snaps.push(s));
  return { d, snaps };
}

/** Wait (real time, fake clock frozen) until the predicate holds for the driver's current snapshot. */
async function until(d: MoonrakerDriver, pred: (s: PrinterSnapshot) => boolean, what: string, realMs = 2000): Promise<PrinterSnapshot> {
  for (let waited = 0; waited < realMs; waited += 5) {
    if (pred(d.snapshot())) return d.snapshot();
    await tick();
  }
  throw new Error(`timed out waiting for ${what}; last snapshot: ${JSON.stringify(d.snapshot())}`);
}

/** Advance fake time in small steps, letting real I/O settle between steps. */
async function advance(ms: number, step = 250): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - t));
    await tick(2);
  }
}

describe('MoonrakerDriver status', () => {
  it('is registered in defaultFactories with its config schema', () => {
    const f = defaultFactories().moonraker;
    expect(f).toBe(moonrakerDriverFactory);
    expect(f?.configSchema).toBe(moonrakerConfigSchema);
    expect(f?.configSchema?.safeParse({ host: 'http://x' }).success).toBe(false);
  });

  it('start() resolves before the printer is reachable', async () => {
    // A port nothing listens on: grab one from a fake, then stop it.
    const port = (await startFake()).port;
    await fake!.stop();
    fake = undefined;
    const { d } = make(port);
    let resolved = false;
    void d.start().then(() => (resolved = true));
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(true);
    expect(d.snapshot().state).toBe('offline');
    PrinterSnapshotSchema.parse(d.snapshot());
    // Keeps trying in the background and stays offline.
    await tick(50);
    await advance(3000);
    expect(d.snapshot().state).toBe('offline');
  });

  it('connects and reports 4 tools, nozzle 0.4, chamber, light', async () => {
    const f = await startFake();
    const { d, snaps } = make(f.port);
    await d.start();
    const s = await until(d, (x) => x.state === 'idle', 'idle');
    expect(PrinterSnapshotSchema.parse(s)).toBeTruthy();
    expect(s.tools.map((t) => [t.label, t.nozzleDiameterMm, t.active])).toEqual([
      ['T0', 0.4, true],
      ['T1', 0.4, false],
      ['T2', 0.4, false],
      ['T3', 0.4, false],
    ]);
    expect(s.slots).toHaveLength(4);
    expect(s.bedClear).toBe(true);
    expect(s.chamber).toEqual({ current: 24, target: null });
    expect(s.capabilities.chamberTemp).toBe(true);
    expect(s.capabilities.light).toBe(true);
    expect(s.light).toBe(false);
    expect(s.fans).toEqual([{ id: 'part', label: 'Part cooling', pct: 0 }]);
    expect(s.info.firmware).toBe('v2025.01-fake-kalico');

    // Live updates arrive through the subscription.
    f.setStatus({ 'output_pin caselight': { value: 1 }, extruder2: { temperature: 210, target: 215 }, toolhead: { extruder: 'extruder2' } });
    const s2 = await until(d, (x) => x.light === true && x.tools[2]!.active, 'light + T2');
    expect(s2.tools[2]!.temp).toEqual({ current: 210, target: 215 });

    // Snapshots are emitted at most once per 500 ms.
    await advance(600);
    expect(snaps.length).toBeGreaterThan(0);
    expect(snaps.at(-1)!.light).toBe(true);
    const times = snaps.map((x) => Date.parse(x.updatedAt));
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(500);

    // Heartbeat measures latency.
    await advance(10_000);
    await until(d, (x) => x.info.latencyMs !== null, 'latency');
  });

  it('fetches file metadata when the filename changes', async () => {
    const f = await startFake();
    f.setFileMetadata('benchy.gcode', { estimated_time: 3600, layer_count: 240 });
    const { d } = make(f.port);
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
    f.setStatus({ print_stats: { state: 'printing', filename: 'benchy.gcode', print_duration: 1 }, virtual_sdcard: { progress: 0 } });
    const s = await until(d, (x) => x.job?.totalLayers === 240, 'metadata');
    expect(s.job?.remainingS).toBe(3600);
    expect(f.calls.filter((c) => c.method === 'server.files.metadata')).toHaveLength(1);
  });

  it('drop mid-print → offline, then reconnects and reports printing', async () => {
    const f = await startFake();
    const { d, snaps } = make(f.port);
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
    f.setStatus({ print_stats: { state: 'printing', filename: 'a.gcode', print_duration: 60 }, virtual_sdcard: { progress: 0.5 } });
    await until(d, (x) => x.state === 'printing', 'printing');

    f.dropConnections();
    await until(d, (x) => x.state === 'offline', 'offline after drop');
    await advance(600);
    expect(snaps.at(-1)!.state).toBe('offline');

    await advance(1300); // first retry within 1 s ± 20 %
    const s = await until(d, (x) => x.state === 'printing', 'printing after reconnect');
    expect(s.job?.progressPct).toBe(50);
    expect(f.connectionCount).toBe(1);
  });

  it('unresponsive Moonraker → offline within 15 s', async () => {
    const f = await startFake();
    const { d } = make(f.port);
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
    f.setUnresponsive(true);
    await advance(10_000);
    expect(d.snapshot().state).toBe('idle'); // the heartbeat is out, not yet late
    await advance(5_000);
    await until(d, (x) => x.state === 'offline', 'offline within 15 s', 200);

    f.setUnresponsive(false);
    await advance(2_000);
    await until(d, (x) => x.state === 'idle', 'idle after recovery');
  });

  it('a slow but alive Moonraker (server.info answered after 8 s) stays online', async () => {
    const f = await startFake();
    const { d } = make(f.port);
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
    f.setReplyDelay(8_000);
    // Like a real Klipper, temperatures keep streaming while the host is slow to answer requests.
    for (let t = 1; t <= 40; t++) {
      f.setStatus({ heater_bed: { temperature: 24 + t / 10 } });
      await advance(1_000);
      expect(d.snapshot().state, `at ${t} s`).toBe('idle');
    }
    expect(f.connectionCount).toBe(1); // never reconnected
    expect(d.snapshot().info.latencyMs).toBeGreaterThanOrEqual(8_000);
  });

  it('klippy shutdown → error with Klipper message; ready again → idle', async () => {
    const f = await startFake();
    const { d } = make(f.port);
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
    f.setKlippy('shutdown', 'MCU lost');
    const s = await until(d, (x) => x.state === 'error', 'error');
    expect(s.error).toEqual({ code: 'KLIPPY_SHUTDOWN', message: 'MCU lost', action: 'Restart the firmware from Fluidd or Mainsail' });
    f.setKlippy('ready');
    await until(d, (x) => x.state === 'idle', 'idle again');
  });

  it('klippy error (disconnected) → error with its message via the heartbeat or notification', async () => {
    const f = await startFake();
    const { d } = make(f.port);
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
    f.setKlippy('error', 'Option "foo" is not valid');
    const s = await until(d, (x) => x.state === 'error', 'error');
    expect(s.error).toMatchObject({ code: 'KLIPPY_ERROR', message: 'Option "foo" is not valid' });
    f.setKlippy('startup');
    await until(d, (x) => x.state === 'offline', 'offline during startup');
    f.setKlippy('ready');
    await until(d, (x) => x.state === 'idle', 'idle');
  });

  it('a print completing sets bedClear false', async () => {
    const f = await startFake();
    const { d } = make(f.port);
    await d.start();
    await until(d, (x) => x.state === 'idle' && x.bedClear, 'idle, bed clear');
    f.setStatus({ print_stats: { state: 'printing', filename: 'a.gcode' } });
    await until(d, (x) => x.state === 'printing', 'printing');
    f.setStatus({ print_stats: { state: 'complete' }, virtual_sdcard: { progress: 1 } });
    const s = await until(d, (x) => x.state === 'finished', 'finished');
    expect(s.bedClear).toBe(false);
    f.setStatus({ print_stats: { state: 'standby' } });
    expect((await until(d, (x) => x.state === 'idle', 'idle')).bedClear).toBe(false);
  });

  it('wrong API key → error AUTH; message does not contain the key', async () => {
    const key = 'wrong-key-1234567890';
    const f = await startFake({ apiKey: 'the-right-key' });
    const { d, snaps } = make(f.port, { apiKey: key });
    await d.start();
    const s = await until(d, (x) => x.state === 'error', 'auth error');
    expect(s.error).toMatchObject({ code: 'AUTH', message: 'Moonraker rejected the API key' });
    await advance(600);
    expect(JSON.stringify([s, ...snaps])).not.toContain(key);
    await until(d, () => f.connectionCount === 0, 'socket closed after the rejection');

    // Retries every 60 s, not on the fast backoff.
    const attempts = () => f.calls.filter((c) => c.method === 'server.info').length;
    const before = attempts();
    await advance(30_000);
    expect(attempts()).toBe(before);
    await advance(31_000);
    await until(d, () => attempts() === before + 1, 'retry after 60 s');
    expect(d.snapshot().error?.code).toBe('AUTH');
  });

  it("another wording of Moonraker's unauthorized error ('Unauthorized request') → AUTH", async () => {
    const f = await startFake({ apiKey: 'the-right-key', unauthorizedMessage: 'Unauthorized request' });
    const { d } = make(f.port, { apiKey: 'nope' });
    await d.start();
    const s = await until(d, (x) => x.state === 'error', 'auth error');
    expect(s.error?.code).toBe('AUTH');
  });

  it('-32602 from the parameterless server.info (any message) → AUTH', async () => {
    const f = await startFake({ apiKey: 'the-right-key', unauthorizedMessage: 'Forbidden' });
    const { d } = make(f.port, { apiKey: 'nope' });
    await d.start();
    const s = await until(d, (x) => x.state === 'error', 'auth error');
    expect(s.error?.code).toBe('AUTH');
  });

  it('the right API key is sent as X-Api-Key and works', async () => {
    const f = await startFake({ apiKey: 'the-right-key' });
    const { d } = make(f.port, { apiKey: 'the-right-key' });
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
  });

  it('a proxy refusing the upgrade with 401 is also an AUTH error', async () => {
    const f = await startFake({ apiKey: 'the-right-key', rejectUnauthorizedUpgrade: true });
    const { d } = make(f.port, { apiKey: 'nope' });
    await d.start();
    const s = await until(d, (x) => x.state === 'error', 'auth error');
    expect(s.error?.code).toBe('AUTH');
  });

  it('stop() closes the socket and stops reconnecting', async () => {
    const f = await startFake();
    const { d } = make(f.port);
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
    await d.stop();
    await until(d, () => f.connectionCount === 0, 'socket closed');
    const calls = f.calls.length;
    await advance(120_000, 1000);
    expect(f.connectionCount).toBe(0);
    expect(f.calls.length).toBe(calls);
    expect(d.snapshot().state).toBe('offline');
  });
});
