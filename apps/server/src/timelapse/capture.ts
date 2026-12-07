import { eq } from 'drizzle-orm';
import { ENDED_STATUSES, type JobView, type PrinterSnapshot } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';
import type { CameraBackend } from '../cameras/backend.js';
import type { Db } from '../db/client.js';
import { jobs } from '../db/schema.js';
import { activeJob, getJob } from '../jobs/registry.js';
import type { TimelapseRenderer } from './render.js';
import { framesDir, nextFrameIndex, removeTimelapse, writeFrame } from './store.js';

/** At most one frame per second per printer. */
export const MIN_FRAME_INTERVAL_MS = 1000;
/** Frames per job; past this, capture stops and the render uses what exists. */
export const MAX_FRAMES = 6000;
/** Without layer reports, Z must rise this far above the last trigger (z-hops don't count). */
const Z_STEP_MM = 0.1;
const Z_EPSILON = 1e-6;
const RENDERED_KEPT = 64;

interface Logger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/** What one printer's current print has triggered and saved so far. */
interface PrintState {
  jobId: string;
  layer: number | null;
  /** The Z of the last Z trigger: the highest Z that triggered. */
  z: number | null;
  pct: number | null;
  lastFrameAt: number;
  /** The next frame number; read from disk on the first frame (it continues after a restart). */
  nextIndex: number | null;
  /** Out of disk: no more frames for this job. */
  stopped: boolean;
  /** Error kinds already logged for this job. */
  warned: Set<string>;
  fetching: Promise<void> | null;
}

const ended = new Set<string>(ENDED_STATUSES);

/** A Node error code, or the error's class name: never its message, which may quote a camera source or a path. */
const kindOf = (e: unknown): string => {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  return e instanceof Error ? e.name : 'Error';
};

/**
 * Saves one camera frame per layer change while a timelapse job is printing, and queues the render once
 * the job ends. Layers come from the printer's layer report; without one, from Z rising; without that,
 * from each whole percent of progress.
 */
export class TimelapseCapture {
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly cameras: CameraBackend;
  private readonly renderer: TimelapseRenderer;
  private readonly dataDir: string;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly prints = new Map<string, PrintState>();
  /** The most recent jobs whose render was queued (or is waiting for a frame in flight); oldest forgotten first. */
  private readonly rendered = new Set<string>();
  private readonly pending = new Set<Promise<void>>();
  private unsubscribe: (() => void) | null = null;

  constructor(opts: { db: Db; bus: EventBus; cameras: CameraBackend; renderer: TimelapseRenderer; dataDir: string; log: Logger; now?: () => number }) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.cameras = opts.cameras;
    this.renderer = opts.renderer;
    this.dataDir = opts.dataDir;
    this.log = opts.log;
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    this.unsubscribe ??= this.bus.subscribe((e) => {
      if (e.type === 'snapshot') this.onSnapshot(e.snapshot);
      else if (e.type === 'job') this.onJob(e.printerId, e.job);
      else if (e.type === 'printerRemoved') this.prints.delete(e.printerId);
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Resolves when no frame is being fetched or saved and no render is waiting for one. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /** Runs work in the background: counted by idle(), never rejects. */
  private track(work: Promise<void>): Promise<void> {
    const p = work
      .catch((e: unknown) => this.log.error({ error: kindOf(e) }, 'timelapse capture failed'))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
    return p;
  }

  private onSnapshot(s: PrinterSnapshot): void {
    if (s.state !== 'printing' || !s.job) return;
    const cameraId = s.capabilities.cameras[0]?.id;
    if (!cameraId) return;
    let job;
    try {
      job = activeJob(this.db, s.printerId);
    } catch (e) {
      this.log.error({ printerId: s.printerId, error: kindOf(e) }, 'timelapse capture check failed');
      return;
    }
    if (!job || job.status !== 'printing' || !job.timelapse || this.rendered.has(job.id)) return;
    let st = this.prints.get(s.printerId);
    if (st?.jobId !== job.id) {
      st = { jobId: job.id, layer: null, z: null, pct: null, lastFrameAt: -Infinity, nextIndex: null, stopped: false, warned: new Set(), fetching: null };
      this.prints.set(s.printerId, st);
    }
    if (!this.triggered(st, s.job)) return;
    if (st.stopped || (st.nextIndex !== null && st.nextIndex > MAX_FRAMES) || st.fetching) return;
    const now = this.now();
    if (now - st.lastFrameAt < MIN_FRAME_INTERVAL_MS) return;
    st.lastFrameAt = now;
    const state = st;
    const run = async (): Promise<void> => {
      try {
        await this.capture(s.printerId, cameraId, state);
      } finally {
        state.fetching = null;
      }
    };
    state.fetching = this.track(run());
  }

  /** Whether this report starts a new layer; records it either way. */
  private triggered(st: PrintState, job: NonNullable<PrinterSnapshot['job']>): boolean {
    if (job.layer !== null) {
      const changed = job.layer !== st.layer;
      st.layer = job.layer;
      return changed;
    }
    if (job.zMm !== null) {
      if (st.z !== null && job.zMm - st.z < Z_STEP_MM - Z_EPSILON) return false;
      st.z = job.zMm;
      return true;
    }
    const pct = Math.floor(job.progressPct);
    const changed = pct !== st.pct;
    st.pct = pct;
    return changed;
  }

  private async capture(printerId: string, cameraId: string, st: PrintState): Promise<void> {
    const { jobId } = st;
    let jpeg: Buffer;
    try {
      jpeg = await this.cameras.frame(printerId, cameraId);
    } catch (e) {
      this.warnOnce(st, printerId, kindOf(e), 'timelapse frame skipped');
      return;
    }
    const dir = framesDir(this.dataDir, jobId);
    try {
      st.nextIndex ??= await nextFrameIndex(dir);
      const index = st.nextIndex;
      if (index > MAX_FRAMES) return;
      // A deleted printer or timelapse must not get its folder back from a frame that was already in flight.
      if (!this.stillCapturing(jobId)) return;
      await writeFrame(dir, index, jpeg);
      if (!this.stillCapturing(jobId)) {
        await removeTimelapse(this.dataDir, jobId);
        return;
      }
      st.nextIndex = index + 1;
      this.db.update(jobs).set({ timelapseFrames: index }).where(eq(jobs.id, jobId)).run();
    } catch (e) {
      const kind = kindOf(e);
      if (kind === 'ENOSPC') st.stopped = true;
      this.warnOnce(st, printerId, kind, kind === 'ENOSPC' ? 'timelapse capture stopped: disk full' : 'timelapse frame not saved');
    }
  }

  /** Whether the job's row still says it is capturing (it is gone once its printer or timelapse is deleted). */
  private stillCapturing(jobId: string): boolean {
    return getJob(this.db, jobId)?.timelapseStatus === 'capturing';
  }

  private warnOnce(st: PrintState, printerId: string, kind: string, msg: string): void {
    if (st.warned.has(kind)) return;
    st.warned.add(kind);
    this.log.warn({ printerId, jobId: st.jobId, reason: kind }, msg);
  }

  private onJob(printerId: string, view: JobView): void {
    if (!ended.has(view.status)) return;
    const st = this.prints.get(printerId);
    if (st?.jobId === view.id) this.prints.delete(printerId);
    if (this.rendered.has(view.id)) return;
    let row;
    try {
      row = getJob(this.db, view.id);
    } catch (e) {
      this.log.error({ jobId: view.id, error: kindOf(e) }, 'timelapse capture check failed');
      return;
    }
    // Only a job still capturing: the renderer moves it on, so a repeated announcement renders nothing twice.
    if (!row?.timelapse || row.timelapseStatus !== 'capturing') return;
    this.rendered.add(view.id);
    // A frame still being fetched lands before the render lists the frames.
    const before = st?.jobId === view.id && st.fetching ? st.fetching : Promise.resolve();
    if (this.rendered.size >= RENDERED_KEPT) this.rendered.delete(this.rendered.values().next().value!);
    void this.track(before.then(() => this.renderer.enqueue(view.id)));
  }
}
