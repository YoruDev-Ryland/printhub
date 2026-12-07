import { and, count, eq, inArray, min, ne } from 'drizzle-orm';
import { can, type JobStatus, type QueueStatus } from '@printhub/shared';
import type { Db } from '../db/client.js';
import { jobs, queueApprovals, queueEntries } from '../db/schema.js';
import { grantFor } from '../printers/access.js';
import type { EntryRow } from './eligibility.js';

type Reader = Pick<Db, 'select'>;

/** Entries a user has waiting or needing attention; started ones no longer count against the limit. */
export const OPEN_STATUSES: QueueStatus[] = ['queued', 'held', 'rejected'];
export const MAX_OPEN_ENTRIES = 50;

export function getEntry(db: Reader, id: string): EntryRow | null {
  return db.select().from(queueEntries).where(eq(queueEntries.id, id)).get() ?? null;
}

/** Every entry not yet started, in queue order. */
export function pendingEntries(db: Reader): EntryRow[] {
  return db.select().from(queueEntries).where(ne(queueEntries.status, 'started')).orderBy(queueEntries.position).all();
}

export function openEntryCount(db: Reader, userId: string): number {
  return (
    db
      .select({ n: count() })
      .from(queueEntries)
      .where(and(eq(queueEntries.userId, userId), inArray(queueEntries.status, OPEN_STATUSES)))
      .get()?.n ?? 0
  );
}

/** Whether the file still waits to be printed (a declined entry does not count). */
export function fileInQueue(db: Reader, fileId: string): boolean {
  return !!db
    .select({ id: queueEntries.id })
    .from(queueEntries)
    .where(and(eq(queueEntries.fileId, fileId), inArray(queueEntries.status, ['queued', 'held'])))
    .get();
}

export function canApprove(db: Reader, printerId: string, userId: string): boolean {
  return can(grantFor(db, printerId, userId), 'approveJobs');
}

/** The approval for (entry, printer), if its approver still holds approveJobs on that printer. */
export function validApproval(db: Reader, entryId: string, printerId: string): typeof queueApprovals.$inferSelect | null {
  const row = db
    .select()
    .from(queueApprovals)
    .where(and(eq(queueApprovals.entryId, entryId), eq(queueApprovals.printerId, printerId)))
    .get();
  if (!row?.userId || !canApprove(db, printerId, row.userId)) return null;
  return row;
}

export function upsertApproval(
  db: Pick<Db, 'insert'>,
  a: { entryId: string; printerId: string; userId: string; acceptedWarnings: string[] },
): void {
  const values = { ...a, acceptedWarningsJson: JSON.stringify(a.acceptedWarnings), at: Date.now() };
  db.insert(queueApprovals)
    .values(values)
    .onConflictDoUpdate({
      target: [queueApprovals.entryId, queueApprovals.printerId],
      set: { userId: values.userId, acceptedWarningsJson: values.acceptedWarningsJson, at: values.at },
    })
    .run();
}

export function setEntryStatus(db: Pick<Db, 'update'>, id: string, status: QueueStatus, reason: string | null): void {
  db.update(queueEntries).set({ status, reason, updatedAt: Date.now() }).where(eq(queueEntries.id, id)).run();
}

/** Moves an entry ahead of every queued entry. */
export function moveToFront(db: Pick<Db, 'select' | 'update'>, entry: EntryRow): void {
  const lowest = db.select({ p: min(queueEntries.position) }).from(queueEntries).where(eq(queueEntries.status, 'queued')).get()?.p;
  const position = Math.min(lowest ?? entry.position, entry.position) - 1;
  db.update(queueEntries).set({ position, updatedAt: Date.now() }).where(eq(queueEntries.id, entry.id)).run();
}

/** Another pass, or a person, changed the entry first: it is no longer queued. */
export class ClaimLostError extends Error {
  constructor() {
    super('The queue entry is no longer waiting');
    this.name = 'ClaimLostError';
  }
}

/**
 * Marks a queued entry as started by `jobId`. Throws ClaimLostError when the entry is gone or no longer queued, so
 * the job-creating transaction rolls back and the entry can never start twice. `jobId` must already exist in the
 * same transaction (the entry references it).
 */
export function claimEntry(db: Pick<Db, 'update'>, entryId: string, jobId: string): void {
  const res = db
    .update(queueEntries)
    .set({ status: 'started', jobId, reason: null, updatedAt: Date.now() })
    .where(and(eq(queueEntries.id, entryId), eq(queueEntries.status, 'queued')))
    .run();
  if (res.changes === 0) throw new ClaimLostError();
}

/** Job statuses after which the entry has done its work (or was called off) and leaves the queue. */
const ENTRY_DONE: readonly JobStatus[] = ['printing', 'paused', 'finished', 'failed', 'cancelled'];

/**
 * Follows a started entry's job: once the print is running, over or cancelled the entry leaves the queue; a failed
 * start puts it back for a person as `held` with the job's error. While the file is still being sent nothing
 * changes. Returns whether an entry changed.
 */
export function settleForJob(db: Pick<Db, 'select' | 'update' | 'delete'>, job: { id: string; status: JobStatus; error: string | null }): boolean {
  const started = and(eq(queueEntries.jobId, job.id), eq(queueEntries.status, 'started'));
  if (ENTRY_DONE.includes(job.status)) {
    return db.delete(queueEntries).where(started).run().changes > 0;
  }
  if (job.status === 'start_failed') {
    return (
      db
        .update(queueEntries)
        .set({ status: 'held', reason: job.error, jobId: null, updatedAt: Date.now() })
        .where(started)
        .run().changes > 0
    );
  }
  return false;
}

/**
 * Brings every started entry in line with its job, for jobs that changed while nothing was listening (a restart).
 * An entry whose job is gone leaves the queue. Returns whether anything changed.
 */
export function settleStartedEntries(db: Pick<Db, 'select' | 'update' | 'delete'>): boolean {
  let changed = false;
  for (const entry of db.select().from(queueEntries).where(eq(queueEntries.status, 'started')).all()) {
    const job = entry.jobId === null ? undefined : db.select().from(jobs).where(eq(jobs.id, entry.jobId)).get();
    if (job) {
      changed = settleForJob(db, job) || changed;
    } else {
      db.delete(queueEntries).where(eq(queueEntries.id, entry.id)).run();
      changed = true;
    }
  }
  return changed;
}
