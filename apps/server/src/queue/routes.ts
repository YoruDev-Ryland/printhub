import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  ApproveBodySchema,
  EnqueueBodySchema,
  can,
  isStateBlock,
  type CheckResult,
  type QueueEntryView,
  type SlicedFileMeta,
} from '@printhub/shared';
import { audit } from '../audit/log.js';
import { requireUser } from '../auth/guard.js';
import { parse } from '../auth/routes.js';
import { files, printers, queueEntries, users } from '../db/schema.js';
import { checkPrint } from '../files/compat.js';
import { thumbPath } from '../files/store.js';
import { HttpError } from '../http-error.js';
import type { Tx } from '../jobs/starter.js';
import { grantFor } from '../printers/access.js';
import type { EntryRow } from './eligibility.js';
import {
  MAX_OPEN_ENTRIES,
  canApprove,
  getEntry,
  moveToFront,
  openEntryCount,
  pendingEntries,
  setEntryStatus,
  upsertApproval,
} from './registry.js';
import { baseEntryView, currentWarnings, entryMeta, listedFor, mayAccess, toEntryView, waitingFor, type ViewCtx } from './view.js';

const WARNINGS_NOT_OWNER = "Only the printer's owner can start a print with warnings";
const NO_COMPATIBLE = 'None of the printers you can use can print this file';
const QUEUE_FULL = `You have ${MAX_OPEN_ENTRIES} prints in the queue. Remove some first`;
const ENTRY_NOT_FOUND = 'Queue entry not found';
const ALREADY_STARTED = 'This print has already started';
const NOT_HELD = 'Only a print that needs attention can be tried again';
const DECLINED = 'This print was declined';
const NO_PLATE = "That plate isn't in this file";
const CHOOSE_PRINTER = 'Choose the printer to approve this print on';

type IdParams = { Params: { id: string } };

const emptyBody = z.object({}).strict();

export async function queueRoutes(app: FastifyInstance): Promise<void> {
  const { db, queue } = app;
  const { dataDir } = app.config;
  const ctx: ViewCtx = { db, queue };

  // Hooks are scoped to this plugin: every queue route needs a signed-in user.
  app.addHook('onRequest', async (req, reply) => {
    await requireUser(req, reply);
  });

  const view = (row: EntryRow, viewerId: string): QueueEntryView => {
    const meta = entryMeta(db, row)?.meta;
    return toEntryView(ctx, row, viewerId, meta ? waitingFor(queue, row, meta) : null);
  };

  /** Every change: clients refetch, and the dispatcher looks again. */
  const changed = (): void => {
    app.bus.publish({ type: 'queueChanged' });
    queue.kick();
  };

  /** The entry, if the caller may see it; anything else is "not found", never "not allowed". */
  const visible = (id: string, userId: string): EntryRow => {
    const row = getEntry(db, id);
    if (!row || !mayAccess(ctx, row, userId)) throw new HttpError(404, ENTRY_NOT_FOUND);
    return row;
  };

  /** Approvers of the entry's own printer; any-printer entries have none. */
  const ownsTarget = (row: EntryRow, userId: string): boolean => row.printerId !== null && canApprove(db, row.printerId, userId);

  /**
   * The entry as the viewer's list shows it, or null when it isn't theirs to see. One entry that can't be described
   * (say its file's metadata no longer reads) must not take the whole list down: it is shown without what it waits
   * for, so its requester can still remove it, or left out when even that fails.
   */
  const listed = (row: EntryRow, viewerId: string, log: FastifyBaseLogger): QueueEntryView | null => {
    try {
      if (!listedFor(ctx, row, viewerId)) return null;
    } catch (err) {
      log.error({ err, entryId: row.id }, 'could not tell who may see a queue entry');
      return null;
    }
    try {
      return view(row, viewerId);
    } catch (err) {
      log.error({ err, entryId: row.id }, 'could not describe a queue entry');
    }
    try {
      return baseEntryView(db, row, viewerId);
    } catch (err) {
      log.error({ err, entryId: row.id }, 'could not list a queue entry');
      return null;
    }
  };

  app.get('/api/queue', async (req): Promise<QueueEntryView[]> => {
    const me = req.user!;
    return pendingEntries(db).flatMap((row) => listed(row, me.id, req.log) ?? []);
  });

  app.post('/api/queue', async (req, reply) => {
    const me = req.user!;
    const body = parse(EnqueueBodySchema, req.body);
    const file = db.select().from(files).where(and(eq(files.id, body.fileId), eq(files.userId, me.id))).get();
    if (!file) throw new HttpError(404, 'File not found');
    const meta = JSON.parse(file.metaJson) as SlicedFileMeta;
    if (!meta.plates.some((p) => p.index === body.plate)) throw new HttpError(400, NO_PLATE);

    // The bed is the queue's to wait for, so the check never asks for a confirmation here.
    const check = (p: typeof printers.$inferSelect, isOwner: boolean, mapping?: (string | null)[]): CheckResult => {
      const snapshot = queue.snapshotOf(p.id);
      return checkPrint({
        meta,
        plate: body.plate,
        printer: { driver: p.driver, model: p.model ?? snapshot.info.model, snapshot },
        mapping,
        isOwner,
        canConfirmBedClear: true,
      });
    };
    // Blocks that only mean "not now" are what the queue waits out.
    const lastingBlock = (r: CheckResult) => r.blocks.find((b) => !isStateBlock(b.code));

    let mappingJson: string | null = null;
    let accepted: string[] = [];
    if (body.printerId !== null) {
      const printerId = body.printerId;
      const printer = db.select().from(printers).where(eq(printers.id, printerId)).get();
      const grant = grantFor(db, printerId, me.id);
      if (!printer || !can(grant, 'print')) throw new HttpError(404, 'Printer not found');
      const isOwner = grant.role === 'owner';
      const result = check(printer, isOwner, body.mapping);
      const block = lastingBlock(result);
      if (block) throw new HttpError(409, block.message);
      const warnings = result.warnings.map((w) => w.message);
      if (warnings.length > 0) {
        if (isOwner) {
          if (!body.acceptWarnings) throw new HttpError(409, warnings[0]!);
          accepted = warnings;
        } else if (!printer.requireApproval) {
          throw new HttpError(409, WARNINGS_NOT_OWNER);
        }
        // Otherwise the approver sees the warnings and decides.
      }
      // Only a Bambu mapping is a choice; an offline printer's slots are unknown, so its check validated nothing.
      if (printer.driver === 'bambu' && body.mapping !== undefined && queue.snapshotOf(printerId).state !== 'offline') {
        mappingJson = JSON.stringify(result.mapping);
      }
    } else {
      // An any-printer entry accepts no warnings, so a printer with one would never start it: it has to suit at
      // least one printer cleanly.
      const usable = db
        .select()
        .from(printers)
        .all()
        .filter((p) => {
          const grant = grantFor(db, p.id, me.id);
          if (!can(grant, 'print')) return false;
          const result = check(p, grant.role === 'owner');
          return !lastingBlock(result) && result.warnings.length === 0;
        });
      if (usable.length === 0) throw new HttpError(409, NO_COMPATIBLE);
    }

    const now = Date.now();
    const row: EntryRow = {
      id: randomUUID(),
      fileId: file.id,
      userId: me.id,
      printerId: body.printerId,
      plate: body.plate,
      mappingJson,
      bedLeveling: body.bedLeveling,
      timelapse: body.timelapse ?? true,
      acceptedWarningsJson: JSON.stringify(accepted),
      status: 'queued',
      reason: null,
      jobId: null,
      position: now,
      createdAt: now,
      updatedAt: now,
    };
    db.transaction(
      (tx) => {
        // Counted inside the write transaction so two requests can't both take the last place.
        if (openEntryCount(tx, me.id) >= MAX_OPEN_ENTRIES) throw new HttpError(409, QUEUE_FULL);
        tx.insert(queueEntries).values(row).run();
        audit(tx, {
          userId: me.id,
          printerId: body.printerId ?? undefined,
          action: 'queue_added',
          detail: { entryId: row.id, fileId: file.id, plate: body.plate, printerId: body.printerId },
        });
      },
      { behavior: 'immediate' },
    );
    changed();
    return reply.code(201).send(view(row, me.id));
  });

  /** Applies a change to an entry and records it, in one transaction. */
  const write = (row: EntryRow, userId: string, action: string, apply: (tx: Tx) => void, detail: object = {}): void => {
    db.transaction((tx) => {
      apply(tx);
      audit(tx, { userId, printerId: row.printerId ?? undefined, action, detail: { entryId: row.id, ...detail } });
    });
    changed();
  };

  app.delete<IdParams>('/api/queue/:id', async (req, reply) => {
    const me = req.user!;
    const row = visible(req.params.id, me.id);
    if (row.userId !== me.id && !ownsTarget(row, me.id)) throw new HttpError(403, 'Not allowed');
    if (row.status === 'started') throw new HttpError(409, ALREADY_STARTED);
    write(row, me.id, 'queue_removed', (tx) => tx.delete(queueEntries).where(eq(queueEntries.id, row.id)).run());
    return reply.code(204).send();
  });

  app.post<IdParams>('/api/queue/:id/approve', async (req, reply) => {
    const me = req.user!;
    const body = parse(ApproveBodySchema, req.body);
    const row = visible(req.params.id, me.id);
    const printerId = row.printerId ?? body.printerId;
    if (printerId === undefined) throw new HttpError(400, CHOOSE_PRINTER);
    if (body.printerId !== undefined && body.printerId !== printerId) throw new HttpError(400, CHOOSE_PRINTER);
    // For an any-printer entry, the printer must be one it could run on.
    const [candidate] = queue.candidatesFor(row, printerId);
    if (!candidate || !canApprove(db, printerId, me.id)) throw new HttpError(403, 'Not allowed');
    if (row.status === 'started') throw new HttpError(409, ALREADY_STARTED);
    if (row.status === 'rejected') throw new HttpError(409, DECLINED);

    const meta = entryMeta(db, row)?.meta;
    const warnings = meta ? currentWarnings(row, meta, candidate) : [];
    // An approval accepts only what the approver saw; anything new since is answered with the warning itself.
    const seen = new Set(body.acceptWarnings);
    const unseen = warnings.find((w) => !seen.has(w));
    if (unseen !== undefined) throw new HttpError(409, unseen);
    write(
      row,
      me.id,
      'queue_approved',
      (tx) => upsertApproval(tx, { entryId: row.id, printerId, userId: me.id, acceptedWarnings: warnings }),
      { printerId },
    );
    return reply.code(204).send();
  });

  app.post<IdParams>('/api/queue/:id/reject', async (req, reply) => {
    const me = req.user!;
    parse(emptyBody, req.body ?? {});
    const row = visible(req.params.id, me.id);
    if (!ownsTarget(row, me.id)) throw new HttpError(403, 'Not allowed');
    if (row.status === 'started') throw new HttpError(409, ALREADY_STARTED);
    const username = db.select({ u: users.username }).from(users).where(eq(users.id, me.id)).get()?.u ?? '';
    write(row, me.id, 'queue_rejected', (tx) => setEntryStatus(tx, row.id, 'rejected', `Declined by ${username}`));
    return reply.code(204).send();
  });

  app.post<IdParams>('/api/queue/:id/retry', async (req, reply) => {
    const me = req.user!;
    parse(emptyBody, req.body ?? {});
    const row = visible(req.params.id, me.id);
    if (row.userId !== me.id && !ownsTarget(row, me.id)) throw new HttpError(403, 'Not allowed');
    if (row.status !== 'held') throw new HttpError(409, NOT_HELD);
    write(row, me.id, 'queue_retried', (tx) => setEntryStatus(tx, row.id, 'queued', null));
    return reply.code(204).send();
  });

  app.post<IdParams>('/api/queue/:id/front', async (req, reply) => {
    const me = req.user!;
    parse(emptyBody, req.body ?? {});
    const row = visible(req.params.id, me.id);
    if (!ownsTarget(row, me.id)) throw new HttpError(403, 'Not allowed');
    if (row.status === 'started') throw new HttpError(409, ALREADY_STARTED);
    if (row.status === 'rejected') throw new HttpError(409, DECLINED);
    write(row, me.id, 'queue_moved_to_front', (tx) => moveToFront(tx, row));
    return reply.code(204).send();
  });

  app.get<IdParams>('/api/queue/:id/thumbnail', async (req, reply) => {
    const me = req.user!;
    const row = getEntry(db, req.params.id);
    if (!row || !listedFor(ctx, row, me.id)) throw new HttpError(404, ENTRY_NOT_FOUND);
    const type = entryMeta(db, row)?.meta.plates.find((p) => p.index === row.plate)?.thumbnail;
    if (!type) throw new HttpError(404, 'No thumbnail');
    const path = thumbPath(dataDir, row.fileId, row.plate, type);
    if (!existsSync(path)) throw new HttpError(404, 'No thumbnail');
    return reply
      .header('cache-control', 'private, max-age=86400')
      .type(type === 'png' ? 'image/png' : 'image/jpeg')
      .send(createReadStream(path));
  });
}
