import { createReadStream, existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { AGENT_FEATURE_PRINT, PrintRequestBodySchema, can, type JobView, type SlicedFileMeta } from '@printhub/shared';
import { CommandStateError, UnsupportedCommandError, offlineSnapshot } from '@printhub/drivers';
import { RemotePrinter } from '../agents/remote-printer.js';
import { audit } from '../audit/log.js';
import { requireUser } from '../auth/guard.js';
import { parse } from '../auth/routes.js';
import { files, printers } from '../db/schema.js';
import { checkPrint } from '../files/compat.js';
import { HttpError } from '../http-error.js';
import { markBedConfirmed } from '../printers/bed.js';
import { grantFor, requirePrinterPermission } from '../printers/access.js';
import { BUSY, BusyError, activeJob, getJob, jobPhotoPath, jobThumbPath } from './registry.js';
import { wantsTimelapse } from '../timelapse/policy.js';
import { FileGoneError } from './starter.js';

const WARNINGS_NOT_OWNER = "Only the printer's owner can start a print with warnings";
const CANNOT_START = "This printer can't start prints from Printhub";
const BED_NOT_CLEAR = 'Confirm the bed is clear first';
const NO_PLATE = "That plate isn't in this file";
const NEEDS_APPROVAL = "This printer's owner approves prints first. Add it to the queue instead";

type IdParams = { Params: { id: string } };

export async function jobRoutes(app: FastifyInstance): Promise<void> {
  const { db, config, starter } = app;
  const { dataDir } = config;
  app.addHook('onClose', async () => starter.close());

  app.post<IdParams>('/api/printers/:id/print', async (req, reply) => {
    const body = parse(PrintRequestBodySchema, req.body);
    const printerId = req.params.id;
    const me = await requirePrinterPermission(req, printerId, 'print');
    const grant = grantFor(db, printerId, me.id);
    const printer = db.select().from(printers).where(eq(printers.id, printerId)).get();
    if (!printer) throw new HttpError(404, 'Printer not found');
    // A non-owner's print on such a printer goes through the queue, where an owner approves it.
    if (printer.requireApproval && grant.role !== 'owner') throw new HttpError(409, NEEDS_APPROVAL);
    const file = db.select().from(files).where(and(eq(files.id, body.fileId), eq(files.userId, me.id))).get();
    if (!file) throw new HttpError(404, 'File not found');

    const meta = JSON.parse(file.metaJson) as SlicedFileMeta;
    const plate = meta.plates.find((p) => p.index === body.plate);
    if (!plate) throw new HttpError(400, NO_PLATE);

    // The browser's check is never trusted: the whole check runs again here.
    const driver = app.drivers.get(printerId);
    const snapshot = driver?.snapshot() ?? app.drivers.snapshot(printerId) ?? offlineSnapshot(printerId);
    const isOwner = grant.role === 'owner';
    const result = checkPrint({
      meta,
      plate: body.plate,
      printer: { driver: printer.driver, model: printer.model ?? snapshot.info.model, snapshot },
      mapping: body.mapping,
      isOwner,
      canConfirmBedClear: can(grant, 'confirmBedClear'),
    });
    const [block] = result.blocks;
    if (block) throw new HttpError(409, block.message);
    const [warning] = result.warnings;
    if (warning && !(body.acceptWarnings && isOwner)) throw new HttpError(409, isOwner ? warning.message : WARNINGS_NOT_OWNER);

    // An agent that doesn't announce the print feature can't print.
    if (driver instanceof RemotePrinter && driver.agentSupports(AGENT_FEATURE_PRINT) === false) {
      throw new HttpError(409, `Update the Printhub agent on ${driver.agentName} to print from Printhub`);
    }
    if (!driver?.startPrint) throw new HttpError(409, snapshot.capabilities.readOnlyReason ?? CANNOT_START);
    // Cheap early answer so a busy printer gets no bed-clear side effect; the unique index is the real gate.
    if (activeJob(db, printerId)) throw new HttpError(409, BUSY);

    if (result.needsBedClearConfirm) {
      if (!body.confirmBedClear) throw new HttpError(409, BED_NOT_CLEAR);
      try {
        await driver.command({ kind: 'confirmBedClear' });
      } catch (e) {
        if (e instanceof UnsupportedCommandError) throw new HttpError(409, snapshot.capabilities.readOnlyReason ?? CANNOT_START);
        if (e instanceof CommandStateError) throw new HttpError(409, e.message);
        throw e;
      }
      markBedConfirmed(db, printerId);
      audit(db, { userId: me.id, printerId, action: 'printer_command', detail: { kind: 'confirmBedClear' } });
    }

    let job: JobView;
    try {
      job = starter.start(
        {
          printerId,
          file,
          plate,
          mapping: result.mapping,
          bedLeveling: body.bedLeveling,
          timelapse: wantsTimelapse(printer, snapshot.capabilities, body.timelapse),
          userId: me.id,
          source: 'direct',
        },
        driver as typeof driver & { startPrint: NonNullable<typeof driver.startPrint> },
      );
    } catch (e) {
      if (e instanceof BusyError) throw new HttpError(409, e.message);
      if (e instanceof FileGoneError) throw new HttpError(404, e.message);
      throw e;
    }
    return reply.code(202).send(job);
  });

  app.get<IdParams>('/api/jobs/:id/thumbnail', async (req, reply) => {
    const me = await requireUser(req, reply);
    const job = getJob(db, req.params.id);
    if (!job || !can(grantFor(db, job.printerId, me.id), 'view')) throw new HttpError(404, 'Job not found');
    if (!job.thumbnail) throw new HttpError(404, 'No thumbnail');
    const path = jobThumbPath(dataDir, job.id, job.thumbnail);
    if (!existsSync(path)) throw new HttpError(404, 'No thumbnail');
    return reply
      .header('cache-control', 'private, max-age=86400')
      .type(job.thumbnail === 'png' ? 'image/png' : 'image/jpeg')
      .send(createReadStream(path));
  });

  app.get<IdParams & { Querystring: { download?: string } }>('/api/jobs/:id/photo', async (req, reply) => {
    const me = await requireUser(req, reply);
    const job = getJob(db, req.params.id);
    if (!job || !can(grantFor(db, job.printerId, me.id), 'view')) throw new HttpError(404, 'Job not found');
    const path = jobPhotoPath(dataDir, job.id);
    if (!job.photo || !existsSync(path)) throw new HttpError(404, 'No photo');
    if (req.query.download === '1') reply.header('content-disposition', `attachment; filename="print-${job.id.replace(/[^A-Za-z0-9_-]/g, '')}.jpg"`);
    return reply.header('cache-control', 'private, max-age=86400').type('image/jpeg').send(createReadStream(path));
  });
}
