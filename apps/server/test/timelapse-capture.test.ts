import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { JobProgress, JobStatus, JobView, PrinterSnapshot } from '@printhub/shared';
import { EventBus } from '../src/bus/event-bus.js';
import { CameraTimeout, CameraUnavailable, type CameraBackend } from '../src/cameras/backend.js';
import { openDb, type Db } from '../src/db/client.js';
import { jobs, printers } from '../src/db/schema.js';
import { storeIo } from '../src/files/store.js';
import { FRAME_INTERVAL_MS, MAX_FRAMES, TimelapseCapture, intervalAfter } from '../src/timelapse/capture.js';
import type { TimelapseRenderer } from '../src/timelapse/render.js';
import { framesDir, writeFrame } from '../src/timelapse/store.js';

const dirs: string[] = [];
const captures: TimelapseCapture[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const c of captures.splice(0)) c.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SOURCE = 'rtsp://admin:hunter2@cam.lan/stream';

type Progress = Partial<Pick<JobProgress, 'layer' | 'zMm' | 'progressPct'>>;

function setup(opts: { timelapse?: boolean; dataDir?: string; db?: Db; jobId?: string } = {}) {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'printhub-cap-'));
  if (!opts.dataDir) dirs.push(dataDir);
  let db = opts.db;
  const jobId = opts.jobId ?? 'j1';
  if (!db) {
    db = openDb(':memory:');
    db.insert(printers).values({ id: 'p1', name: 'P', driver: 'sim', createdAt: 0, timelapse: true }).run();
    const on = opts.timelapse ?? true;
    db.insert(jobs)
      .values({ id: jobId, printerId: 'p1', fileName: 'a.gcode', plate: 1, status: 'printing', createdAt: 0, timelapse: on, timelapseStatus: on ? 'capturing' : null })
      .run();
  }
  const bus = new EventBus();
  const frame = vi.fn<CameraBackend['frame']>(async () => Buffer.from('jpeg'));
  const cameras: CameraBackend = { frame, openStream: vi.fn() };
  const enqueue = vi.fn<(id: string) => void>();
  const renderer = { enqueue } as unknown as TimelapseRenderer;
  const log = { warn: vi.fn(), error: vi.fn() };
  let t = 10_000;
  const capture = new TimelapseCapture({ db, bus, cameras, renderer, dataDir, log, now: () => t });
  captures.push(capture);
  capture.start();
  const dir = framesDir(dataDir, jobId);

  /** Publishes one snapshot, then lets any frame it started finish; the clock moves one frame interval by default. */
  async function snap(p: Progress, o: { state?: PrinterSnapshot['state']; advanceMs?: number } = {}) {
    const snapshot = {
      printerId: 'p1',
      state: o.state ?? 'printing',
      job: { fileName: 'a.gcode', progressPct: 0, layer: null, totalLayers: null, zMm: null, elapsedS: null, remainingS: null, filamentUsedG: null, ...p },
      capabilities: { cameras: [{ id: 'cam0', label: 'Camera' }] },
    } as unknown as PrinterSnapshot;
    bus.publish({ type: 'snapshot', snapshot });
    await capture.idle();
    t += o.advanceMs ?? FRAME_INTERVAL_MS;
  }

  /** Moves the job's row and announces it like the job tracker does. */
  async function setStatus(status: JobStatus) {
    db!.update(jobs).set({ status }).where(eq(jobs.id, jobId)).run();
    bus.publish({ type: 'job', printerId: 'p1', job: { id: jobId, printerId: 'p1', status } as JobView });
    await capture.idle();
  }

  const saved = (): string[] => {
    try {
      return readdirSync(dir).sort();
    } catch {
      return [];
    }
  };
  const row = () => db!.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
  const tick = (ms: number) => {
    t += ms;
  };
  return { db, bus, dataDir, dir, frame, enqueue, log, capture, snap, setStatus, saved, row, tick };
}

describe('timelapse capture', () => {
  it('takes a frame every interval while printing, whatever the printer reports', async () => {
    const s = setup();
    // the same layer, a z-hop down, no progress: none of it matters
    await s.snap({ layer: 1 });
    await s.snap({ layer: 1 });
    await s.snap({ zMm: 10 });
    await s.snap({ zMm: 0.2 });
    await s.snap({});
    expect(s.saved()).toEqual(['000001.jpg', '000002.jpg', '000003.jpg', '000004.jpg', '000005.jpg']);
    expect(s.frame).toHaveBeenCalledWith('p1', 'cam0');
    expect(s.row().timelapseFrames).toBe(5);
  });

  it('takes no frames while paused and continues once resumed', async () => {
    const s = setup();
    await s.snap({ layer: 1 });
    await s.setStatus('paused');
    await s.snap({ layer: 2 }, { state: 'paused' });
    await s.snap({ layer: 3 }, { state: 'paused' });
    expect(s.saved()).toHaveLength(1);
    await s.setStatus('printing');
    await s.snap({ layer: 4 });
    expect(s.saved()).toEqual(['000001.jpg', '000002.jpg']);
  });

  it('takes nothing between intervals', async () => {
    const s = setup();
    await s.snap({ layer: 1 }, { advanceMs: FRAME_INTERVAL_MS / 2 });
    await s.snap({ layer: 2 }, { advanceMs: FRAME_INTERVAL_MS / 2 - 1 });
    await s.snap({ layer: 3 }, { advanceMs: 1 });
    expect(s.saved()).toHaveLength(1);
    await s.snap({ layer: 4 });
    expect(s.saved()).toHaveLength(2);
  });

  it('drops a trigger while a frame is still being fetched', async () => {
    const s = setup();
    let release!: (b: Buffer) => void;
    s.frame.mockImplementationOnce(() => new Promise<Buffer>((r) => (release = r)));
    s.bus.publish({ type: 'snapshot', snapshot: snapshotAt(1) });
    s.tick(FRAME_INTERVAL_MS * 2);
    s.bus.publish({ type: 'snapshot', snapshot: snapshotAt(2) });
    expect(s.frame).toHaveBeenCalledTimes(1);
    release(Buffer.from('jpeg'));
    await s.capture.idle();
    expect(s.saved()).toEqual(['000001.jpg']);
  });

  it('a full set of frames is thinned to every other one, and frames come half as often from then on', async () => {
    const s = setup();
    mkdirSync(s.dir, { recursive: true });
    for (let i = 1; i <= MAX_FRAMES; i++) writeFileSync(join(s.dir, name(i)), String(i));
    await s.snap({});
    // frames 1, 3, 5, ... stay as 1, 2, 3, ..., and the new one follows
    expect(s.saved()).toHaveLength(MAX_FRAMES / 2 + 1);
    expect(readFileSync(join(s.dir, name(2)), 'utf8')).toBe('3');
    expect(readFileSync(join(s.dir, name(MAX_FRAMES / 2)), 'utf8')).toBe(String(MAX_FRAMES - 1));
    expect(readFileSync(join(s.dir, name(MAX_FRAMES / 2 + 1)), 'utf8')).toBe('jpeg');
    expect(s.row().timelapseFrames).toBe(MAX_FRAMES / 2 + 1);
    await s.snap({});
    expect(s.saved()).toHaveLength(MAX_FRAMES / 2 + 1); // one interval is no longer enough
    await s.snap({});
    expect(s.saved()).toHaveLength(MAX_FRAMES / 2 + 2);
    await s.setStatus('finished');
    expect(s.enqueue).toHaveBeenCalledExactlyOnceWith('j1');
  });

  it('a long print picked up after a restart keeps its slower pace', () => {
    expect(intervalAfter(0)).toBe(FRAME_INTERVAL_MS);
    expect(intervalAfter(FRAME_INTERVAL_MS * MAX_FRAMES)).toBe(FRAME_INTERVAL_MS);
    expect(intervalAfter(FRAME_INTERVAL_MS * MAX_FRAMES + 1)).toBe(FRAME_INTERVAL_MS * 2);
    expect(intervalAfter(FRAME_INTERVAL_MS * MAX_FRAMES * 3)).toBe(FRAME_INTERVAL_MS * 4);
  });

  it('a failing camera skips frames and keeps capturing', async () => {
    const s = setup();
    await s.snap({ layer: 1 });
    s.frame.mockRejectedValueOnce(new CameraUnavailable()).mockRejectedValueOnce(new CameraUnavailable()).mockRejectedValueOnce(new CameraTimeout());
    await s.snap({ layer: 2 });
    await s.snap({ layer: 3 });
    await s.snap({ layer: 4 });
    await s.snap({ layer: 5 });
    expect(s.saved()).toEqual(['000001.jpg', '000002.jpg']);
    expect(s.frame).toHaveBeenCalledTimes(5);
    // One warning per kind of error, not one per frame.
    expect(s.log.warn).toHaveBeenCalledTimes(2);
    await s.setStatus('failed');
    expect(s.enqueue).toHaveBeenCalledExactlyOnceWith('j1');
  });

  it('out of disk stops capture', async () => {
    const s = setup();
    await s.snap({ layer: 1 });
    const write = vi.spyOn(storeIo, 'writeFrame').mockRejectedValue(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
    await expect(s.snap({ layer: 2 })).resolves.toBeUndefined();
    write.mockRestore();
    await s.snap({ layer: 3 });
    await s.snap({ layer: 4 });
    expect(s.saved()).toEqual(['000001.jpg']);
    expect(s.frame).toHaveBeenCalledTimes(2);
    expect(s.log.warn).toHaveBeenCalledTimes(1);
    await s.setStatus('finished');
    expect(s.enqueue).toHaveBeenCalledExactlyOnceWith('j1');
  });

  it('a failed write leaves no partial frame behind', async () => {
    const s = setup();
    await s.snap({ layer: 1 });
    vi.spyOn(storeIo, 'writeFrame').mockImplementation(async (file) => {
      writeFileSync(file, 'trunc');
      throw Object.assign(new Error('input/output error'), { code: 'EIO' });
    });
    await s.snap({ layer: 2 });
    expect(s.saved()).toEqual(['000001.jpg']);
  });

  it('capture resumes after a restart', async () => {
    const first = setup();
    await first.snap({ layer: 1 });
    await first.snap({ layer: 2 });
    await first.snap({ layer: 3 });
    first.capture.stop();
    expect(first.saved()).toEqual(['000001.jpg', '000002.jpg', '000003.jpg']);
    const second = setup({ db: first.db, dataDir: first.dataDir });
    await second.snap({ layer: 4 });
    expect(second.saved()).toEqual(['000001.jpg', '000002.jpg', '000003.jpg', '000004.jpg']);
    expect(second.row().timelapseFrames).toBe(4);
    await second.setStatus('finished');
    expect(second.enqueue).toHaveBeenCalledExactlyOnceWith('j1');
    expect(first.enqueue).not.toHaveBeenCalled();
  });

  it('captures nothing for a job without a timelapse', async () => {
    const s = setup({ timelapse: false });
    await s.snap({ layer: 1 });
    await s.snap({ layer: 2 });
    expect(s.frame).not.toHaveBeenCalled();
    expect(s.saved()).toEqual([]);
    await s.setStatus('finished');
    expect(s.enqueue).not.toHaveBeenCalled();
  });

  it.each(['finished', 'failed', 'cancelled', 'start_failed'] as const)('renders once when the job ends %s', async (status) => {
    const s = setup();
    await s.snap({ layer: 1 });
    await s.setStatus(status);
    await s.setStatus(status);
    expect(s.enqueue).toHaveBeenCalledExactlyOnceWith('j1');
  });

  it('renders only after the frame being fetched is saved', async () => {
    const s = setup();
    let release!: (b: Buffer) => void;
    s.frame.mockImplementationOnce(() => new Promise<Buffer>((r) => (release = r)));
    s.bus.publish({ type: 'snapshot', snapshot: snapshotAt(1) });
    s.db.update(jobs).set({ status: 'finished' }).where(eq(jobs.id, 'j1')).run();
    s.bus.publish({ type: 'job', printerId: 'p1', job: { id: 'j1', printerId: 'p1', status: 'finished' } as JobView });
    expect(s.enqueue).not.toHaveBeenCalled();
    release(Buffer.from('jpeg'));
    await s.capture.idle();
    expect(s.saved()).toEqual(['000001.jpg']);
    expect(s.enqueue).toHaveBeenCalledExactlyOnceWith('j1');
  });

  it('a frame still in flight when the printer is deleted leaves no folder behind', async () => {
    const s = setup();
    let release!: (b: Buffer) => void;
    s.frame.mockImplementationOnce(() => new Promise<Buffer>((r) => (release = r)));
    s.bus.publish({ type: 'snapshot', snapshot: snapshotAt(1) });
    s.db.delete(printers).where(eq(printers.id, 'p1')).run();
    s.bus.publish({ type: 'printerRemoved', printerId: 'p1' });
    release(Buffer.from('jpeg'));
    await s.capture.idle();
    expect(existsSync(dirname(s.dir))).toBe(false);
    expect(s.capture['prints'].size).toBe(0);
  });

  it('an in-flight frame is dropped when the timelapse was deleted meanwhile', async () => {
    const s = setup();
    let release!: (b: Buffer) => void;
    s.frame.mockImplementationOnce(() => new Promise<Buffer>((r) => (release = r)));
    s.bus.publish({ type: 'snapshot', snapshot: snapshotAt(1) });
    s.db.update(jobs).set({ timelapseStatus: null }).where(eq(jobs.id, 'j1')).run();
    release(Buffer.from('jpeg'));
    await s.capture.idle();
    expect(existsSync(dirname(s.dir))).toBe(false);
  });

  it('frees the print state when a job ends, even if its row is gone', async () => {
    const s = setup();
    await s.snap({ layer: 1 });
    expect(s.capture['prints'].size).toBe(1);
    s.db.delete(jobs).where(eq(jobs.id, 'j1')).run();
    s.bus.publish({ type: 'job', printerId: 'p1', job: { id: 'j1', printerId: 'p1', status: 'cancelled' } as JobView });
    await s.capture.idle();
    expect(s.capture['prints'].size).toBe(0);
    expect(s.enqueue).not.toHaveBeenCalled();
  });

  it('remembers only the most recent rendered jobs', async () => {
    const s = setup();
    for (let i = 0; i < 100; i++) {
      s.db.insert(jobs).values({ id: `old${i}`, printerId: 'p1', fileName: 'a.gcode', plate: 1, status: 'finished', createdAt: 0, timelapse: true, timelapseStatus: 'capturing' }).run();
      s.bus.publish({ type: 'job', printerId: 'p1', job: { id: `old${i}`, printerId: 'p1', status: 'finished' } as JobView });
    }
    await s.capture.idle();
    expect(s.enqueue).toHaveBeenCalledTimes(100);
    expect(s.capture['rendered'].size).toBeLessThanOrEqual(64);
  });

  it('log lines contain no camera source', async () => {
    const s = setup();
    s.frame.mockRejectedValue(Object.assign(new Error(`could not open ${SOURCE}`), { source: SOURCE }));
    await s.snap({ layer: 1 });
    vi.spyOn(storeIo, 'writeFrame').mockRejectedValue(Object.assign(new Error(`EIO ${SOURCE}`), { code: 'EIO' }));
    s.frame.mockResolvedValue(Buffer.from('jpeg'));
    await s.snap({ layer: 2 });
    expect(s.log.warn).toHaveBeenCalled();
    const logged = JSON.stringify([...s.log.warn.mock.calls, ...s.log.error.mock.calls]);
    expect(logged).not.toContain('cam.lan');
    expect(logged).not.toContain('hunter2');
  });
});

function name(i: number): string {
  return `${String(i).padStart(6, '0')}.jpg`;
}

function snapshotAt(layer: number): PrinterSnapshot {
  return {
    printerId: 'p1',
    state: 'printing',
    job: { fileName: 'a.gcode', progressPct: 0, layer, totalLayers: null, zMm: null, elapsedS: null, remainingS: null, filamentUsedG: null },
    capabilities: { cameras: [{ id: 'cam0', label: 'Camera' }] },
  } as unknown as PrinterSnapshot;
}
