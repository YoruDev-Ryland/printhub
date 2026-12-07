import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { JobProgress, PrinterSnapshot, PrinterState } from '@printhub/shared';
import { offlineSnapshot } from '@printhub/drivers';
import { EventBus, type BusEvent } from '../src/bus/event-bus.js';
import { openDb, type Db } from '../src/db/client.js';
import { jobs, printers, users } from '../src/db/schema.js';
import { createJob, toJobView, type JobRow } from '../src/jobs/registry.js';
import { JobTracker } from '../src/jobs/tracker.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

const progress = (pct: number, over: Partial<JobProgress> = {}): JobProgress => ({
  fileName: 'a.gcode',
  progressPct: pct,
  layer: null,
  totalLayers: null,
  zMm: null,
  elapsedS: null,
  remainingS: null,
  filamentUsedG: null,
  ...over,
});

describe('job tracker: printer changes seen while the agent was away', () => {
  let db: Db;
  let bus: EventBus;
  let pid: string;
  let uid: string;
  let now: number;
  let tracker: JobTracker;
  let events: Extract<BusEvent, { type: 'job' }>[];

  beforeEach(() => {
    vi.useFakeTimers();
    db = openDb(':memory:');
    bus = new EventBus();
    uid = randomUUID();
    pid = randomUUID();
    db.insert(users).values({ id: uid, username: 'u', passwordHash: 'x', createdAt: 0 }).run();
    db.insert(printers).values({ id: pid, name: 'P', driver: 'sim', createdAt: 0 }).run();
    now = 10 * HOUR;
    events = [];
    bus.subscribe((e) => {
      if (e.type === 'job') events.push(e);
    });
    tracker = new JobTracker(db, bus, () => now);
    tracker.start();
  });
  afterEach(() => {
    tracker.stop();
    vi.useRealTimers();
  });

  const snapshot = (state: PrinterState, at: number, over: Partial<PrinterSnapshot> = {}): PrinterSnapshot => ({
    ...offlineSnapshot(pid),
    state,
    updatedAt: new Date(at).toISOString(),
    ...over,
  });
  const live = (state: PrinterState, over: Partial<PrinterSnapshot> = {}): void =>
    bus.publish({ type: 'snapshot', snapshot: snapshot(state, now, over) });
  const replay = (snapshots: PrinterSnapshot[], offsetMs = 0): void =>
    bus.publish({ type: 'snapshotsMissed', printerId: pid, snapshots, offsetMs });
  const all = (): JobRow[] => db.select().from(jobs).all();
  const row = (id: string): JobRow => db.select().from(jobs).where(eq(jobs.id, id)).get()!;

  it('a print the hub never saw is recorded with its own times', () => {
    const t1 = now - 3 * HOUR;
    const t2 = now - 1 * HOUR;
    const offset = 5_000;
    replay([snapshot('printing', t1, { job: progress(1) }), snapshot('finished', t2, { job: progress(100) })], offset);
    const rows = all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'outside', fileName: 'a.gcode', status: 'finished', startedAt: t1 + offset, endedAt: t2 + offset });
    expect(events.filter((e) => e.job.status === 'finished')).toHaveLength(1);
  });

  it('a print that ended while the agent was away ends when it ended', () => {
    const job = createJob(db, { printerId: pid, fileId: null, fileName: 'cube.gcode', plate: 1, userId: uid, status: 'printing', thumbnail: null, filamentJson: null, createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR });
    const t2 = now - 30 * MIN;
    replay([snapshot('finished', t2, { job: progress(100, { fileName: 'cube.gcode' }) })], 2_000);
    expect(row(job.id)).toMatchObject({ status: 'finished', endedAt: t2 + 2_000 });
  });

  it('the live snapshot after a replay changes nothing', () => {
    replay([snapshot('printing', now - 2 * HOUR, { job: progress(1) }), snapshot('finished', now - HOUR, { job: progress(100) })]);
    const before = all();
    const count = events.length;
    live('finished', { job: progress(100) });
    expect(all()).toEqual(before);
    expect(events).toHaveLength(count);
  });

  it("times are corrected for the agent's clock and never in the future", () => {
    // The agent's clock runs 1 h ahead: its times are shifted back by 1 h.
    const ahead = HOUR;
    replay(
      [snapshot('printing', now - 2 * HOUR + ahead, { job: progress(1) }), snapshot('finished', now - HOUR + ahead, { job: progress(100) })],
      -ahead,
    );
    expect(all()[0]).toMatchObject({ startedAt: now - 2 * HOUR, endedAt: now - HOUR });

    // A time that lands after the hub's now is clamped to now.
    replay([snapshot('printing', now - MIN, { job: progress(1, { fileName: 'b.gcode' }) }), snapshot('finished', now + MIN, { job: progress(100, { fileName: 'b.gcode' }) })]);
    expect(all().find((j) => j.fileName === 'b.gcode')).toMatchObject({ startedAt: now - MIN, endedAt: now });

    // Out-of-order times never go backwards.
    replay([snapshot('printing', now - 10 * MIN, { job: progress(1, { fileName: 'c.gcode' }) }), snapshot('finished', now - 20 * MIN, { job: progress(100, { fileName: 'c.gcode' }) })]);
    expect(all().find((j) => j.fileName === 'c.gcode')).toMatchObject({ startedAt: now - 10 * MIN, endedAt: now - 10 * MIN });
  });

  it('a pause during the gap is recorded', () => {
    replay([
      snapshot('printing', now - 4 * HOUR, { job: progress(1) }),
      snapshot('paused', now - 3 * HOUR, { job: progress(40) }),
      snapshot('printing', now - 2 * HOUR, { job: progress(41) }),
      snapshot('finished', now - HOUR, { job: progress(100) }),
    ]);
    expect(events.map((e) => e.job.status)).toEqual(['printing', 'paused', 'printing', 'finished']);
    expect(all()).toHaveLength(1);
    expect(all()[0]).toMatchObject({ startedAt: now - 4 * HOUR, endedAt: now - HOUR });
  });

  it('a replayed snapshot is not the one a job becoming starting is checked against', async () => {
    replay([snapshot('printing', now - HOUR, { job: progress(1) }), snapshot('error', now - 30 * MIN, { job: progress(50) })]);
    // Only live snapshots count for that check, and none arrived: an old error must not fail the new start.
    const job = createJob(db, { printerId: pid, fileId: null, fileName: 'cube.gcode', plate: 1, userId: uid, status: 'starting', thumbnail: null, filamentJson: null });
    bus.publish({ type: 'job', printerId: pid, job: toJobView(db, job) });
    await Promise.resolve();
    expect(row(job.id).status).toBe('starting');
  });

  it('an outside print and its finished state, each stamped when the change began, give the right start and end', () => {
    // The agent keeps one entry per change, stamped with when that change began, however long it lasted.
    const start = now - 90 * MIN;
    const end = now - 30 * MIN;
    replay([
      snapshot('printing', start, { job: progress(99, { filamentUsedG: 12 }) }),
      snapshot('finished', end, { job: progress(100, { filamentUsedG: 12.5 }) }),
    ]);
    expect(all()).toHaveLength(1);
    expect(all()[0]).toMatchObject({ source: 'outside', status: 'finished', startedAt: start, endedAt: end });
  });

  it('a replayed end is never before the start of the job it ends', () => {
    const startedAt = now - 10 * MIN;
    const job = createJob(db, { printerId: pid, fileId: null, fileName: 'cube.gcode', plate: 1, userId: uid, status: 'printing', thumbnail: null, filamentJson: null, createdAt: now - 20 * MIN, startedAt });
    replay([snapshot('finished', now - HOUR, { job: progress(100, { fileName: 'cube.gcode' }) })]);
    expect(row(job.id)).toMatchObject({ status: 'finished', endedAt: startedAt });
  });

  describe('a cancel requested before the print began', () => {
    let cancel: ReturnType<typeof vi.fn<(printerId: string, job: JobRow) => Promise<void>>>;
    let job: JobRow;
    beforeEach(() => {
      tracker.stop();
      cancel = vi.fn<(printerId: string, job: JobRow) => Promise<void>>(async () => {});
      tracker = new JobTracker(db, bus, () => now, { cancel });
      tracker.start();
      job = createJob(db, { printerId: pid, fileId: null, fileName: 'cube.gcode', plate: 1, userId: uid, status: 'starting', thumbnail: null, filamentJson: null, createdAt: now - 3 * HOUR });
      db.update(jobs).set({ cancelRequested: true }).where(eq(jobs.id, job.id)).run();
    });

    it('is not sent for a print that ended during the gap, even when another one runs now', () => {
      replay([
        snapshot('printing', now - 2 * HOUR, { job: progress(1, { fileName: 'cube.gcode' }) }),
        snapshot('finished', now - HOUR, { job: progress(100, { fileName: 'cube.gcode' }) }),
        snapshot('idle', now - 50 * MIN),
        snapshot('printing', now - 40 * MIN, { job: progress(5, { fileName: 'other.gcode' }) }),
      ]);
      expect(cancel).not.toHaveBeenCalled();
      expect(row(job.id).status).toBe('finished');
      expect(all().find((j) => j.fileName === 'other.gcode')).toMatchObject({ source: 'outside', status: 'printing' });
    });

    it('is sent once the replay is done when that print still runs', () => {
      replay([
        snapshot('printing', now - 2 * HOUR, { job: progress(1, { fileName: 'cube.gcode' }) }),
        snapshot('paused', now - HOUR, { job: progress(30, { fileName: 'cube.gcode' }) }),
      ]);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancel.mock.calls[0]![1].id).toBe(job.id);
    });
  });

  it('a replay is not published as live snapshots', () => {
    const live: PrinterSnapshot[] = [];
    bus.subscribe((e) => {
      if (e.type === 'snapshot') live.push(e.snapshot);
    });
    replay([snapshot('printing', now - HOUR, { job: progress(1) })]);
    expect(live).toEqual([]);
  });
});
