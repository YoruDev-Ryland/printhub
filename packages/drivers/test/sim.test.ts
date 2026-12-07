import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrinterSnapshotSchema, type PrinterSnapshot } from '@printhub/shared';
import { CommandStateError, PrintStartError, UnsupportedCommandError, offlineSnapshot } from '../src/driver.js';
import { SIM_PROFILES } from '../src/sim/profiles.js';
import { SimDriver, simConfigSchema, type SimConfig } from '../src/sim/sim-driver.js';

let drivers: SimDriver[] = [];

function make(config: SimConfig): { d: SimDriver; snaps: PrinterSnapshot[] } {
  const d = new SimDriver('p1', simConfigSchema.parse(config));
  drivers.push(d);
  const snaps: PrinterSnapshot[] = [];
  d.onSnapshot((s) => snaps.push(s));
  return { d, snaps };
}
const secs = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
/** Fast-forward until the predicate holds (snapshot-based), in 1 s steps. */
async function until(d: SimDriver, pred: (s: PrinterSnapshot) => boolean, maxS = 2000) {
  for (let i = 0; i < maxS && !pred(d.snapshot()); i++) await secs(1);
  expect(pred(d.snapshot())).toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  await Promise.all(drivers.map((d) => d.stop()));
  drivers = [];
  vi.useRealTimers();
});

describe('sim profiles', () => {
  it.each(['creator5pro', 'h2c', 'p2s'] as const)('%s first snapshot is valid and idle', (profile) => {
    const { d } = make({ profile });
    const s = PrinterSnapshotSchema.parse(d.snapshot());
    expect(s.state).toBe('idle');
    expect(s.bedClear).toBe(true);
  });

  it('creator5pro: 4 toolhead slots, chamber, 2 cameras', () => {
    const s = make({ profile: 'creator5pro' }).d.snapshot();
    expect(s.tools).toHaveLength(4);
    expect(s.slots.filter((x) => x.source.kind === 'toolhead')).toHaveLength(4);
    expect(s.chamber).not.toBeNull();
    expect(s.capabilities.cameras).toHaveLength(2);
  });

  it('h2c: 2 nozzles, 8 slots over AMS units 0 and 1, chamber', () => {
    const s = make({ profile: 'h2c' }).d.snapshot();
    expect(s.tools).toHaveLength(2);
    expect(s.slots).toHaveLength(8);
    expect(new Set(s.slots.map((x) => x.source.unit))).toEqual(new Set([0, 1]));
    expect(s.chamber).not.toBeNull();
  });

  it('h2c labels its tools like the Bambu driver: tool 0 Right, tool 1 Left, fed by the matching AMS unit', () => {
    const s = make({ profile: 'h2c' }).d.snapshot();
    expect(s.tools.map((t) => t.label)).toEqual(['Right', 'Left']);
    expect(s.slots.filter((x) => x.source.unit === 0).every((x) => x.feedsTool === 0)).toBe(true);
    expect(s.slots.filter((x) => x.source.unit === 1).every((x) => x.feedsTool === 1)).toBe(true);
  });

  it('p2s: 1 nozzle, 4 slots, no chamber', () => {
    const s = make({ profile: 'p2s' }).d.snapshot();
    expect(s.tools).toHaveLength(1);
    expect(s.slots).toHaveLength(4);
    expect(s.chamber).toBeNull();
    expect(s.capabilities.chamberTemp).toBe(false);
  });
});

describe('sim lifecycle', () => {
  it('progress rises monotonically; every emitted snapshot is valid; finished waits for confirmBedClear', async () => {
    const { d, snaps } = make({ profile: 'p2s', speed: 20 });
    await d.start();
    await until(d, (s) => s.state === 'printing');
    expect(d.snapshot().bedClear).toBe(false);
    expect(d.snapshot().tools[0]!.temp.target).toBe(250); // PETG
    await until(d, (s) => s.state === 'finished');
    const progress = snaps.filter((s) => s.job).map((s) => s.job!.progressPct);
    expect(progress.length).toBeGreaterThan(2);
    expect([...progress].sort((a, b) => a - b)).toEqual(progress);
    snaps.forEach((s) => PrinterSnapshotSchema.parse(s));
    expect(d.snapshot().bedClear).toBe(false);
    await secs(60);
    expect(d.snapshot().state).toBe('finished');
    await d.command({ kind: 'confirmBedClear' });
    expect(d.snapshot()).toMatchObject({ state: 'idle', bedClear: true });
    await until(d, (s) => s.state === 'printing');
  });

  it('emits at least every 2 s while printing, at speed 1', async () => {
    const { d, snaps } = make({ profile: 'h2c' });
    await d.start();
    await until(d, (s) => s.state === 'printing');
    const n = snaps.length;
    await secs(10);
    expect(snaps.length - n).toBeGreaterThanOrEqual(5);
  });

  it('failAt pauses with an AMS runout error; resume clears it and continues', async () => {
    const { d } = make({ profile: 'p2s', speed: 5, failAt: 41 });
    await d.start();
    await until(d, (s) => s.state === 'paused');
    const paused = d.snapshot();
    expect(paused.job!.progressPct).toBeCloseTo(41, 0);
    expect(paused.error).toEqual({
      code: 'AMS_RUNOUT',
      message: 'Filament ran out in AMS slot 3',
      action: 'Load filament or switch slots, then resume',
    });
    await secs(30);
    expect(d.snapshot().job!.progressPct).toBe(paused.job!.progressPct);
    await d.command({ kind: 'resume' });
    expect(d.snapshot().error).toBeNull();
    await until(d, (s) => s.state === 'finished');
  });

  it('toolhead profiles use toolhead wording on failure', async () => {
    const { d } = make({ profile: 'creator5pro', speed: 20, failAt: 50 });
    await d.start();
    await until(d, (s) => s.state === 'paused');
    expect(d.snapshot().error!.message).toBe('Filament ran out on toolhead 1');
  });

  it('estop errors and clears the job; confirmBedClear returns to idle', async () => {
    const { d } = make({ profile: 'creator5pro', speed: 20 });
    await d.start();
    await until(d, (s) => s.state === 'printing');
    await d.command({ kind: 'estop' });
    const s = d.snapshot();
    expect(s).toMatchObject({
      state: 'error',
      job: null,
      error: { code: 'ESTOP', message: 'Emergency stop', action: 'Re-home and restart the printer' },
    });
    await d.command({ kind: 'confirmBedClear' });
    expect(d.snapshot()).toMatchObject({ state: 'idle', bedClear: true, error: null });
  });

  it('pause/resume/cancel and setTemp work; invalid state or target is rejected', async () => {
    const { d } = make({ profile: 'h2c', speed: 20 });
    await d.start();
    await expect(d.command({ kind: 'pause' })).rejects.toThrow(/while idle/);
    await d.command({ kind: 'setTemp', target: 'bed', celsius: 70 });
    expect(d.snapshot().bed!.target).toBe(70);
    await until(d, (s) => s.state === 'printing');
    await d.command({ kind: 'pause' });
    expect(d.snapshot().state).toBe('paused');
    await d.command({ kind: 'resume' });
    await d.command({ kind: 'cancel' });
    expect(d.snapshot()).toMatchObject({ state: 'idle', bedClear: false, job: null });
    await expect(d.command({ kind: 'setTemp', target: { tool: 5 }, celsius: 200 })).rejects.toThrow();
    await d.command({ kind: 'confirmBedClear' });
    expect(d.snapshot().bedClear).toBe(true);
  });

  it('p2s has no chamber to heat', async () => {
    const { d } = make({ profile: 'p2s' });
    await expect(d.command({ kind: 'setTemp', target: 'chamber', celsius: 40 })).rejects.toBeInstanceOf(
      UnsupportedCommandError,
    );
  });

  it('readOnly rejects commands with UnsupportedCommandError and advertises why', async () => {
    const { d } = make({ profile: 'h2c', readOnly: true });
    const s = PrinterSnapshotSchema.parse(d.snapshot());
    expect(s.capabilities.readOnlyReason).toBe('Needs Bambu Developer Mode');
    expect(Object.values(s.capabilities.commands).every((v) => v === false)).toBe(true);
    await expect(d.command({ kind: 'pause' })).rejects.toBeInstanceOf(UnsupportedCommandError);
  });

  it('setSpeed, setFan and setLight change the snapshot', async () => {
    const { d } = make({ profile: 'h2c' });
    await d.command({ kind: 'setSpeed', pct: 150 });
    await d.command({ kind: 'setFan', fan: 'part', pct: 40 });
    await d.command({ kind: 'setLight', on: false });
    const s = PrinterSnapshotSchema.parse(d.snapshot());
    expect(s.speedFactorPct).toBe(150);
    expect(s.fans.find((f) => f.id === 'part')!.pct).toBe(40);
    expect(s.light).toBe(false);
    expect(s.info).toEqual({ firmware: 'Sim Bambu', latencyMs: 0, model: 'Bambu Lab H2C' });
    expect(s.capabilities.commands).toMatchObject({ setFan: true, setSpeed: true, setLight: true });
    await expect(d.command({ kind: 'setFan', fan: 'nope', pct: 1 })).rejects.toBeInstanceOf(CommandStateError);
  });

  it('every profile has a chamber camera with a source; unknown cameras have none', () => {
    for (const id of ['creator5pro', 'h2c', 'p2s'] as const) {
      const { d } = make({ profile: id });
      expect(d.snapshot().capabilities.cameras).toContainEqual({ id: 'chamber', label: 'Chamber' });
      expect(d.cameraSource('chamber')).toBeTruthy();
      expect(d.cameraSource('nope')).toBeNull();
      expect(JSON.stringify(d.snapshot())).not.toContain('ffmpeg');
    }
    expect(SIM_PROFILES.creator5pro.fans.map((f) => f.id)).toEqual(['part', 'aux']);
    expect(SIM_PROFILES.h2c.fans.map((f) => f.id)).toEqual(['part', 'aux', 'chamber']);
  });

  it('readOnly rejects the new commands', async () => {
    const { d } = make({ profile: 'h2c', readOnly: true });
    await expect(d.command({ kind: 'setFan', fan: 'part', pct: 10 })).rejects.toBeInstanceOf(UnsupportedCommandError);
  });

  it('offlineSnapshot carries empty telemetry', () => {
    const s = PrinterSnapshotSchema.parse(offlineSnapshot('p'));
    expect(s).toMatchObject({ fans: [], speedFactorPct: null, light: null, info: { firmware: null, latencyMs: null, model: null } });
  });

  it('stop halts emissions', async () => {
    const { d, snaps } = make({ profile: 'p2s', speed: 20 });
    await d.start();
    await until(d, (s) => s.state === 'printing');
    await d.stop();
    const n = snaps.length;
    await secs(30);
    expect(snaps.length).toBe(n);
  });
});

describe('sim startPrint', () => {
  const req = (name: string) => ({
    jobId: 'job-1',
    file: { path: '/nope', name, kind: 'gcode' as const, sizeBytes: 1, sha256: 'a'.repeat(64) },
    plate: 1,
    mapping: [],
    bedLeveling: false,
  });

  it('startPrint on an idle sim starts a job named after the file', async () => {
    const { d } = make({ profile: 'p2s' });
    expect(d.snapshot().capabilities.commands).toMatchObject({ upload: true, start: true });
    const p = d.startPrint(req('Vase.gcode'), new AbortController().signal);
    await secs(1);
    await p;
    const s = d.snapshot();
    expect(s.state).toBe('printing');
    expect(s.job?.fileName).toBe('Vase.gcode');
  });

  it('startPrint while printing rejects with "The printer is busy"', async () => {
    const { d } = make({ profile: 'p2s' });
    const first = d.startPrint(req('a.gcode'), new AbortController().signal);
    await secs(1);
    await first;
    await expect(d.startPrint(req('b.gcode'), new AbortController().signal)).rejects.toThrow('The printer is busy');
  });

  it('a read-only sim advertises no upload or start', () => {
    const { d } = make({ profile: 'p2s', readOnly: true });
    expect(d.snapshot().capabilities.commands).toMatchObject({ upload: false, start: false });
  });

  it('keeps the original display name, not a sanitised one', async () => {
    const { d } = make({ profile: 'p2s' });
    const p = d.startPrint(req('Ünï cødé ../Vase.gcode'), new AbortController().signal);
    await secs(1);
    await p;
    expect(d.snapshot().job?.fileName).toBe('Ünï cødé ../Vase.gcode');
  });

  it('onSent fires once the job is running, before the start settles', async () => {
    const { d } = make({ profile: 'p2s' });
    const sent: string[] = [];
    const p = d.startPrint({ ...req('a.gcode'), onSent: () => sent.push(d.snapshot().state) }, new AbortController().signal);
    expect(sent).toEqual(['printing']);
    await secs(1);
    await p;
    expect(sent).toHaveLength(1);
  });

  it('an abort after onSent rejects "Cancelled" (not a refusal) and leaves the job running for the cancel command', async () => {
    const { d } = make({ profile: 'p2s' });
    const ac = new AbortController();
    let sent = 0;
    const p = d.startPrint({ ...req('a.gcode'), onSent: () => sent++ }, ac.signal).catch((e: unknown) => e);
    ac.abort();
    const err = await p;
    expect(err).toEqual(new PrintStartError('Cancelled'));
    expect((err as PrintStartError).refused).toBe(false);
    expect(sent).toBe(1);
    expect(d.snapshot().state).toBe('printing');
    await d.command({ kind: 'cancel' });
    expect(d.snapshot().state).toBe('idle');
  });

  it('an already-aborted signal starts no job', async () => {
    const { d } = make({ profile: 'p2s' });
    const ac = new AbortController();
    ac.abort();
    await expect(d.startPrint(req('a.gcode'), ac.signal)).rejects.toThrow('Cancelled');
    expect(d.snapshot().state).toBe('idle');
  });
});
