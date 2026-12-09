import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { eq } from 'drizzle-orm';
import type { JobView } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';
import type { CameraBackend } from '../cameras/backend.js';
import type { Db } from '../db/client.js';
import { jobs } from '../db/schema.js';
import { getJob, jobPhotoPath } from './registry.js';

/** The ends worth a photo: what is on the bed when a print finishes, fails or is cancelled. */
const PHOTO_STATUSES = new Set<string>(['finished', 'failed', 'cancelled']);
/** An end reported later than this (an agent that was away) gets no photo: the bed may have changed since. */
export const PHOTO_MAX_AGE_MS = 2 * 60_000;
/** A camera that fails is tried again this long after, once: it is often busy for a moment as a print ends. */
export const PHOTO_RETRY_MS = 5_000;

interface Logger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/** A Node error code, or the error's class name: never its message, which may quote a camera source or a path. */
const kindOf = (e: unknown): string => {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  return e instanceof Error ? e.name : 'Error';
};

/**
 * Keeps one camera frame of every print, taken the moment it ends, as `<data>/jobs/<id>.photo.jpg`. History
 * shows it in place of the slicer's preview. A printer without a camera, or a camera that does not answer,
 * leaves the job without one.
 */
export class JobPhotos {
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly cameras: CameraBackend;
  private readonly dataDir: string;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly retryMs: number;
  /** Each printer's first camera, from its latest snapshot. */
  private readonly camera = new Map<string, string>();
  private readonly taking = new Set<string>();
  private readonly pending = new Set<Promise<void>>();
  private unsubscribe: (() => void) | null = null;

  constructor(opts: { db: Db; bus: EventBus; cameras: CameraBackend; dataDir: string; log: Logger; now?: () => number; retryMs?: number }) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.cameras = opts.cameras;
    this.dataDir = opts.dataDir;
    this.log = opts.log;
    this.now = opts.now ?? Date.now;
    this.retryMs = opts.retryMs ?? PHOTO_RETRY_MS;
  }

  start(): void {
    this.unsubscribe ??= this.bus.subscribe((e) => {
      if (e.type === 'snapshot') {
        const id = e.snapshot.capabilities.cameras[0]?.id;
        if (id) this.camera.set(e.snapshot.printerId, id);
        else this.camera.delete(e.snapshot.printerId);
      } else if (e.type === 'job') this.onJob(e.printerId, e.job);
      else if (e.type === 'printerRemoved') this.camera.delete(e.printerId);
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Resolves when no photo is being taken. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private onJob(printerId: string, job: JobView): void {
    if (!PHOTO_STATUSES.has(job.status) || job.hasPhoto || this.taking.has(job.id)) return;
    if (job.endedAt === null || this.now() - job.endedAt > PHOTO_MAX_AGE_MS) return;
    const cameraId = this.camera.get(printerId);
    if (!cameraId) return;
    this.taking.add(job.id);
    const p = this.take(printerId, cameraId, job.id)
      .catch((e: unknown) => this.log.error({ jobId: job.id, error: kindOf(e) }, 'print photo failed'))
      .finally(() => {
        this.taking.delete(job.id);
        this.pending.delete(p);
      });
    this.pending.add(p);
  }

  private async take(printerId: string, cameraId: string, jobId: string): Promise<void> {
    let jpeg: Buffer;
    try {
      jpeg = await this.cameras.frame(printerId, cameraId);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, this.retryMs));
      try {
        jpeg = await this.cameras.frame(printerId, cameraId);
      } catch (e) {
        this.log.warn({ printerId, jobId, reason: kindOf(e) }, 'no photo of the finished print: the camera did not answer');
        return;
      }
    }
    const path = jobPhotoPath(this.dataDir, jobId);
    const tmp = `${path}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(tmp, jpeg);
      await rename(tmp, path);
      // The printer (and with it the job) may have been deleted meanwhile: leave no file behind.
      const kept = getJob(this.db, jobId) ? this.db.update(jobs).set({ photo: true }).where(eq(jobs.id, jobId)).returning({ id: jobs.id }).all() : [];
      if (kept.length === 0) await rm(path, { force: true });
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      await rm(path, { force: true }).catch(() => undefined);
      this.log.warn({ printerId, jobId, reason: kindOf(e) }, 'photo of the finished print not saved');
    }
  }
}
