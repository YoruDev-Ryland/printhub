import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { JobStatus, JobView, PrinterSnapshot } from '@printhub/shared';
import { EventBus } from '../src/bus/event-bus.js';
import { CameraTimeout, type CameraBackend } from '../src/cameras/backend.js';
import { openDb } from '../src/db/client.js';
import { jobs, printers } from '../src/db/schema.js';
import { JobPhotos, PHOTO_MAX_AGE_MS } from '../src/jobs/photo.js';
import { jobPhotoPath, removeJobThumbs } from '../src/jobs/registry.js';

const dirs: string[] = [];
const started: JobPhotos[] = [];
afterEach(() => {
  for (const p of started.splice(0)) p.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NOW = 1_000_000;

function setup(opts: { camera?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'printhub-photo-'));
  dirs.push(dataDir);
  const db = openDb(':memory:');
  db.insert(printers).values({ id: 'p1', name: 'P', driver: 'sim', createdAt: 0 }).run();
  db.insert(jobs).values({ id: 'j1', printerId: 'p1', fileName: 'a.gcode', plate: 1, status: 'printing', createdAt: 0 }).run();
  const bus = new EventBus();
  const frame = vi.fn<CameraBackend['frame']>(async () => Buffer.from('jpeg'));
  const log = { warn: vi.fn(), error: vi.fn() };
  const photos = new JobPhotos({ db, bus, cameras: { frame, openStream: vi.fn() }, dataDir, log, now: () => NOW, retryMs: 1 });
  started.push(photos);
  photos.start();
  const cameras = opts.camera === false ? [] : [{ id: 'cam0', label: 'Camera' }];
  bus.publish({ type: 'snapshot', snapshot: { printerId: 'p1', state: 'printing', capabilities: { cameras } } as unknown as PrinterSnapshot });

  /** Moves the job's row and announces it like the job tracker does. */
  async function end(status: JobStatus, endedAt: number | null = NOW - 500) {
    const row = db.update(jobs).set({ status, endedAt }).where(eq(jobs.id, 'j1')).returning().get();
    bus.publish({ type: 'job', printerId: 'p1', job: { id: 'j1', printerId: 'p1', status, endedAt, hasPhoto: row.photo } as JobView });
    await photos.idle();
  }
  const row = () => db.select().from(jobs).where(eq(jobs.id, 'j1')).get();
  return { db, bus, dataDir, frame, log, photos, end, row, path: jobPhotoPath(dataDir, 'j1') };
}

describe('print photos', () => {
  it.each(['finished', 'failed', 'cancelled'] as const)('keeps a camera frame when a print is %s', async (status) => {
    const s = setup();
    await s.end(status);
    expect(s.frame).toHaveBeenCalledWith('p1', 'cam0');
    expect(readFileSync(s.path, 'utf8')).toBe('jpeg');
    expect(s.row()!.photo).toBe(true);
  });

  it('takes none while a print runs, when a start fails, or twice', async () => {
    const s = setup();
    await s.end('paused', null);
    await s.end('start_failed');
    expect(s.frame).not.toHaveBeenCalled();
    await s.end('finished');
    await s.end('finished');
    expect(s.frame).toHaveBeenCalledTimes(1);
  });

  it('takes none without a camera', async () => {
    const s = setup({ camera: false });
    await s.end('finished');
    expect(s.frame).not.toHaveBeenCalled();
    expect(s.row()!.photo).toBe(false);
  });

  it('takes none for an end that is reported late', async () => {
    const s = setup();
    await s.end('finished', NOW - PHOTO_MAX_AGE_MS - 1);
    expect(s.frame).not.toHaveBeenCalled();
  });

  it('tries the camera once more, then leaves the print without a photo', async () => {
    const s = setup();
    s.frame.mockRejectedValueOnce(new CameraTimeout());
    await s.end('finished');
    expect(s.frame).toHaveBeenCalledTimes(2);
    expect(s.row()!.photo).toBe(true);

    const t = setup();
    t.frame.mockRejectedValue(new CameraTimeout());
    await t.end('finished');
    expect(t.frame).toHaveBeenCalledTimes(2);
    expect(t.row()!.photo).toBe(false);
    expect(existsSync(t.path)).toBe(false);
    expect(t.log.warn).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'j1', reason: 'CameraTimeout' }), expect.any(String));
  });

  it('leaves no file for a job deleted while the camera answered', async () => {
    const s = setup();
    s.frame.mockImplementationOnce(async () => {
      s.db.delete(printers).where(eq(printers.id, 'p1')).run();
      return Buffer.from('jpeg');
    });
    await s.end('finished');
    expect(existsSync(s.path)).toBe(false);
  });

  it('is removed with its job', async () => {
    const s = setup();
    await s.end('finished');
    removeJobThumbs(s.dataDir, [{ id: 'j1', thumbnail: null }], () => undefined);
    expect(existsSync(s.path)).toBe(false);
  });
});
