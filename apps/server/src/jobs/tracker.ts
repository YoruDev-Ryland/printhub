import { eq } from 'drizzle-orm';
import { AUTH_ERROR_CODE, type JobProgress, type JobStatus, type PrinterSnapshot } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';
import type { Db } from '../db/client.js';
import { jobs, printers } from '../db/schema.js';
import { wantsTimelapse } from '../timelapse/policy.js';
import { activeJob, createJob, endJob, moveJob, setJobProgress, toJobView, type EndedStatus, type JobRow } from './registry.js';

export const RESTART_DURING_SEND = 'Printhub restarted while sending the file. Try again';
export const START_TIMEOUT = "The printer didn't start the print";
/** A job stuck in `starting` this long without a printing/paused snapshot failed to start. */
export const STARTING_TIMEOUT_MS = 6 * 60_000;
const CHECK_EVERY_MS = 15_000;

const RUNNING: readonly JobStatus[] = ['printing', 'paused'];

export interface JobTrackerOptions {
  /**
   * Sends `cancel` to a printer whose start was cancelled before the print began (best effort). Called once,
   * when the printer is first seen printing or paused.
   */
  cancel?: (printerId: string, job: JobRow) => Promise<void>;
  log?: { warn(obj: unknown, msg?: string): void };
}

/**
 * Follows printer snapshots and moves each printer's active job along. Jobs in `sending` belong to the start
 * route; from `starting` on the snapshots decide. Offline snapshots change nothing, so a job survives a driver
 * reconnecting. Every change is published as a bus `job` event.
 *
 * A job whose start command reached the printer is never dropped: it waits in `starting` until the printer is
 * seen printing (or the starting timeout). When a cancel was requested meanwhile, the printer gets `cancel` as
 * soon as it is seen printing or paused, and the job ends `cancelled` once the printer is idle again. An idle
 * snapshot while `starting` says nothing: it may be the one from before the start.
 *
 * A printer seen printing or paused with no active job is running a print started outside Printhub: it becomes an
 * outside job, followed by the same rules, except that going idle ends it `cancelled`. While a job runs its
 * progress is stored whenever the whole percent changes; every job that ends is settled (see `endJob`).
 *
 * Snapshots an agent saw while it could not reach the hub (`snapshotsMissed`) are followed by the same rules, at
 * the time each was taken rather than now. They are history, not the printer's current state: they never become
 * the snapshot a job that turns `starting` is checked against.
 */
export class JobTracker {
  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Last snapshot per printer, to re-check a job the moment it becomes `starting`. */
  private readonly last = new Map<string, PrinterSnapshot>();
  /** When each job became `starting` in this process; jobs found at startup count from their creation. */
  private readonly startingSince = new Map<string, number>();
  /** The largest filament weight each running job's printer reported. Kept in memory only: a restart loses it. */
  private readonly reportedG = new Map<string, number>();
  /**
   * Set while a replay runs: the jobs whose printer must get `cancel`, sent only if they still run once the replay
   * is done.
   */
  private replaying: { cancels: Map<string, JobRow> } | null = null;

  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
    private readonly now: () => number = Date.now,
    private readonly opts: JobTrackerOptions = {},
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    // A send cannot survive a restart: the upload or the agent call it belonged to is gone.
    const now = this.now();
    for (const row of this.db.select().from(jobs).where(eq(jobs.status, 'sending')).all()) {
      this.end(row, ['sending'], 'start_failed', { error: RESTART_DURING_SEND, endedAt: now });
    }
    // The printer may still be starting a job found at boot: its window counts from now at the earliest,
    // and the regular check fails it.
    for (const row of this.db.select().from(jobs).where(eq(jobs.status, 'starting')).all()) {
      this.startingSince.set(row.id, Math.max(row.createdAt, now));
    }
    this.unsubscribe = this.bus.subscribe((e) => {
      switch (e.type) {
        case 'snapshot':
          this.last.set(e.snapshot.printerId, e.snapshot);
          this.onSnapshot(e.snapshot);
          break;
        case 'snapshotsMissed':
          this.replay(e.snapshots, e.offsetMs);
          break;
        case 'job':
          if (e.job.status === 'starting') {
            if (!this.startingSince.has(e.job.id)) this.startingSince.set(e.job.id, this.now());
            // After this publish has reached every subscriber, so nobody sees the next status before 'starting'.
            queueMicrotask(() => {
              const snap = this.last.get(e.printerId);
              if (snap && this.unsubscribe) this.onSnapshot(snap);
            });
          } else {
            this.startingSince.delete(e.job.id);
          }
          break;
        case 'printerRemoved':
          this.last.delete(e.printerId);
          break;
      }
    });
    this.timer = setInterval(() => this.checkStarting(), CHECK_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Follows the snapshots one at a time, each at its `updatedAt` corrected by `offsetMs` (hub clock minus the
   * agent's). A time is never after now, nor before the one replayed just before it.
   */
  private replay(snapshots: readonly PrinterSnapshot[], offsetMs: number): void {
    const now = this.now();
    let previous = -Infinity;
    const cancels = new Map<string, JobRow>();
    this.replaying = { cancels };
    try {
      for (const s of snapshots) {
        const taken = Date.parse(s.updatedAt) + offsetMs;
        const at = Math.max(previous, Math.min(Number.isFinite(taken) ? taken : now, now));
        previous = at;
        this.onSnapshot(s, at);
      }
    } finally {
      this.replaying = null;
    }
    // A cancel for a print that has since ended would stop whatever the printer runs now.
    for (const job of cancels.values()) {
      const current = activeJob(this.db, job.printerId);
      if (current?.id === job.id && RUNNING.includes(current.status)) this.cancelOnPrinter(current);
    }
  }

  /** Moves the printer's active job along for snapshot `s`; `at` is when the printer was in that state. */
  private onSnapshot(s: PrinterSnapshot, at: number = this.now()): void {
    // A rejected login hides the printer like offline does: it says nothing about the print.
    if (s.state === 'offline' || s.error?.code === AUTH_ERROR_CODE) return;
    let job = activeJob(this.db, s.printerId);
    if (!job && (s.state === 'printing' || s.state === 'paused') && s.job) job = this.startOutside(s, s.state, s.job, at);
    if (!job || job.status === 'sending') return;
    if (job.status === 'starting') {
      if (s.state === 'printing' || s.state === 'paused') {
        // With a cancel requested the job still becomes running, so the cancel is sent once and the running
        // rules below end it `cancelled` when the printer goes idle.
        if (this.move(job, ['starting'], s.state, { startedAt: at, ...this.progress(job, s) }) && job.cancelRequested) this.cancelOnPrinter(job);
      } else if (s.state === 'error') {
        if (job.cancelRequested) this.end(job, ['starting'], 'cancelled', { endedAt: at });
        else this.end(job, ['starting'], 'start_failed', { endedAt: at, ...(s.error ? { error: s.error.message } : { error: START_TIMEOUT }) });
      }
      return;
    }
    // printing or paused
    switch (s.state) {
      case 'printing':
      case 'paused':
      {
        const patch = this.progress(job, s);
        if (job.status !== s.state) this.move(job, RUNNING, s.state, patch);
        else if (patch.progressPct !== undefined) setJobProgress(this.db, job.id, patch.progressPct);
        break;
      }
      case 'finished':
        this.end(job, RUNNING, 'finished', { endedAt: at, ...this.ending(job, s) });
        break;
      case 'error':
        this.end(job, RUNNING, 'failed', { endedAt: at, ...(s.error ? { error: s.error.message } : {}), ...this.ending(job, s) });
        break;
      case 'idle':
        // An outside print going idle was stopped at the printer.
        this.end(job, RUNNING, job.source === 'outside' || job.cancelRequested ? 'cancelled' : 'failed', { endedAt: at, ...this.ending(job, s) });
        break;
    }
  }

  /** Records a print the printer runs without a Printhub job (the printer has no active job). */
  private startOutside(s: PrinterSnapshot, status: 'printing' | 'paused', progress: JobProgress, at: number): JobRow {
    const { printerId } = s;
    const row = createJob(this.db, {
      printerId,
      fileId: null,
      fileName: progress.fileName,
      plate: 1,
      userId: null,
      status,
      thumbnail: null,
      createdAt: at,
      startedAt: at,
      progressPct: progress.progressPct,
      source: 'outside',
      filamentJson: null,
      timelapse: wantsTimelapse(this.db.select({ timelapse: printers.timelapse }).from(printers).where(eq(printers.id, printerId)).get() ?? { timelapse: false }, s.capabilities),
    });
    this.progress(row, s);
    this.bus.publish({ type: 'job', printerId, job: toJobView(this.db, row) });
    return row;
  }

  /** Notes the printer's filament report; returns the progress to store when its whole percent changed. */
  private progress(job: JobRow, s: PrinterSnapshot): { progressPct?: number } {
    if (!s.job) return {};
    this.noteFilament(job, s);
    const pct = s.job.progressPct;
    return job.progressPct === null || Math.round(job.progressPct) !== Math.round(pct) ? { progressPct: pct } : {};
  }

  /** The ending snapshot's own report: its filament weight, and its exact progress to settle with. Progress never goes back within a print. */
  private ending(job: JobRow, s: PrinterSnapshot): { progressPct?: number } {
    if (!s.job) return {};
    this.noteFilament(job, s);
    return { progressPct: Math.max(s.job.progressPct, job.progressPct ?? 0) };
  }

  private noteFilament(job: JobRow, s: PrinterSnapshot): void {
    const g = s.job?.filamentUsedG ?? null;
    if (g !== null && g > (this.reportedG.get(job.id) ?? 0)) this.reportedG.set(job.id, g);
  }

  private checkStarting(): void {
    const now = this.now();
    for (const row of this.db.select().from(jobs).where(eq(jobs.status, 'starting')).all()) {
      const since = this.startingSince.get(row.id) ?? row.createdAt;
      if (now - since >= STARTING_TIMEOUT_MS) {
        if (row.cancelRequested) this.end(row, ['starting'], 'cancelled', { endedAt: now });
        else this.end(row, ['starting'], 'start_failed', { error: START_TIMEOUT, endedAt: now });
      }
    }
  }

  private cancelOnPrinter(job: JobRow): void {
    if (this.replaying) {
      this.replaying.cancels.set(job.id, job);
      return;
    }
    const cancel = this.opts.cancel;
    if (!cancel) return;
    const failed = (err: unknown): void => this.opts.log?.warn({ err, jobId: job.id }, 'cancel after the print began failed');
    try {
      cancel(job.printerId, job).catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  /** Moves a job between active statuses. Returns the updated row, or null if it had moved on. */
  private move(row: JobRow, from: readonly JobStatus[], to: 'printing' | 'paused', patch: { startedAt?: number; progressPct?: number } = {}): JobRow | null {
    const updated = moveJob(this.db, row.id, from, to, patch);
    if (updated) this.bus.publish({ type: 'job', printerId: updated.printerId, job: toJobView(this.db, updated) });
    return updated;
  }

  /**
   * Ends and settles a job, with the largest filament weight its printer reported. A replayed end is never before
   * the job's start (an agent's clock, or a job started live meanwhile, could put it there).
   */
  private end(row: JobRow, from: readonly JobStatus[], to: EndedStatus, patch: { error?: string; endedAt?: number; progressPct?: number }): void {
    if (this.replaying && patch.endedAt !== undefined) patch = { ...patch, endedAt: Math.max(patch.endedAt, row.startedAt ?? row.createdAt) };
    const updated = endJob(this.db, row.id, from, to, patch, { reportedG: this.reportedG.get(row.id) ?? null });
    this.reportedG.delete(row.id);
    if (updated) this.bus.publish({ type: 'job', printerId: updated.printerId, job: toJobView(this.db, updated) });
  }
}
