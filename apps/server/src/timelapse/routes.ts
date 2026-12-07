import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, desc, eq, isNotNull, ne, sql } from 'drizzle-orm';
import { can, type TimelapseListEntry } from '@printhub/shared';
import { audit } from '../audit/log.js';
import { requireUser } from '../auth/guard.js';
import { jobs, users } from '../db/schema.js';
import { HttpError } from '../http-error.js';
import { getJob } from '../jobs/registry.js';
import { grantFor, requirePrinterPermission } from '../printers/access.js';
import { posterPath, removeTimelapse, videoPath } from './store.js';
import { timelapseView } from './policy.js';

const NOT_FOUND = 'Timelapse not found';
const NOT_READY = "The timelapse isn't ready yet";
const CACHE = 'private, max-age=86400';

type IdParams = { Params: { id: string } };

/** The print's name without its extension. */
const baseName = (fileName: string): string => {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
};

/** A Content-Disposition value: an ASCII fallback plus the original name, percent-encoded (RFC 5987). */
function downloadDisposition(fileName: string): string {
  const base = baseName(fileName);
  const ascii = base.replace(/[^A-Za-z0-9._ -]/g, '_').trim();
  const safe = /^[_. ]*$/.test(ascii) ? 'timelapse' : ascii;
  const encoded = encodeURIComponent(base.replace(/[\u0000-\u001f\u007f]/g, '_')).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const star = base === '' ? '' : `; filename*=UTF-8''${encoded}-timelapse.mp4`;
  return `attachment; filename="${safe}-timelapse.mp4"${star}`;
}

export async function timelapseRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;
  const { dataDir } = config;
  // Only for reply.sendFile (Range, conditional requests); nothing is served by URL. Every call names its own
  // root; the registered one only has to exist (an in-memory database has no data dir).
  let root = tmpdir();
  if (dataDir !== ':memory:') {
    root = join(dataDir, 'timelapses');
    mkdirSync(root, { recursive: true });
  }
  await app.register(fastifyStatic, { root, serve: false });

  /** The job, when the caller may view its printer; 404 otherwise. */
  async function viewable(req: FastifyRequest<IdParams>, reply: FastifyReply) {
    const me = await requireUser(req, reply);
    const job = getJob(db, req.params.id);
    const grant = job ? grantFor(db, job.printerId, me.id) : null;
    if (!job || !grant || !can(grant, 'view') || job.timelapseStatus === null || job.timelapseStatus === 'none') {
      throw new HttpError(404, NOT_FOUND);
    }
    return { me, job, grant };
  }

  /** Sends one of the job's files from its folder, with Range support. */
  function sendStored(reply: FastifyReply, path: string): FastifyReply {
    if (!existsSync(path)) throw new HttpError(404, NOT_FOUND);
    return reply.header('cache-control', CACHE).sendFile(basename(path), dirname(path), { cacheControl: false });
  }

  app.get<IdParams>('/api/printers/:id/timelapses', async (req) => {
    const me = await requirePrinterPermission(req, req.params.id, 'view');
    const grant = grantFor(db, req.params.id, me.id);
    const rows = db
      .select({ job: jobs, username: users.username })
      .from(jobs)
      .leftJoin(users, eq(users.id, jobs.userId))
      .where(and(eq(jobs.printerId, req.params.id), isNotNull(jobs.timelapseStatus), ne(jobs.timelapseStatus, 'none')))
      .orderBy(desc(sql`coalesce(${jobs.endedAt}, ${jobs.startedAt}, ${jobs.createdAt})`), desc(jobs.id))
      .all();
    const entries: TimelapseListEntry[] = rows.map(({ job, username }) => ({
      jobId: job.id,
      fileName: job.fileName,
      endedAt: job.endedAt,
      durationS: job.startedAt !== null && job.endedAt !== null ? Math.max(0, Math.round((job.endedAt - job.startedAt) / 1000)) : null,
      user: job.userId !== null && username !== null ? { id: job.userId, username } : null,
      timelapse: timelapseView(job, me.id, grant)!,
    }));
    return { entries };
  });

  app.get<IdParams & { Querystring: { download?: string } }>('/api/jobs/:id/timelapse.mp4', async (req, reply) => {
    const { job } = await viewable(req, reply);
    if (job.timelapseStatus !== 'ready') throw new HttpError(409, NOT_READY);
    if (req.query.download === '1') reply.header('content-disposition', downloadDisposition(job.fileName));
    return sendStored(reply, videoPath(dataDir, job.id));
  });

  app.get<IdParams>('/api/jobs/:id/timelapse/poster.jpg', async (req, reply) => {
    const { job } = await viewable(req, reply);
    return sendStored(reply, posterPath(dataDir, job.id));
  });

  app.delete<IdParams>('/api/jobs/:id/timelapse', async (req, reply) => {
    const { me, job, grant } = await viewable(req, reply);
    if (!timelapseView(job, me.id, grant)!.canDelete) throw new HttpError(403, 'Not allowed');
    if (job.timelapseStatus === 'capturing' || job.timelapseStatus === 'rendering') throw new HttpError(409, NOT_READY);
    // Rows first: a timelapse whose files are half gone must never look ready.
    db.transaction((tx) => {
      tx.update(jobs).set({ timelapseStatus: null, timelapseFrames: 0, timelapseBytes: null }).where(eq(jobs.id, job.id)).run();
      audit(tx, { userId: me.id, printerId: job.printerId, action: 'timelapse_deleted', detail: { jobId: job.id } });
    });
    // The row is already cleared; files that can't be removed are only worth a log line.
    await removeTimelapse(dataDir, job.id).catch((err: unknown) =>
      req.log.warn({ error: (err as NodeJS.ErrnoException)?.code ?? 'error', jobId: job.id }, 'could not remove a timelapse'),
    );
    return reply.code(204).send();
  });
}

