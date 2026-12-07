import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { count, eq } from 'drizzle-orm';
import {
  BAD_TASK_NAME,
  badInterval,
  can,
  MAINTENANCE_UNITS,
  MaintenanceTaskBodySchema,
  MAX_TASKS_PER_PRINTER,
  type MaintenanceTaskView,
  type MaintenanceUnit,
} from '@printhub/shared';
import { audit } from '../audit/log.js';
import { requireUser } from '../auth/guard.js';
import { maintenanceTasks } from '../db/schema.js';
import { HttpError } from '../http-error.js';
import { grantFor, requirePrinterPermission } from '../printers/access.js';
import { forgetCycleMarks, forgetTaskMarks } from './marks.js';
import { printerTaskStates, taskViews } from './query.js';

const NOT_FOUND = 'Maintenance task not found';
const TOO_MANY = `A printer can have at most ${MAX_TASKS_PER_PRINTER} maintenance tasks`;
const BAD_UNIT = 'Use hours, prints or days for the unit';

type TaskParams = { Params: { taskId: string } };
type PrinterParams = { Params: { id: string } };

const isUnit = (v: unknown): v is MaintenanceUnit => (MAINTENANCE_UNITS as readonly unknown[]).includes(v);

/** Validates a full task body and returns it with the name trimmed; the first problem becomes a 400. */
function parseTask(input: unknown): { name: string; unit: MaintenanceUnit; every: number } {
  const body = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const r = MaintenanceTaskBodySchema.safeParse(body);
  if (r.success) return { name: r.data.name.trim(), unit: r.data.unit, every: r.data.every };
  const issue = r.error.issues[0]!;
  const field = issue.path[0];
  if (field === 'name') throw new HttpError(400, BAD_TASK_NAME);
  if (field === 'unit') throw new HttpError(400, BAD_UNIT);
  throw new HttpError(400, badInterval(isUnit(body.unit) ? body.unit : 'hours'));
}

export async function maintenanceRoutes(app: FastifyInstance): Promise<void> {
  const { db, bus } = app;

  /** The task's row and the caller's grant; 404 unless the caller can view its printer. */
  async function taskFor(req: { server: FastifyInstance } & Parameters<typeof requireUser>[0], taskId: string) {
    const me = await requireUser(req);
    const task = db.select().from(maintenanceTasks).where(eq(maintenanceTasks.id, taskId)).get();
    const grant = task ? grantFor(db, task.printerId, me.id) : null;
    if (!task || !grant || !can(grant, 'view')) throw new HttpError(404, NOT_FOUND);
    return { me, task, grant };
  }

  async function managedTask(req: Parameters<typeof taskFor>[0], taskId: string) {
    const found = await taskFor(req, taskId);
    if (!can(found.grant, 'manage')) throw new HttpError(403, 'Not allowed');
    return found;
  }

  const viewOf = (userId: string, printerId: string, taskId: string): MaintenanceTaskView =>
    taskViews(db, userId, { printerId }).find((v) => v.id === taskId)!;

  app.get('/api/maintenance', async (req) => {
    const me = await requireUser(req);
    return { tasks: taskViews(db, me.id) };
  });

  app.get<PrinterParams>('/api/printers/:id/maintenance', async (req) => {
    const me = await requirePrinterPermission(req, req.params.id, 'view');
    return { tasks: taskViews(db, me.id, { printerId: req.params.id }) };
  });

  app.post<PrinterParams>('/api/printers/:id/maintenance', async (req, reply) => {
    const me = await requirePrinterPermission(req, req.params.id, 'manage');
    const body = parseTask(req.body);
    const printerId = req.params.id;
    const id = randomUUID();
    const now = Date.now();
    db.transaction(
      (tx) => {
        const n = tx.select({ n: count() }).from(maintenanceTasks).where(eq(maintenanceTasks.printerId, printerId)).get()?.n ?? 0;
        if (n >= MAX_TASKS_PER_PRINTER) throw new HttpError(409, TOO_MANY);
        tx.insert(maintenanceTasks).values({ id, printerId, ...body, lastDoneAt: now, lastDoneBy: null, createdAt: now }).run();
        audit(tx, { userId: me.id, printerId, action: 'maintenance_task_added', detail: { taskId: id, name: body.name } });
      },
      { behavior: 'immediate' },
    );
    bus.publish({ type: 'maintenanceChanged', printerId });
    return reply.code(201).send(viewOf(me.id, printerId, id));
  });

  app.patch<TaskParams>('/api/maintenance/:taskId', async (req) => {
    const { me, task } = await managedTask(req, req.params.taskId);
    const given = typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {};
    const next = parseTask({
      name: 'name' in given ? given.name : task.name,
      unit: 'unit' in given ? given.unit : task.unit,
      every: 'every' in given ? given.every : task.every,
    });
    db.transaction((tx) => {
      tx.update(maintenanceTasks).set(next).where(eq(maintenanceTasks.id, task.id)).run();
      if (next.unit !== task.unit || next.every !== task.every) {
        // A new interval that puts the task back below due lets this cycle remind again at the new threshold.
        // At due or beyond, the reminders already sent stand (a cycle that reached overdue never says due).
        const state = printerTaskStates(tx, task.printerId, Date.now()).find((t) => t.id === task.id)?.state;
        if (state === 'ok' || state === 'soon') forgetCycleMarks(tx, task.id, task.lastDoneAt);
      }
      audit(tx, {
        userId: me.id,
        printerId: task.printerId,
        action: 'maintenance_task_changed',
        detail: { taskId: task.id, name: next.name, unit: next.unit, every: next.every },
      });
    });
    bus.publish({ type: 'maintenanceChanged', printerId: task.printerId });
    return viewOf(me.id, task.printerId, task.id);
  });

  app.delete<TaskParams>('/api/maintenance/:taskId', async (req, reply) => {
    const { me, task } = await managedTask(req, req.params.taskId);
    db.transaction((tx) => {
      tx.delete(maintenanceTasks).where(eq(maintenanceTasks.id, task.id)).run();
      forgetTaskMarks(tx, task.id);
      audit(tx, { userId: me.id, printerId: task.printerId, action: 'maintenance_task_removed', detail: { taskId: task.id, name: task.name } });
    });
    bus.publish({ type: 'maintenanceChanged', printerId: task.printerId });
    return reply.code(204).send();
  });

  app.post<TaskParams>('/api/maintenance/:taskId/done', async (req) => {
    const { me, task } = await managedTask(req, req.params.taskId);
    db.transaction((tx) => {
      tx.update(maintenanceTasks).set({ lastDoneAt: Date.now(), lastDoneBy: me.id }).where(eq(maintenanceTasks.id, task.id)).run();
      forgetTaskMarks(tx, task.id);
      audit(tx, { userId: me.id, printerId: task.printerId, action: 'maintenance_done', detail: { taskId: task.id, name: task.name } });
    });
    bus.publish({ type: 'maintenanceChanged', printerId: task.printerId });
    return viewOf(me.id, task.printerId, task.id);
  });
}
