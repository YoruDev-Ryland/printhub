import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import {
  AssignBodySchema,
  HistoryQuerySchema,
  StatsQuerySchema,
  can,
  type HistoryEntry,
  type HistoryPage,
  type StatsView,
} from '@printhub/shared';
import { audit } from '../audit/log.js';
import { requireUser } from '../auth/guard.js';
import { parse } from '../auth/routes.js';
import { jobs, printers, users } from '../db/schema.js';
import { HttpError } from '../http-error.js';
import { grantFor } from '../printers/access.js';
import { BAD_CURSOR, historyPage, resolveRange, statsFor, toHistoryEntry } from './query.js';

const JOB_NOT_FOUND = 'Print not found';
const NOT_OUTSIDE = 'Only prints started outside Printhub can be assigned';
const ASSIGNEE_NO_ACCESS = "That person can't see this printer";
const BAD_RANGE = 'The start of the range must be before its end';

export async function historyRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  app.get('/api/history', { preHandler: requireUser }, async (req): Promise<HistoryPage> => {
    const q = parse(HistoryQuerySchema, req.query);
    const page = historyPage(db, req.user!.id, q);
    if (!page) throw new HttpError(400, BAD_CURSOR);
    return page;
  });

  app.get('/api/stats', { preHandler: requireUser }, async (req): Promise<StatsView> => {
    const q = parse(StatsQuerySchema, req.query);
    const range = resolveRange(q);
    if (range.from >= range.to) throw new HttpError(400, BAD_RANGE);
    return statsFor(db, req.user!.id, { ...range, printerId: q.printerId });
  });

  app.patch<{ Params: { id: string } }>('/api/jobs/:id', { preHandler: requireUser }, async (req): Promise<HistoryEntry> => {
    const me = req.user!;
    const body = parse(AssignBodySchema, req.body);
    const job = db.select().from(jobs).where(eq(jobs.id, req.params.id)).get();
    const grant = job ? grantFor(db, job.printerId, me.id) : null;
    if (!job || !grant || !can(grant, 'view')) throw new HttpError(404, JOB_NOT_FOUND);
    if (!can(grant, 'manage')) throw new HttpError(403, 'Not allowed');
    if (job.source !== 'outside') throw new HttpError(409, NOT_OUTSIDE);
    if (body.userId !== null) {
      const assignee = db.select({ id: users.id }).from(users).where(eq(users.id, body.userId)).get();
      if (!assignee || !can(grantFor(db, job.printerId, body.userId), 'view')) throw new HttpError(409, ASSIGNEE_NO_ACCESS);
    }
    const row = db.transaction((tx) => {
      const updated = tx.update(jobs).set({ userId: body.userId }).where(eq(jobs.id, job.id)).returning().get();
      audit(tx, { userId: me.id, printerId: job.printerId, action: 'job_assigned', detail: { jobId: job.id, userId: body.userId } });
      return updated;
    });
    const printer = db.select({ name: printers.name }).from(printers).where(and(eq(printers.id, job.printerId))).get();
    return toHistoryEntry(db, row, printer?.name ?? '', true, { userId: me.id, grant });
  });
}
