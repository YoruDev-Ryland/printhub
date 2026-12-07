import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, rmSync } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import fastifyMultipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { can, type CheckResult, type FileKind, type FileSummary, type SlicedFileMeta } from '@printhub/shared';
import { offlineSnapshot } from '@printhub/drivers';
import { audit } from '../audit/log.js';
import { requireUser } from '../auth/guard.js';
import { parse } from '../auth/routes.js';
import { files, jobs, printers, queueEntries } from '../db/schema.js';
import { HttpError } from '../http-error.js';
import { canPrintSomewhere, grantFor } from '../printers/access.js';
import { checkPrint } from './compat.js';
import { ParseError, parseSlicedFile } from './parse/index.js';
import { UNSUPPORTED_UPLOAD } from './parse/types.js';
import { fileInQueue } from '../queue/registry.js';
import { removeFile, storeIo, thumbPath } from './store.js';

const MAX_NAME_CHARS = 255;
const OUT_OF_SPACE = 'The Printhub server is out of disk space';
const INCOMPLETE_UPLOAD = 'The upload was incomplete. Try again';
const BEING_SENT = "This file is being sent to a printer. Try again when it's done";
const FILE_IN_QUEUE = 'This file is waiting in the queue. Remove it from the queue first';
const FULL_DISK_CODES = new Set(['ENOSPC', 'EDQUOT', 'SQLITE_FULL']);
const NO_PRINTER_TO_UPLOAD = 'You need permission to print on at least one printer to upload files';
/** What a print start can carry (plate number and filament mapping): larger files could never be printed. */
const MAX_PLATES = 64;
const MAX_FILAMENTS = 64;
const TOO_MANY_PARTS = 'This file has more plates or filaments than Printhub supports (64)';
/** Same accept list as parseSlicedFile, checked before any byte is written. */
const ACCEPTED_NAME = /\.(gcode|gco|g|3mf)$/i;

/** Errors of the request body itself (busboy has no codes; fastify-multipart uses FST_*), as opposed to disk errors. */
const isBrokenBody = (e: NodeJS.ErrnoException) =>
  e.code === undefined || e.code.startsWith('FST_') || e.code.startsWith('ERR_STREAM');

type FileRow = typeof files.$inferSelect;
type IdParams = { Params: { id: string } };

/** Display name: no directories, no control characters, at most 255 characters. */
function displayName(raw: string | undefined): string {
  const base = (raw ?? '').split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return Array.from(clean).slice(0, MAX_NAME_CHARS).join('') || 'upload';
}

const summary = (r: FileRow): FileSummary => ({
  id: r.id,
  name: r.name,
  sizeBytes: r.sizeBytes,
  createdAt: r.createdAt,
  meta: JSON.parse(r.metaJson) as SlicedFileMeta,
});

const checkBody = z
  .object({
    printerId: z.string().min(1).max(64),
    plate: z.number().int().min(1).max(64),
    mapping: z.array(z.string().max(64).nullable()).max(64).optional(),
  })
  .strict();

const thumbQuery = z.object({ plate: z.coerce.number().int().min(1).default(1) });

export async function fileRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;
  const { dataDir } = config;

  // Auth first, so an anonymous client never gets as far as sending a body.
  app.addHook('onRequest', async (req, reply) => {
    await requireUser(req, reply);
  });
  await app.register(fastifyMultipart, {
    limits: { fileSize: config.maxUploadBytes, files: 1, fields: 4, parts: 8 },
  });

  const owned = (id: string, userId: string): FileRow => {
    const row = db.select().from(files).where(and(eq(files.id, id), eq(files.userId, userId))).get();
    if (!row) throw new HttpError(404, 'File not found');
    return row;
  };

  // Only someone who can print somewhere may upload, checked before the body is read.
  const mayUpload = async (req: FastifyRequest): Promise<void> => {
    if (!canPrintSomewhere(db, req.user!.id)) throw new HttpError(403, NO_PRINTER_TO_UPLOAD);
  };

  app.post('/api/files', { onRequest: mayUpload }, async (req, reply) => {
    const user = req.user!;
    const id = randomUUID();
    let temp: string | null = null;
    try {
      const part = await req.file();
      if (!part || part.fieldname !== 'file') throw new HttpError(400, 'Choose a file to upload');
      const name = displayName(part.filename);
      if (!ACCEPTED_NAME.test(name)) throw new HttpError(400, UNSUPPORTED_UPLOAD);

      temp = storeIo.tempPath(dataDir);
      const hash = createHash('sha256');
      let size = 0;
      const tap = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          hash.update(chunk);
          size += chunk.length;
          cb(null, chunk);
        },
      });
      try {
        await pipeline(part.file, tap, storeIo.writeStream(temp));
      } catch (err) {
        // A client that went away is handled below; a body that ends early is the client's problem, not ours.
        if (!(req.raw.destroyed || req.raw.aborted) && isBrokenBody(err as NodeJS.ErrnoException)) {
          throw new HttpError(400, INCOMPLETE_UPLOAD);
        }
        throw err;
      }
      if (part.file.truncated) throw new HttpError(413, `Files can be at most ${config.maxUploadMb} MB`);

      const parsed = await parseSlicedFile(temp, name);
      const { meta } = parsed;
      if (meta.plates.length > MAX_PLATES || meta.plates.some((p) => p.index > MAX_PLATES) || meta.projectFilamentCount > MAX_FILAMENTS) {
        throw new HttpError(400, TOO_MANY_PARTS);
      }
      const kind: FileKind = meta.kind;
      storeIo.install(dataDir, id, kind, temp, parsed.thumbnails);

      const row: FileRow = {
        id,
        userId: user.id,
        name,
        kind,
        sizeBytes: size,
        sha256: hash.digest('hex'),
        metaJson: JSON.stringify(parsed.meta),
        createdAt: Date.now(),
      };
      db.transaction((tx) => {
        tx.insert(files).values(row).run();
        audit(tx, { userId: user.id, action: 'file_uploaded', detail: { fileId: id, sizeBytes: size } });
      });
      return reply.code(201).send(summary(row));
    } catch (err) {
      if (temp) rmSync(temp, { force: true });
      removeFile(dataDir, id);
      // The client went away mid-upload: nothing to report to, nothing to log.
      if (req.raw.destroyed || req.raw.aborted) return reply.code(499).send();
      if (err instanceof ParseError) throw new HttpError(400, err.message);
      if (FULL_DISK_CODES.has((err as NodeJS.ErrnoException).code ?? '')) throw new HttpError(507, OUT_OF_SPACE);
      throw err;
    }
  });

  app.get('/api/files', async (req) => {
    const rows = db.select().from(files).where(eq(files.userId, req.user!.id)).orderBy(desc(files.createdAt)).all();
    return rows.map(summary);
  });

  app.get<IdParams>('/api/files/:id', async (req) => summary(owned(req.params.id, req.user!.id)));

  app.delete<IdParams>('/api/files/:id', async (req, reply) => {
    const row = owned(req.params.id, req.user!.id);
    const sending = db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.fileId, row.id), eq(jobs.status, 'sending'))).get();
    if (sending) throw new HttpError(409, BEING_SENT);
    if (fileInQueue(db, row.id)) throw new HttpError(409, FILE_IN_QUEUE);
    // Declined entries go with the file (the foreign key cascades); the queue changes if there were any.
    const declined = db.select({ id: queueEntries.id }).from(queueEntries).where(eq(queueEntries.fileId, row.id)).get();
    // Directory first: if it can't be removed the row stays and the error surfaces, rather than orphaning the dir.
    removeFile(dataDir, row.id);
    db.transaction((tx) => {
      tx.delete(files).where(eq(files.id, row.id)).run();
      audit(tx, { userId: req.user!.id, action: 'file_deleted', detail: { fileId: row.id } });
    });
    if (declined) app.bus.publish({ type: 'queueChanged' });
    return reply.code(204).send();
  });

  app.post<IdParams>('/api/files/:id/check', async (req): Promise<CheckResult> => {
    const me = req.user!;
    const body = parse(checkBody, req.body);
    const row = owned(req.params.id, me.id);
    // Printing needs 'print'; anything less looks the same as no printer at all.
    const grant = grantFor(db, body.printerId, me.id);
    const printer = db.select().from(printers).where(eq(printers.id, body.printerId)).get();
    if (!printer || !can(grant, 'print')) throw new HttpError(404, 'Printer not found');
    const meta = JSON.parse(row.metaJson) as SlicedFileMeta;
    if (!meta.plates.some((p) => p.index === body.plate)) throw new HttpError(400, `This file has no plate ${body.plate}`);
    // No running driver: the printer is effectively offline.
    const snapshot = app.drivers.get(printer.id)?.snapshot() ?? offlineSnapshot(printer.id);
    const isOwner = grant.role === 'owner';
    const result = checkPrint({
      meta,
      plate: body.plate,
      printer: { driver: printer.driver, model: printer.model ?? snapshot.info.model, snapshot },
      mapping: body.mapping,
      isOwner,
      canConfirmBedClear: can(grant, 'confirmBedClear'),
    });
    // "Print now" is refused for a non-owner on a printer whose owner approves prints; the dialog offers the queue.
    return { ...result, needsApproval: printer.requireApproval && !isOwner };
  });

  app.get<IdParams>('/api/files/:id/thumbnail', async (req, reply) => {
    const row = owned(req.params.id, req.user!.id);
    const { plate } = parse(thumbQuery, req.query);
    const type = (JSON.parse(row.metaJson) as SlicedFileMeta).plates.find((p) => p.index === plate)?.thumbnail;
    if (!type) throw new HttpError(404, 'No thumbnail');
    const path = thumbPath(dataDir, row.id, plate, type);
    if (!existsSync(path)) throw new HttpError(404, 'No thumbnail');
    return reply
      .header('cache-control', 'private, max-age=86400')
      .type(type === 'png' ? 'image/png' : 'image/jpeg')
      .send(createReadStream(path));
  });
}
