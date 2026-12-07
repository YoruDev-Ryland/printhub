import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import type { FastifyBaseLogger } from 'fastify';
import type { JobView, SlicedPlate } from '@printhub/shared';
import { CommandStateError, PrintStartError, type PrinterDriver, type PrintStart } from '@printhub/drivers';
import { audit } from '../audit/log.js';
import type { Db } from '../db/client.js';
import type { files } from '../db/schema.js';
import type { EventBus } from '../bus/event-bus.js';
import { priceFor } from '../costs/prices.js';
import { plannedFilament } from './accounting.js';
import { markBedUsed } from '../printers/bed.js';
import { filePath, thumbPath } from '../files/store.js';
import type { PendingStarts } from './pending-starts.js';
import {
  createJob,
  endJob,
  getJob,
  hasSqliteCode,
  jobThumbDir,
  jobThumbPath,
  moveJob,
  setJobThumbnail,
  toJobView,
  type JobRow,
} from './registry.js';

const START_FAILED = 'Something went wrong while starting the print';
const START_TIMEOUT = "The printer didn't start the print";

/** The handle `db.transaction` passes to its callback. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface StartInput {
  printerId: string;
  file: typeof files.$inferSelect;
  plate: SlicedPlate;
  mapping: (string | null)[];
  bedLeveling: boolean;
  /** Capture a timelapse; already decided against the printer's setting and camera. */
  timelapse?: boolean;
  userId: string;
  /** Recorded in the print_started audit detail. */
  source: 'direct' | 'queue';
  /** Runs inside the job-creating transaction (the dispatcher claims its entry here). Throwing rolls back. */
  inTx?: (tx: Tx, jobId: string) => void;
}

/** The file was deleted between being looked up and the job being created. */
export class FileGoneError extends Error {
  constructor() {
    super('File not found');
  }
}

/** Only driver errors written for users are shown; anything else could hold a path or a secret. */
function userMessage(e: unknown): string | null {
  return e instanceof PrintStartError || e instanceof CommandStateError ? e.message : null;
}

/** Creates print jobs and runs the printer's start in the background. Shared by "Print now" and the queue. */
export class JobStarter {
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly starts: PendingStarts;
  private readonly dataDir: string;
  private readonly log: FastifyBaseLogger;
  // On shutdown starts are aborted and their jobs left in `sending` for the next run's restart sweep.
  private closing = false;

  constructor(deps: { db: Db; bus: EventBus; starts: PendingStarts; dataDir: string; log: FastifyBaseLogger }) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.starts = deps.starts;
    this.dataDir = deps.dataDir;
    this.log = deps.log;
  }

  /**
   * Creates the job (`sending`), copies its thumbnail, publishes it and runs the driver's start in the background.
   * Throws BusyError (the printer has an active job) or FileGoneError (the file was deleted meanwhile). An error
   * from `inTx` rolls everything back and propagates: no job, no thumbnail copy, no start.
   */
  start(input: StartInput, driver: PrinterDriver & { startPrint: NonNullable<PrinterDriver['startPrint']> }): JobView {
    const { db, dataDir } = this;
    const { printerId, file, plate } = input;
    const jobId = randomUUID();
    let row: JobRow;
    try {
      row = db.transaction((tx) => {
        const created = createJob(tx, {
          id: jobId,
          printerId,
          fileId: file.id,
          fileName: file.name,
          plate: plate.index,
          userId: input.userId,
          status: 'sending',
          thumbnail: null,
          timelapse: input.timelapse,
          filamentJson: plannedFilament(plate, (m) => priceFor(tx, printerId, m)),
        });
        audit(tx, {
          userId: input.userId,
          printerId,
          action: 'print_started',
          detail: { jobId, fileId: file.id, plate: plate.index, source: input.source },
        });
        // The bed holds this job's part from now on; the next queued start needs a fresh confirmation.
        markBedUsed(tx, printerId);
        input.inTx?.(tx, jobId);
        return created;
      });
    } catch (e) {
      if (hasSqliteCode(e, 'SQLITE_CONSTRAINT_FOREIGNKEY')) throw new FileGoneError();
      throw e;
    }
    // The job keeps its own thumbnail, so it outlives the file. Copied once the job exists: no orphan copies.
    if (plate.thumbnail) {
      const dest = jobThumbPath(dataDir, jobId, plate.thumbnail);
      try {
        mkdirSync(jobThumbDir(dataDir), { recursive: true });
        copyFileSync(thumbPath(dataDir, file.id, plate.index, plate.thumbnail), dest);
        row = setJobThumbnail(db, jobId, plate.thumbnail) ?? row;
      } catch (err) {
        rmSync(dest, { force: true });
        this.log.warn({ err, jobId }, 'could not copy the job thumbnail');
      }
    }
    const job = this.publish(row);

    const startPrint = driver.startPrint.bind(driver);
    const printStart: PrintStart = {
      jobId,
      file: { path: filePath(dataDir, file.id, file.kind), name: file.name, kind: file.kind, sizeBytes: file.sizeBytes, sha256: file.sha256 },
      plate: plate.index,
      mapping: input.mapping,
      bedLeveling: input.bedLeveling,
    };
    void this.runStart(
      (signal, onSent) => startPrint({ ...printStart, onSent }, signal),
      () => driver.command({ kind: 'cancel' }),
      jobId,
    ).catch((err: unknown) => this.log.error({ err, jobId }, 'print start bookkeeping failed'));
    return job;
  }

  /** Shutdown: aborts every start and stops further bookkeeping. */
  close(): void {
    this.closing = true;
    this.starts.abortAll();
  }

  private publish(row: JobRow): JobView {
    const job = toJobView(this.db, row);
    this.bus.publish({ type: 'job', printerId: row.printerId, job });
    return job;
  }

  /**
   * Runs the driver's start in the background. Never rejects.
   *
   * Until the driver reports the start command sent (`onSent`), the job is `sending` and nothing has reached the
   * printer: an abort or a failure ends it at once (`cancelled` if a cancel was requested, else `start_failed`).
   * `onSent` moves it to `starting`. From then on the printer may begin whatever happens to this call, so only a
   * definite refusal (`PrintStartError.refused`) ends the job here; anything else (cancel, the hub's limit, the
   * driver's own timeout, a lost connection, shutdown) leaves it `starting` for the tracker, which ends it.
   * A cancel requested by then is sent to the printer as a best effort; the tracker sends it again once the
   * printer is seen printing.
   */
  private async runStart(
    start: (signal: AbortSignal, onSent: () => void) => Promise<void>,
    cancelOnPrinter: () => Promise<void>,
    jobId: string,
  ): Promise<void> {
    const { db, starts, log } = this;
    const controller = new AbortController();
    starts.add(jobId, controller);
    // The hub's limit on one start; the driver (or the agent) obeys the signal.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, starts.limitMs);
    timer.unref?.();
    let sent = false;
    const onSent = (): void => {
      if (sent || this.closing) return;
      sent = true;
      // A failing write must not reach the driver and abort its start; the move after the start retries it.
      try {
        const row = moveJob(db, jobId, ['sending'], 'starting');
        if (row) this.publish(row);
      } catch (err) {
        log.error({ err, jobId }, 'job start bookkeeping failed');
      }
    };
    let error: string | null = null;
    let refused = false;
    try {
      await start(controller.signal, onSent);
    } catch (e) {
      refused = e instanceof PrintStartError && e.refused;
      // After the limit, whatever the driver says ('Cancelled' for its abort) the user reads the start-timeout copy.
      error = timedOut && !refused ? START_TIMEOUT : userMessage(e);
      if (error === null) {
        log.error({ err: e, jobId }, 'print start failed');
        error = START_FAILED;
      }
    } finally {
      clearTimeout(timer);
      starts.remove(jobId);
    }
    if (this.closing) return;
    const cancelRequested = getJob(db, jobId)?.cancelRequested ?? false;
    if (error === null || (sent && !refused)) {
      // The printer took the start, or may still: the tracker follows the job from `starting`.
      if (error !== null) log.info({ jobId }, 'print start unconfirmed; following the printer');
      const row = moveJob(db, jobId, ['sending'], 'starting');
      if (row) this.publish(row);
      if (cancelRequested && getJob(db, jobId)?.status === 'starting') {
        await cancelOnPrinter().catch((err: unknown) => log.warn({ err, jobId }, 'cancel after start failed'));
      }
      return;
    }
    const row = cancelRequested
      ? endJob(db, jobId, ['sending', 'starting'], 'cancelled', { endedAt: Date.now() })
      : endJob(db, jobId, ['sending', 'starting'], 'start_failed', { error, endedAt: Date.now() });
    if (row) this.publish(row);
  }
}
