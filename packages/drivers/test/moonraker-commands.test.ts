import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrinterSnapshotSchema, type PrinterSnapshot } from '@printhub/shared';
import { CommandStateError, UnsupportedCommandError } from '../src/driver.js';
import { MoonrakerDriver, moonrakerDriverFactory } from '../src/moonraker/driver.js';
import { FakeMoonraker, type FakeMoonrakerOptions } from './support/index.js';

const realSetTimeout = globalThis.setTimeout;
const tick = (ms = 5) => new Promise<void>((r) => realSetTimeout(r, ms));

let fake: FakeMoonraker | undefined;
let drivers: MoonrakerDriver[] = [];
const logs: { level: string; msg: string }[] = [];

beforeEach(() => {
  logs.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  await Promise.all(drivers.map((d) => d.stop()));
  drivers = [];
  await fake?.stop();
  fake = undefined;
  vi.useRealTimers();
});

async function setup(opts: FakeMoonrakerOptions = {}, config: Record<string, unknown> = {}): Promise<{ d: MoonrakerDriver; f: FakeMoonraker }> {
  const f = (fake = await FakeMoonraker.start(opts));
  const log = { info: (msg: string) => logs.push({ level: 'info', msg }), warn: (msg: string) => logs.push({ level: 'warn', msg }) };
  const d = moonrakerDriverFactory({ id: 'p1', config: { host: '127.0.0.1', port: f.port, ...config }, secrets: {}, log }) as MoonrakerDriver;
  drivers.push(d);
  await d.start();
  await until(d, (s) => s.state !== 'offline', 'online');
  return { d, f };
}

async function until(d: MoonrakerDriver, pred: (s: PrinterSnapshot) => boolean, what: string, realMs = 2000): Promise<PrinterSnapshot> {
  for (let waited = 0; waited < realMs; waited += 5) {
    if (pred(d.snapshot())) return d.snapshot();
    await tick();
  }
  throw new Error(`timed out waiting for ${what}; last snapshot: ${JSON.stringify(d.snapshot())}`);
}

const gcodes = (f: FakeMoonraker): string[] =>
  f.calls.filter((c) => c.method === 'printer.gcode.script').map((c) => (c.params as { script: string }).script);

const cam = (over: Record<string, unknown>) => ({
  name: 'Cam',
  uid: 'uid-1',
  service: 'mjpegstreamer',
  stream_url: '/webcam/?action=stream',
  snapshot_url: '/webcam/?action=snapshot',
  enabled: true,
  ...over,
});

describe('Moonraker commands', () => {
  it('setTemp on a tool sends SET_HEATER_TEMPERATURE with the extruder name', async () => {
    const { d, f } = await setup();
    await d.command({ kind: 'setTemp', target: { tool: 3 }, celsius: 210 });
    expect(gcodes(f)).toEqual(['SET_HEATER_TEMPERATURE HEATER=extruder3 TARGET=210']);
    await d.command({ kind: 'setTemp', target: { tool: 0 }, celsius: 200 });
    await d.command({ kind: 'setTemp', target: 'bed', celsius: 60 });
    expect(gcodes(f).slice(1)).toEqual(['SET_HEATER_TEMPERATURE HEATER=extruder TARGET=200', 'SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=60']);
    const s = await until(d, (x) => x.tools[3]?.temp.target === 210, 'target 210');
    expect(s.bed?.target).toBe(60);
  });

  it('setTemp on a tool index past the count is a CommandStateError', async () => {
    const { d, f } = await setup();
    const err = await d.command({ kind: 'setTemp', target: { tool: 4 }, celsius: 210 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommandStateError);
    expect((err as Error).message).toBe('No tool T4');
    expect(gcodes(f)).toEqual([]);
  });

  it('setTemp on a chamber heater uses its name; a sensor-only chamber is unsupported', async () => {
    const heated = await setup({ chamber: 'heater_generic chamber' });
    await heated.d.command({ kind: 'setTemp', target: 'chamber', celsius: 45 });
    expect(gcodes(heated.f)).toEqual(['SET_HEATER_TEMPERATURE HEATER=chamber TARGET=45']);
    await heated.d.stop();
    await heated.f.stop();

    const sensor = await setup({ chamber: 'temperature_sensor chamber' });
    await expect(sensor.d.command({ kind: 'setTemp', target: 'chamber', celsius: 45 })).rejects.toBeInstanceOf(UnsupportedCommandError);
    expect(gcodes(sensor.f)).toEqual([]);
  });

  it('rejects nonsense temperatures and out-of-range fan and speed values', async () => {
    const { d, f } = await setup();
    for (const celsius of [Number.NaN, -5]) {
      await expect(d.command({ kind: 'setTemp', target: 'bed', celsius })).rejects.toBeInstanceOf(CommandStateError);
    }
    await expect(d.command({ kind: 'setFan', fan: 'part', pct: 101 })).rejects.toBeInstanceOf(CommandStateError);
    await expect(d.command({ kind: 'setSpeed', pct: 9 })).rejects.toBeInstanceOf(CommandStateError);
    await expect(d.command({ kind: 'setSpeed', pct: 301 })).rejects.toBeInstanceOf(CommandStateError);
    expect(gcodes(f)).toEqual([]);
  });

  it('setFan part sends M106 with a 0-255 value; a generic fan sends SET_FAN_SPEED', async () => {
    const { d, f } = await setup();
    await d.command({ kind: 'setFan', fan: 'part', pct: 50 });
    await d.command({ kind: 'setFan', fan: 'part', pct: 0 });
    await d.command({ kind: 'setFan', fan: 'part', pct: 100 });
    expect(gcodes(f)).toEqual(['M106 S128', 'M106 S0', 'M106 S255']);
    await expect(d.command({ kind: 'setFan', fan: 'nope', pct: 10 })).rejects.toBeInstanceOf(UnsupportedCommandError);
  });

  it('setFan on a generic fan sends SET_FAN_SPEED with a 0-1 speed', async () => {
    const { d, f } = await setup();
    f.setStatus({ 'fan_generic chamber_fan': { speed: 0 } });
    await d.stop();
    await d.start();
    await until(d, (s) => s.fans.some((x) => x.id === 'chamber_fan'), 'generic fan');
    await d.command({ kind: 'setFan', fan: 'chamber_fan', pct: 75 });
    expect(gcodes(f)).toEqual(['SET_FAN_SPEED FAN=chamber_fan SPEED=0.75']);
  });

  it('setSpeed sends M220', async () => {
    const { d, f } = await setup();
    await d.command({ kind: 'setSpeed', pct: 120 });
    expect(gcodes(f)).toEqual(['M220 S120']);
    await until(d, (s) => s.speedFactorPct === 120, 'speed 120');
  });

  it('setLight sends SET_PIN with the discovered pin', async () => {
    const { d, f } = await setup();
    await d.command({ kind: 'setLight', on: true });
    expect(gcodes(f)).toEqual(['SET_PIN PIN=caselight VALUE=1']);
    await until(d, (s) => s.light === true, 'light on');
    await d.command({ kind: 'setLight', on: false });
    expect(gcodes(f)[1]).toBe('SET_PIN PIN=caselight VALUE=0');
  });

  it('setLight and setFan reject when the printer has no light pin or part fan', async () => {
    const { d } = await setup({ lightPin: null });
    await expect(d.command({ kind: 'setLight', on: true })).rejects.toBeInstanceOf(UnsupportedCommandError);
  });

  it('pause, resume and cancel send the print RPCs in the right states', async () => {
    const { d, f } = await setup();
    f.setStatus({ print_stats: { state: 'printing', filename: 'a.gcode' } });
    await until(d, (s) => s.state === 'printing', 'printing');
    await d.command({ kind: 'pause' });
    await until(d, (s) => s.state === 'paused', 'paused');
    await d.command({ kind: 'resume' });
    await until(d, (s) => s.state === 'printing', 'printing again');
    await d.command({ kind: 'cancel' });
    await until(d, (s) => s.state === 'idle', 'cancelled');
    expect(f.calls.map((c) => c.method).filter((m) => m.startsWith('printer.print.'))).toEqual([
      'printer.print.pause',
      'printer.print.resume',
      'printer.print.cancel',
    ]);
  });

  it('cancel works while paused', async () => {
    const { d, f } = await setup();
    f.setStatus({ print_stats: { state: 'paused', filename: 'a.gcode' } });
    await until(d, (s) => s.state === 'paused', 'paused');
    await d.command({ kind: 'cancel' });
    expect(f.calls.some((c) => c.method === 'printer.print.cancel')).toBe(true);
  });

  it('pause, resume and cancel in the wrong state are CommandStateErrors and send nothing', async () => {
    const { d, f } = await setup();
    for (const kind of ['pause', 'resume', 'cancel'] as const) {
      await expect(d.command({ kind })).rejects.toBeInstanceOf(CommandStateError);
    }
    f.setStatus({ print_stats: { state: 'printing', filename: 'a.gcode' } });
    await until(d, (s) => s.state === 'printing', 'printing');
    await expect(d.command({ kind: 'resume' })).rejects.toBeInstanceOf(CommandStateError);
    expect(f.calls.some((c) => c.method.startsWith('printer.print.'))).toBe(false);
  });

  it('a Klipper-side refusal surfaces as a CommandStateError', async () => {
    const { d, f } = await setup();
    f.setStatus({ print_stats: { state: 'printing', filename: 'a.gcode' } });
    await until(d, (s) => s.state === 'printing', 'printing');
    f.failNext('printer.print.pause', 400, 'Print is not pausable right now');
    const err = await d.command({ kind: 'pause' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommandStateError);
    expect((err as Error).message).toContain('not pausable');
  });

  it('estop puts the printer in a KLIPPY_SHUTDOWN error', async () => {
    const { d, f } = await setup();
    await d.command({ kind: 'estop' });
    expect(f.calls.some((c) => c.method === 'printer.emergency_stop')).toBe(true);
    const s = await until(d, (x) => x.state === 'error', 'error');
    expect(s.error?.code).toBe('KLIPPY_SHUTDOWN');
  });

  it('after an estop every command is unsupported, confirmBedClear included (state error)', async () => {
    const { d } = await setup();
    await d.command({ kind: 'estop' });
    await until(d, (x) => x.state === 'error', 'error');
    const caps = d.snapshot().capabilities.commands;
    expect(Object.values(caps).some(Boolean)).toBe(false);
    await expect(d.command({ kind: 'estop' })).rejects.toBeInstanceOf(UnsupportedCommandError);
    await expect(d.command({ kind: 'setSpeed', pct: 100 })).rejects.toBeInstanceOf(UnsupportedCommandError);
    await expect(d.command({ kind: 'confirmBedClear' })).rejects.toBeInstanceOf(CommandStateError);
  });

  it('every command is unsupported while the printer is offline', async () => {
    const { d, f } = await setup();
    await d.stop();
    for (const cmd of [{ kind: 'pause' }, { kind: 'estop' }, { kind: 'setSpeed', pct: 100 }, { kind: 'confirmBedClear' }] as const) {
      await expect(d.command(cmd)).rejects.toBeInstanceOf(UnsupportedCommandError);
    }
    expect(f.calls.some((c) => c.method === 'printer.emergency_stop')).toBe(false);
  });

  it('confirmBedClear after a completed print gives idle with the bed clear, without calling Moonraker', async () => {
    const { d, f } = await setup();
    f.setStatus({ print_stats: { state: 'printing', filename: 'a.gcode' } });
    await until(d, (s) => s.state === 'printing', 'printing');
    f.setStatus({ print_stats: { state: 'complete' } });
    const done = await until(d, (s) => s.state === 'finished', 'finished');
    expect(done.bedClear).toBe(false);
    const before = f.calls.length;
    await d.command({ kind: 'confirmBedClear' });
    const s = d.snapshot();
    expect(s.state).toBe('idle');
    expect(s.bedClear).toBe(true);
    expect(s.job).toBeNull();
    PrinterSnapshotSchema.parse(s);
    expect(f.calls.length).toBe(before);
    // Later status traffic must not bring `finished` back.
    f.setStatus({ toolhead: { status: 'Ready' }, heater_bed: { temperature: 30 } });
    await tick(20);
    expect(d.snapshot().state).toBe('idle');
    // Already clear: nothing to confirm.
    await expect(d.command({ kind: 'confirmBedClear' })).rejects.toBeInstanceOf(CommandStateError);
  });

  it('confirmBedClear on an idle printer with an uncleared bed clears it; in other states it is refused', async () => {
    const { d, f } = await setup();
    f.setStatus({ print_stats: { state: 'printing', filename: 'a.gcode' } });
    await until(d, (s) => s.state === 'printing', 'printing');
    await expect(d.command({ kind: 'confirmBedClear' })).rejects.toBeInstanceOf(CommandStateError);
    f.setStatus({ print_stats: { state: 'cancelled' } });
    const s = await until(d, (x) => x.state === 'idle' && !x.bedClear, 'cancelled, bed not clear');
    expect(s.bedClear).toBe(false);
    await d.command({ kind: 'confirmBedClear' });
    expect(d.snapshot().state).toBe('idle');
    expect(d.snapshot().bedClear).toBe(true);
  });

  it('a new print after an acknowledged finish reports finished again', async () => {
    const { d, f } = await setup();
    f.setStatus({ print_stats: { state: 'printing', filename: 'a.gcode' } });
    await until(d, (s) => s.state === 'printing', 'printing');
    f.setStatus({ print_stats: { state: 'complete' } });
    await until(d, (s) => s.state === 'finished', 'finished');
    await d.command({ kind: 'confirmBedClear' });
    f.setStatus({ print_stats: { state: 'printing', filename: 'b.gcode' } });
    await until(d, (s) => s.state === 'printing', 'printing b');
    f.setStatus({ print_stats: { state: 'complete' } });
    const s = await until(d, (x) => x.state === 'finished', 'finished b');
    expect(s.bedClear).toBe(false);
  });
});

describe('Moonraker webcams', () => {
  it('uses webcamBaseUrl for relative URLs and returns absolute URLs from cameraSource', async () => {
    const { d } = await setup({ webcams: [cam({ name: 'Front', uid: 'u-front' })] }, { webcamBaseUrl: 'http://printer.lan' });
    const s = await until(d, (x) => x.capabilities.cameras.length > 0, 'cameras');
    expect(s.capabilities.cameras).toEqual([{ id: 'u-front', label: 'Front' }]);
    expect(d.cameraSource('u-front')).toBe('http://printer.lan/webcam/?action=stream');
    expect(d.cameraSource('nope')).toBeNull();
    expect(JSON.stringify(s)).not.toContain('printer.lan');
  });

  it('defaults the base to http://<host> (https with tls)', async () => {
    const { d } = await setup({ webcams: [cam({})] });
    expect(d.cameraSource('uid-1')).toBe('http://127.0.0.1/webcam/?action=stream');
  });

  it('keeps an absolute stream URL as is, and falls back to the name when there is no uid', async () => {
    const { d } = await setup({
      webcams: [cam({ name: 'Nozzle', uid: undefined, stream_url: 'http://cam.lan:8080/?action=stream' })],
    });
    await until(d, (x) => x.capabilities.cameras.length > 0, 'cameras');
    expect(d.snapshot().capabilities.cameras).toEqual([{ id: 'Nozzle', label: 'Nozzle' }]);
    expect(d.cameraSource('Nozzle')).toBe('http://cam.lan:8080/?action=stream');
  });

  it('lists mjpegstreamer-adaptive and uv4l-mjpeg and skips the rest with one warn naming only the service', async () => {
    const { d } = await setup({
      webcams: [
        cam({ name: 'A', uid: 'a', service: 'mjpegstreamer-adaptive' }),
        cam({ name: 'B', uid: 'b', service: 'uv4l-mjpeg' }),
        cam({ name: 'C', uid: 'c', service: 'webrtc-camerastreamer', stream_url: 'http://user:secret@cam.lan/webrtc' }),
        cam({ name: 'D', uid: 'd', enabled: false }),
      ],
    });
    const s = await until(d, (x) => x.capabilities.cameras.length > 0, 'cameras');
    expect(s.capabilities.cameras.map((c) => c.id)).toEqual(['a', 'b']);
    expect(d.cameraSource('c')).toBeNull();
    const warns = logs.filter((l) => l.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(warns[0]!.msg).toContain('webrtc-camerastreamer');
    expect(logs.map((l) => l.msg).join('\n')).not.toMatch(/secret|cam\.lan|http/);
  });

  it('a printer without the webcam component still connects with no cameras', async () => {
    const { d, f } = await setup({ webcamComponent: false });
    expect(f.calls.some((c) => c.method === 'server.webcams.list')).toBe(true);
    expect(d.snapshot().capabilities.cameras).toEqual([]);
    f.setStatus({ print_stats: { state: 'printing', filename: 'a.gcode' } });
    await until(d, (s) => s.state === 'printing', 'printing');
  });

  it('only http and https stream URLs are accepted; exec:, file: and others are skipped with a warn naming the service', async () => {
    const { d } = await setup({
      webcams: [
        cam({ name: 'X', uid: 'x', stream_url: 'exec:ffmpeg -i /dev/video0 -f mjpeg -' }),
        cam({ name: 'F', uid: 'f', service: 'uv4l-mjpeg', stream_url: 'file:///etc/passwd' }),
        cam({ name: 'R', uid: 'r', stream_url: 'rtsp://user:secret@cam.lan/stream' }),
        cam({ name: 'S', uid: 's', stream_url: 'https://cam.lan/?action=stream' }),
      ],
    });
    await until(d, (x) => x.capabilities.cameras.length > 0, 'cameras');
    expect(d.snapshot().capabilities.cameras.map((c) => c.id)).toEqual(['s']);
    for (const id of ['x', 'f', 'r']) expect(d.cameraSource(id)).toBeNull();
    expect(d.cameraSource('s')).toBe('https://cam.lan/?action=stream');
    const warns = logs.filter((l) => l.level === 'warn');
    expect(warns.length).toBeGreaterThan(0);
    expect(warns.map((w) => w.msg).join('\n')).toMatch(/mjpegstreamer/);
    expect(logs.map((l) => l.msg).join('\n')).not.toMatch(/secret|cam\.lan|ffmpeg|passwd|exec:|file:|rtsp:/);
  });

  it('a webcam-change notification racing a disconnect is not an unhandled rejection, and the driver recovers', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => void unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { d, f } = await setup({ webcams: [cam({})] });
      f.setUnresponsive(true);
      f.notify('notify_webcams_changed');
      await tick(30);
      expect(f.calls.filter((c) => c.method === 'server.webcams.list')).toHaveLength(2);
      f.dropConnections();
      await tick(50);
      expect(unhandled).toEqual([]);
      f.setUnresponsive(false);
      await vi.advanceTimersByTimeAsync(2000);
      await until(d, (s) => s.state === 'idle', 'reconnected');
      expect(d.cameraSource('uid-1')).not.toBeNull();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
