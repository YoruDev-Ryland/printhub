import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { JOB_ACTIVE, type JobStatus, type JobView, type PlannedFilament, type PrinterGrant } from '@printhub/shared';
import { getCurrency } from '../costs/prices.js';
import type { Db } from '../db/client.js';
import { jobs, users } from '../db/schema.js';
import { timelapseView } from '../timelapse/policy.js';
import { settle } from './accounting.js';

export type JobRow = typeof jobs.$inferSelect;
type Reader = Pick<Db, 'select'>;

export const BUSY = 'Someone is already starting or running a print on this printer';
/** How long a start failure stays the printer's current job (PrinterSummary.activeJob). */
const START_FAILED_SHOWN_MS = 15 * 60_000;

/** The printer already has an active job (the `jobs_one_active` index). */
export class BusyError extends Error {
  constructor() {
    super(BUSY);
    this.name = 'BusyError';
  }
}

/** Is `code` (e.g. SQLITE_CONSTRAINT_UNIQUE) anywhere in the cause chain? Drizzle wraps driver errors in DrizzleQueryError. */
export function hasSqliteCode(e: unknown, code: string): boolean {
  for (let cur = e, depth = 0; cur instanceof Error && depth < 5; cur = cur.cause, depth++) {
    if ((cur as Error & { code?: unknown }).code === code) return true;
  }
  return false;
}

export const isActive = (s: JobStatus): boolean => (JOB_ACTIVE as readonly JobStatus[]).includes(s);

export function activeJob(db: Reader, printerId: string): JobRow | null {
  return (
    db
      .select()
      .from(jobs)
      .where(and(eq(jobs.printerId, printerId), inArray(jobs.status, [...JOB_ACTIVE])))
      .get() ?? null
  );
}

export function latestJob(db: Reader, printerId: string): JobRow | null {
  return (
    db
      .select()
      .from(jobs)
      .where(eq(jobs.printerId, printerId))
      .orderBy(desc(jobs.createdAt), desc(sql`rowid`))
      .limit(1)
      .get() ?? null
  );
}

export function getJob(db: Reader, id: string): JobRow | null {
  return db.select().from(jobs).where(eq(jobs.id, id)).get() ?? null;
}

/** Inserts a job. Throws BusyError when the printer already has an active one. */
export function createJob(
  db: Pick<Db, 'insert'>,
  input: {
    id?: string;
    printerId: string;
    fileId: string | null;
    fileName: string;
    plate: number;
    userId: string | null;
    status: JobStatus;
    thumbnail: 'png' | 'jpg' | null;
    createdAt?: number;
    startedAt?: number;
    progressPct?: number | null;
    source?: 'printhub' | 'outside';
    /** The plan with prices fixed at start; null = no plan. */
    filamentJson?: PlannedFilament[] | null;
    /** Frames are captured for a timelapse (status `capturing`). */
    timelapse?: boolean;
  },
): JobRow {
  const row: JobRow = {
    id: input.id ?? randomUUID(),
    printerId: input.printerId,
    fileId: input.fileId,
    fileName: input.fileName,
    plate: input.plate,
    userId: input.userId,
    status: input.status,
    error: null,
    cancelRequested: false,
    thumbnail: input.thumbnail,
    createdAt: input.createdAt ?? Date.now(),
    startedAt: input.startedAt ?? null,
    endedAt: null,
    source: input.source ?? 'printhub',
    progressPct: input.progressPct ?? null,
    filamentJson: input.filamentJson ? JSON.stringify(input.filamentJson) : null,
    usedG: null,
    cost: null,
    costPartial: false,
    currency: null,
    timelapse: input.timelapse ?? false,
    timelapseStatus: input.timelapse ? 'capturing' : null,
    timelapseFrames: 0,
    timelapseBytes: null,
    photo: false,
  };
  try {
    db.insert(jobs).values(row).run();
  } catch (e) {
    if (hasSqliteCode(e, 'SQLITE_CONSTRAINT_UNIQUE')) throw new BusyError();
    throw e;
  }
  return row;
}

type StatusPatch = { error?: string; startedAt?: number; endedAt?: number; progressPct?: number };

/** Sets a job's status (and optional fields) unconditionally. Returns the updated row. */
export function setJobStatus(db: Db, id: string, status: JobStatus, patch: StatusPatch = {}): JobRow {
  const row = db
    .update(jobs)
    .set({ status, ...patch })
    .where(eq(jobs.id, id))
    .returning()
    .get();
  if (!row) throw new Error(`No job ${id}`);
  return row;
}

/** Moves a job to `status` only if it is still in one of `from`. Returns the updated row, or null if it had moved on. */
export function moveJob(db: Db, id: string, from: readonly JobStatus[], status: JobStatus, patch: StatusPatch = {}): JobRow | null {
  return (
    db
      .update(jobs)
      .set({ status, ...patch })
      .where(and(eq(jobs.id, id), inArray(jobs.status, [...from])))
      .returning()
      .get() ?? null
  );
}

export type EndedStatus = 'finished' | 'failed' | 'cancelled' | 'start_failed';

/** Parses a job's stored plan; a malformed one counts as no plan. */
function readPlan(json: string | null): PlannedFilament[] | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as PlannedFilament[]) : null;
  } catch {
    return null;
  }
}

/**
 * Ends a job: moves it to `status` only if it is still in one of `from`, and stores what it used and cost, in the
 * install currency as of now. A `progressPct` in the patch is the job's last progress and settles it. `reportedG` is the printer's filament weight for the job, if it reported one.
 * Returns the updated row, or null if it had moved on. Every move into an ended status goes through here.
 */
export function endJob(
  db: Db,
  id: string,
  from: readonly JobStatus[],
  status: EndedStatus,
  patch: StatusPatch,
  accounting: { reportedG: number | null } = { reportedG: null },
): JobRow | null {
  return db.transaction((tx) => {
    const row = tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, id), inArray(jobs.status, [...from])))
      .get();
    if (!row) return null;
    const settled = settle({ status, plan: readPlan(row.filamentJson), progressPct: patch.progressPct ?? row.progressPct, reportedG: accounting.reportedG });
    return (
      tx
        .update(jobs)
        .set({ status, ...patch, ...settled, currency: getCurrency(tx) })
        .where(and(eq(jobs.id, id), inArray(jobs.status, [...from])))
        .returning()
        .get() ?? null
    );
  });
}

/** Stores the job's last seen progress. */
export function setJobProgress(db: Db, id: string, progressPct: number): void {
  db.update(jobs).set({ progressPct }).where(eq(jobs.id, id)).run();
}

export function setCancelRequested(db: Db, id: string, value: boolean): void {
  db.update(jobs).set({ cancelRequested: value }).where(eq(jobs.id, id)).run();
}

export function setJobThumbnail(db: Db, id: string, thumbnail: 'png' | 'jpg'): JobRow | null {
  return db.update(jobs).set({ thumbnail }).where(eq(jobs.id, id)).returning().get() ?? null;
}

/** `viewer` decides `timelapse.canDelete`; without one (events sent to everyone) nobody may delete. */
export function toJobView(db: Reader, row: JobRow, viewer?: { userId: string; grant: PrinterGrant }): JobView {
  const user = row.userId
    ? (db.select({ id: users.id, username: users.username }).from(users).where(eq(users.id, row.userId)).get() ?? null)
    : null;
  return {
    id: row.id,
    printerId: row.printerId,
    status: row.status,
    fileName: row.fileName,
    plate: row.plate,
    user,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    error: row.error,
    hasThumbnail: row.thumbnail !== null,
    hasPhoto: row.photo,
    source: row.source,
    progressPct: row.progressPct,
    usedG: row.usedG,
    cost: row.cost,
    costPartial: row.costPartial,
    currency: row.currency,
    timelapse: timelapseView(row, viewer?.userId ?? null, viewer?.grant ?? null),
  };
}

/** PrinterSummary.activeJob: the latest job while active, or a start failure from the last 15 minutes. */
export function currentJobView(db: Reader, printerId: string, viewer?: { userId: string; grant: PrinterGrant }, now = Date.now()): JobView | null {
  const row = latestJob(db, printerId);
  if (!row) return null;
  const recentFailure = row.status === 'start_failed' && (row.endedAt ?? row.createdAt) > now - START_FAILED_SHOWN_MS;
  return isActive(row.status) || recentFailure ? toJobView(db, row, viewer) : null;
}

const jobsDir = (dataDir: string) => join(dataDir, 'jobs');

export function jobThumbPath(dataDir: string, jobId: string, type: 'png' | 'jpg'): string {
  return join(jobsDir(dataDir), `${jobId}.${type}`);
}

/** The camera photo taken as the job ended. */
export function jobPhotoPath(dataDir: string, jobId: string): string {
  return join(jobsDir(dataDir), `${jobId}.photo.jpg`);
}

export function jobThumbDir(dataDir: string): string {
  return jobsDir(dataDir);
}

/** Removes the thumbnail copies and photos of these jobs; missing files are fine, other failures go to `onError` and the rest carry on. */
export function removeJobThumbs(
  dataDir: string,
  rows: Pick<JobRow, 'id' | 'thumbnail'>[],
  onError: (err: unknown, jobId: string) => void,
): void {
  for (const r of rows) {
    try {
      rmSync(jobPhotoPath(dataDir, r.id), { force: true });
      if (r.thumbnail) rmSync(jobThumbPath(dataDir, r.id, r.thumbnail), { force: true });
    } catch (err) {
      onError(err, r.id);
    }
  }
}
