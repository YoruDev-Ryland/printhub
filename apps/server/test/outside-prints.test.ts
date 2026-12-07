import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { AUTH_ERROR_CODE, type JobProgress, type PlannedFilament, type PrinterSnapshot, type PrinterState } from '@printhub/shared';
import { offlineSnapshot } from '@printhub/drivers';
import { EventBus, type BusEvent } from '../src/bus/event-bus.js';
import { openDb, type Db } from '../src/db/client.js';
import { jobs, printers, users } from '../src/db/schema.js';
import { setCostSettings, setPrinterPrices } from '../src/costs/prices.js';
import { createJob, setJobStatus, toJobView, type JobRow } from '../src/jobs/registry.js';
import { JobTracker } from '../src/jobs/tracker.js';

const MIN = 60_000;
const PLAN: PlannedFilament[] = [
  { material: 'PLA', colorHex: '#ffffff', grams: 60, pricePerKg: 20 },
  { material: 'PETG', colorHex: '#000000', grams: 40, pricePerKg: 30 },
];

const progress = (pct: number, over: Partial<JobProgress> = {}): JobProgress => ({
  fileName: 'outside.gcode',
  progressPct: pct,
  layer: null,
  totalLayers: null,
  zMm: null,
  elapsedS: null,
  remainingS: null,
  filamentUsedG: null,
  ...over,
});

describe('job tracker: progress, settling and outside prints', () => {
  let db: Db;
  let bus: EventBus;
  let pid: string;
  let uid: string;
  let now: number;
  let trackers: JobTracker[];
  let events: Extract<BusEvent, { type: 'job' }>[];

  beforeEach(() => {
    vi.useFakeTimers();
    db = openDb(':memory:');
    bus = new EventBus();
    uid = randomUUID();
    pid = randomUUID();
    db.insert(users).values({ id: uid, username: 'u', passwordHash: 'x', createdAt: 0 }).run();
    db.insert(printers).values({ id: pid, name: 'P', driver: 'sim', createdAt: 0 }).run();
    setCostSettings(db, { currency: 'EUR' });
    now = 1_000_000;
    events = [];
    bus.subscribe((e) => {
      if (e.type === 'job') events.push(e);
    });
    trackers = [];
  });
  afterEach(() => {
    for (const t of trackers) t.stop();
    vi.useRealTimers();
  });

  const tracker = (): JobTracker => {
    const t = new JobTracker(db, bus, () => now);
    t.start();
    trackers.push(t);
    return t;
  };
  const snap = (state: PrinterState, over: Partial<PrinterSnapshot> = {}): void =>
    bus.publish({ type: 'snapshot', snapshot: { ...offlineSnapshot(pid), state, ...over } });
  const row = (id: string): JobRow => db.select().from(jobs).where(eq(jobs.id, id)).get()!;
  const all = (): JobRow[] => db.select().from(jobs).all();
  const printhubJob = (status: JobRow['status'], plan: PlannedFilament[] | null = PLAN): JobRow =>
    createJob(db, { printerId: pid, fileId: null, fileName: 'cube.gcode', plate: 1, userId: uid, status, thumbnail: null, filamentJson: plan });

  describe('timelapses', () => {
    const camera = { capabilities: { ...offlineSnapshot(pid).capabilities, cameras: [{ id: 'main', label: 'Camera' }] } };

    it('an outside print follows the printer setting', () => {
      tracker();
      db.update(printers).set({ timelapse: true }).where(eq(printers.id, pid)).run();
      snap('printing', { ...camera, job: progress(5) });
      expect(all()[0]).toMatchObject({ source: 'outside', timelapse: true, timelapseStatus: 'capturing' });
    });

    it('is not recorded with the setting off or without a camera', () => {
      tracker();
      snap('printing', { ...camera, job: progress(5) });
      expect(all()[0]).toMatchObject({ timelapse: false, timelapseStatus: null });
      setJobStatus(db, all()[0]!.id, 'finished', { endedAt: now });
      db.update(printers).set({ timelapse: true }).where(eq(printers.id, pid)).run();
      snap('printing', { job: progress(5) });
      expect(all().find((j) => j.status === 'printing')).toMatchObject({ timelapse: false, timelapseStatus: null });
    });
  });

  describe('progress', () => {
    it('writes progress only when the whole percent changes', () => {
      tracker();
      const a = printhubJob('printing');
      snap('printing', { job: progress(10.2) });
      expect(row(a.id).progressPct).toBe(10.2);
      snap('printing', { job: progress(10.7) });
      expect(row(a.id).progressPct).toBe(10.7);
      snap('printing', { job: progress(11.0) });
      expect(row(a.id).progressPct).toBe(10.7);
    });

    it('records progress while paused, and progress writes publish no job event', () => {
      tracker();
      const a = printhubJob('paused');
      snap('paused', { job: progress(33) });
      expect(row(a.id).progressPct).toBe(33);
      expect(events).toEqual([]);
    });
  });

  describe('settling', () => {
    it('a finished Printhub job gets the planned grams, their cost and the currency', () => {
      tracker();
      const a = printhubJob('printing');
      snap('printing', { job: progress(99) });
      now += 1;
      snap('finished');
      expect(row(a.id)).toMatchObject({ status: 'finished', usedG: 100, cost: 2.4, costPartial: false, currency: 'EUR', endedAt: now });
      expect(events.at(-1)!.job).toMatchObject({ status: 'finished', usedG: 100, cost: 2.4, currency: 'EUR' });
    });

    it("a finished job uses the largest filament weight the printer reported", () => {
      tracker();
      const a = printhubJob('printing');
      snap('printing', { job: progress(50, { filamentUsedG: 30 }) });
      snap('printing', { job: progress(90, { filamentUsedG: 50 }) });
      snap('printing', { job: progress(95, { filamentUsedG: 0 }) });
      snap('finished');
      expect(row(a.id)).toMatchObject({ status: 'finished', usedG: 50, cost: 1.2, currency: 'EUR' });
    });

    it('the reported weight is not kept across a restart: the plan decides', () => {
      tracker();
      const a = printhubJob('printing');
      snap('printing', { job: progress(50, { filamentUsedG: 30 }) });
      trackers[0]!.stop();
      tracker();
      snap('finished');
      expect(row(a.id)).toMatchObject({ status: 'finished', usedG: 100, cost: 2.4 });
    });

    it('settles with the progress of the snapshot that ends the job', () => {
      tracker();
      const a = printhubJob('printing');
      snap('printing', { job: progress(44.2) });
      snap('error', { job: progress(45), error: { code: 'X', message: 'Nozzle clog', action: null } });
      expect(row(a.id)).toMatchObject({ status: 'failed', progressPct: 45, usedG: 45, cost: 1.08 });
    });

    it('an ending snapshot reporting less progress settles with the progress already reached', () => {
      tracker();
      const a = printhubJob('printing');
      snap('printing', { job: progress(40) });
      snap('error', { job: progress(0), error: { code: 'X', message: 'Nozzle clog', action: null } });
      expect(row(a.id)).toMatchObject({ status: 'failed', progressPct: 40, usedG: 40, cost: 0.96 });
    });

    it('keeps a filament weight reported only by the snapshot that ends the job', () => {
      tracker();
      const a = printhubJob('printing');
      snap('printing', { job: progress(90) });
      snap('finished', { job: progress(100, { filamentUsedG: 77 }) });
      expect(row(a.id)).toMatchObject({ status: 'finished', usedG: 77 });
    });

    it('the job event of a print that begins carries its progress', () => {
      tracker();
      const a = printhubJob('starting');
      snap('printing', { job: progress(2) });
      expect(events.map((e) => [e.job.id, e.job.status, e.job.progressPct])).toEqual([[a.id, 'printing', 2]]);
    });

    it('failed at 40 % is pro-rated', () => {
      tracker();
      const a = printhubJob('printing');
      snap('printing', { job: progress(40) });
      snap('error', { error: { code: 'X', message: 'Nozzle clog', action: null } });
      expect(row(a.id)).toMatchObject({ status: 'failed', error: 'Nozzle clog', usedG: 40, cost: 0.96, currency: 'EUR' });
    });

    it('cancelled at 25 % is pro-rated', () => {
      tracker();
      const a = printhubJob('printing');
      db.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, a.id)).run();
      snap('printing', { job: progress(25) });
      snap('idle');
      expect(row(a.id)).toMatchObject({ status: 'cancelled', usedG: 25, cost: 0.6, currency: 'EUR' });
    });

    it('a start timeout settles with nothing used', () => {
      tracker();
      const a = printhubJob('sending');
      bus.publish({ type: 'job', printerId: pid, job: toJobView(db, setJobStatus(db, a.id, 'starting')) });
      now += 6 * MIN;
      vi.advanceTimersByTime(15_000);
      expect(row(a.id)).toMatchObject({ status: 'start_failed', usedG: 0, cost: 0, currency: 'EUR' });
    });

    it('a send lost to a restart settles with nothing used', () => {
      const a = printhubJob('sending');
      tracker();
      expect(row(a.id)).toMatchObject({ status: 'start_failed', usedG: 0, currency: 'EUR' });
    });

    it('the printer erroring before the print begins settles the start failure', () => {
      tracker();
      const a = printhubJob('starting');
      snap('error', { error: { code: 'X', message: 'Build plate not detected', action: null } });
      expect(row(a.id)).toMatchObject({ status: 'start_failed', usedG: 0, currency: 'EUR' });
    });

    it('changing prices or the currency afterwards leaves an ended job alone', () => {
      tracker();
      const a = printhubJob('printing');
      snap('finished');
      const before = row(a.id);
      setCostSettings(db, { currency: 'GBP', prices: { PLA: 99, PETG: 99 } });
      setPrinterPrices(db, pid, { PLA: 5 });
      expect(row(a.id)).toEqual(before);
      expect(before).toMatchObject({ cost: 2.4, currency: 'EUR' });
    });
  });

  describe('outside prints', () => {
    it('idle into printing with a job creates one outside job and publishes it', () => {
      tracker();
      snap('idle');
      now += 10;
      snap('printing', { job: progress(3) });
      snap('printing', { job: progress(4) });
      const rows = all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        source: 'outside',
        status: 'printing',
        fileName: 'outside.gcode',
        userId: null,
        fileId: null,
        plate: 1,
        thumbnail: null,
        filamentJson: null,
        startedAt: now,
        createdAt: now,
        progressPct: 4,
      });
      expect(events.map((e) => [e.job.id, e.job.status, e.job.source, e.job.progressPct])).toEqual([[rows[0]!.id, 'printing', 'outside', 3]]);
    });

    it('a paused printer with a job creates a paused outside job', () => {
      tracker();
      snap('paused', { job: progress(50) });
      expect(all()).toEqual([expect.objectContaining({ source: 'outside', status: 'paused' })]);
    });

    it('an outside print that finishes ends finished, settled from the printer report', () => {
      tracker();
      snap('printing', { job: progress(80, { filamentUsedG: 12.34 }) });
      snap('finished', { job: progress(100) });
      expect(all()).toEqual([
        expect.objectContaining({ status: 'finished', usedG: 12.3, cost: null, costPartial: false, currency: 'EUR' }),
      ]);
    });

    it('an outside print that goes idle ends cancelled, even without a cancel request', () => {
      tracker();
      snap('printing', { job: progress(10) });
      snap('idle');
      expect(all()).toEqual([expect.objectContaining({ status: 'cancelled', usedG: null, cost: null, currency: 'EUR' })]);
      expect(events.map((e) => e.job.status)).toEqual(['printing', 'cancelled']);
    });

    it('an outside print that errors ends failed with the message', () => {
      tracker();
      snap('printing', { job: progress(10) });
      snap('error', { error: { code: 'X', message: 'Thermal runaway', action: null } });
      expect(all()).toEqual([expect.objectContaining({ status: 'failed', error: 'Thermal runaway', currency: 'EUR' })]);
    });

    it('no outside job while a start is in flight', async () => {
      tracker();
      const a = printhubJob('sending');
      snap('printing', { job: progress(1) });
      expect(all()).toHaveLength(1);
      bus.publish({ type: 'job', printerId: pid, job: toJobView(db, setJobStatus(db, a.id, 'starting')) });
      await Promise.resolve();
      expect(row(a.id).status).toBe('printing');
      snap('printing', { job: progress(2) });
      expect(all()).toEqual([expect.objectContaining({ id: a.id, source: 'printhub', status: 'printing' })]);
    });

    it('no outside job when the printer reports printing while the job is starting', () => {
      tracker();
      const a = printhubJob('starting');
      snap('printing', { job: progress(1) });
      expect(all()).toEqual([expect.objectContaining({ id: a.id, source: 'printhub', status: 'printing' })]);
    });

    it('outside print survives a restart', () => {
      tracker();
      snap('printing', { job: progress(10) });
      const [outside] = all();
      trackers[0]!.stop();
      tracker();
      snap('printing', { job: progress(20) });
      expect(all()).toEqual([expect.objectContaining({ id: outside!.id, status: 'printing', progressPct: 20 })]);
      snap('error', { error: { code: 'X', message: 'Thermal runaway', action: null } });
      expect(all()).toEqual([expect.objectContaining({ id: outside!.id, status: 'failed', error: 'Thermal runaway' })]);
    });

    it('restart during a Printhub print creates no outside job', () => {
      const a = printhubJob('printing');
      tracker();
      snap('printing', { job: progress(60) });
      expect(all()).toEqual([expect.objectContaining({ id: a.id, source: 'printhub' })]);
      snap('finished');
      expect(all()).toEqual([expect.objectContaining({ id: a.id, status: 'finished', usedG: 100 })]);
    });

    it('a printing snapshot without a job creates no outside job', () => {
      tracker();
      snap('printing', { job: null });
      snap('paused', { job: null });
      expect(all()).toEqual([]);
    });

    it('offline changes nothing', () => {
      tracker();
      snap('offline', { job: progress(10) });
      expect(all()).toEqual([]);
      const a = printhubJob('printing');
      snap('printing', { job: progress(10) });
      snap('offline', { job: progress(90, { filamentUsedG: 40 }) });
      expect(row(a.id)).toMatchObject({ status: 'printing', progressPct: 10 });
      snap('finished');
      expect(row(a.id)).toMatchObject({ status: 'finished', usedG: 100 });
    });

    it('a rejected printer login says nothing about the print', () => {
      tracker();
      const a = printhubJob('printing');
      snap('printing', { job: progress(30) });
      snap('error', { job: null, error: { code: AUTH_ERROR_CODE, message: 'Moonraker rejected the API key', action: null } });
      snap('printing', { job: progress(31) });
      expect(all()).toEqual([expect.objectContaining({ id: a.id, status: 'printing', endedAt: null, usedG: null, cost: null })]);
    });
  });
});
