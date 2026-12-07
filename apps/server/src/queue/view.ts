import { eq } from 'drizzle-orm';
import { can, type QueueEntryView, type QueueWait, type SlicedFileMeta } from '@printhub/shared';
import type { Db } from '../db/client.js';
import { files, printers, users } from '../db/schema.js';
import { checkPrint } from '../files/compat.js';
import { grantFor } from '../printers/access.js';
import type { QueueDispatcher } from './dispatcher.js';
import { evaluate, parseList, summarizeWaits, type Candidate, type EntryRow } from './eligibility.js';
import { canApprove, validApproval } from './registry.js';

export interface ViewCtx {
  db: Db;
  queue: QueueDispatcher;
}

export function entryMeta(db: Pick<Db, 'select'>, entry: EntryRow): { name: string; meta: SlicedFileMeta } | null {
  const row = db.select({ name: files.name, metaJson: files.metaJson }).from(files).where(eq(files.id, entry.fileId)).get();
  return row ? { name: row.name, meta: JSON.parse(row.metaJson) as SlicedFileMeta } : null;
}

/**
 * The warnings an approver accepts for this entry on the candidate printer, as the printer is now. State blocks
 * and anything else that only says "not now" are the queue's business, not the approver's.
 */
export function currentWarnings(entry: EntryRow, meta: SlicedFileMeta, c: Candidate): string[] {
  const mapping = entry.printerId === null ? undefined : (parseList<(string | null)[] | null>(entry.mappingJson, null) ?? undefined);
  return checkPrint({
    meta,
    plate: entry.plate,
    printer: { driver: c.printer.driver, model: c.printer.model, snapshot: c.snapshot },
    mapping,
    isOwner: true,
    canConfirmBedClear: true,
  }).warnings.map((w) => w.message);
}

/** What a queued entry waits for; null when it is about to start (or about to be held). */
export function waitingFor(queue: QueueDispatcher, entry: EntryRow, meta: SlicedFileMeta): QueueWait | null {
  if (entry.status !== 'queued') return null;
  const verdicts = queue.candidatesFor(entry).map((c) => evaluate(entry, meta, c));
  if (entry.printerId !== null) {
    const [v] = verdicts;
    return v?.kind === 'wait' ? v.wait : null;
  }
  return verdicts.some((v) => v.kind === 'start') ? null : summarizeWaits(verdicts);
}

/**
 * Whether the viewer may see the entry at all (anything else is answered as "not found"). The requester always
 * may; others never see a declined entry. A specific entry shows to everyone who can view its printer; an
 * any-printer entry, while it is queued, to those who can approve on a printer it could run on. Once it is held
 * or started it belongs to no printer, so only its requester sees it.
 */
export function mayAccess(ctx: ViewCtx, entry: EntryRow, viewerId: string): boolean {
  if (entry.userId === viewerId) return true;
  if (entry.status === 'rejected') return false;
  if (entry.printerId !== null) return can(grantFor(ctx.db, entry.printerId, viewerId), 'view');
  return entry.status === 'queued' && approvablePrinters(ctx, entry, viewerId).length > 0;
}

/** Whether the entry belongs in the viewer's queue list: as {@link mayAccess}, without started entries. */
export function listedFor(ctx: ViewCtx, entry: EntryRow, viewerId: string): boolean {
  return entry.status !== 'started' && mayAccess(ctx, entry, viewerId);
}

/** The entry's printers (its target, or its candidates) on which the viewer holds approveJobs. */
function approvablePrinters(ctx: ViewCtx, entry: EntryRow, viewerId: string): Candidate[] {
  return ctx.queue.candidatesFor(entry).filter((c) => canApprove(ctx.db, c.printer.id, viewerId));
}

/**
 * The candidates on which the entry still needs approval: the printer asks for approval, the requester isn't an
 * owner there, and nobody who can still approve has done so.
 */
export function awaitingApproval(db: Db, entry: EntryRow, candidates: Candidate[]): Candidate[] {
  return candidates.filter(
    (c) => c.printer.requireApproval && c.requester.role !== 'owner' && validApproval(db, entry.id, c.printer.id) === null,
  );
}

export function toEntryView(ctx: ViewCtx, row: EntryRow, viewerId: string, waiting: QueueWait | null): QueueEntryView {
  const { db } = ctx;
  const file = entryMeta(db, row);
  const plate = file?.meta.plates.find((p) => p.index === row.plate);
  const user = db.select({ id: users.id, username: users.username }).from(users).where(eq(users.id, row.userId)).get() ?? null;
  const printer =
    row.printerId === null
      ? null
      : (db.select({ id: printers.id, name: printers.name }).from(printers).where(eq(printers.id, row.printerId)).get() ?? null);

  const open = row.status === 'queued' || row.status === 'held';
  const mine = row.userId === viewerId;
  const approver = open ? approvablePrinters(ctx, row, viewerId) : [];
  // Approve is offered where the entry still needs it.
  const approveOn = awaitingApproval(db, row, approver).map((c) => c.printer.id);
  const ownsTarget = row.printerId !== null && approver.length > 0;
  const approvalWarnings = file ? [...new Set(approver.flatMap((c) => currentWarnings(row, file.meta, c)))] : [];

  return {
    id: row.id,
    fileName: file?.name ?? '',
    plate: row.plate,
    estimatedS: plate?.estimatedS ?? null,
    filaments: (plate?.filaments ?? []).map((f) => ({ colorHex: f.colorHex, material: f.material })),
    hasThumbnail: plate?.thumbnail != null,
    user,
    printer,
    status: row.status,
    reason: row.reason,
    waiting,
    createdAt: row.createdAt,
    timelapse: row.timelapse,
    approvalWarnings,
    can: {
      remove: row.status !== 'started' && (mine || ownsTarget),
      approveOn,
      reject: ownsTarget,
      retry: row.status === 'held' && (mine || ownsTarget),
      moveToFront: ownsTarget,
    },
  };
}

/**
 * The entry without anything read from its file's metadata: no estimate, filaments, thumbnail, wait or warnings,
 * and no approval. For an entry whose full view can't be built, so it still shows and can be removed.
 */
export function baseEntryView(db: Db, row: EntryRow, viewerId: string): QueueEntryView {
  const fileName = db.select({ name: files.name }).from(files).where(eq(files.id, row.fileId)).get()?.name ?? '';
  const user = db.select({ id: users.id, username: users.username }).from(users).where(eq(users.id, row.userId)).get() ?? null;
  const printer =
    row.printerId === null
      ? null
      : (db.select({ id: printers.id, name: printers.name }).from(printers).where(eq(printers.id, row.printerId)).get() ?? null);
  const open = row.status === 'queued' || row.status === 'held';
  const mine = row.userId === viewerId;
  const ownsTarget = open && row.printerId !== null && canApprove(db, row.printerId, viewerId);
  return {
    id: row.id,
    fileName,
    plate: row.plate,
    estimatedS: null,
    filaments: [],
    hasThumbnail: false,
    user,
    printer,
    status: row.status,
    reason: row.reason,
    waiting: null,
    createdAt: row.createdAt,
    timelapse: row.timelapse,
    approvalWarnings: [],
    can: {
      remove: row.status !== 'started' && (mine || ownsTarget),
      approveOn: [],
      reject: ownsTarget,
      retry: row.status === 'held' && (mine || ownsTarget),
      moveToFront: ownsTarget,
    },
  };
}
