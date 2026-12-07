import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { maintenanceTasks, notificationMarks } from '../db/schema.js';

type Writer = Pick<Db, 'delete'>;

/**
 * Reminder marks for maintenance tasks: `maint:<taskId>:<lastDoneAt>:<due|overdue>`. They are kept for as long
 * as the task's cycle lasts (a task can stay overdue for months), and removed when the task is done or deleted.
 * Prefixes are compared with substr, not LIKE, so nothing in an id acts as a wildcard.
 */
export const MAINT_MARK_PREFIX = 'maint:';

export const taskMarkKey = (taskId: string, lastDoneAt: number, state: 'due' | 'overdue'): string =>
  `${MAINT_MARK_PREFIX}${taskId}:${lastDoneAt}:${state}`;

const startsWith = (prefix: string) => sql`substr(${notificationMarks.key}, 1, ${prefix.length}) = ${prefix}`;

/** True when this mark was already recorded. */
export function hasMark(db: Pick<Db, 'select'>, key: string): boolean {
  return db.select({ key: notificationMarks.key }).from(notificationMarks).where(eq(notificationMarks.key, key)).get() !== undefined;
}

/** Forgets every reminder sent for a task, in any cycle. */
export function forgetTaskMarks(db: Writer, taskId: string): void {
  db.delete(notificationMarks).where(startsWith(`${MAINT_MARK_PREFIX}${taskId}:`)).run();
}

/** Forgets the due and overdue reminders of one cycle, so the task can remind again in it. */
export function forgetCycleMarks(db: Writer, taskId: string, lastDoneAt: number): void {
  db.delete(notificationMarks)
    .where(inArray(notificationMarks.key, [taskMarkKey(taskId, lastDoneAt, 'due'), taskMarkKey(taskId, lastDoneAt, 'overdue')]))
    .run();
}

/** Forgets reminders for tasks that no longer exist (their printer was deleted). */
export function forgetOrphanTaskMarks(db: Writer): void {
  db.delete(notificationMarks)
    .where(
      and(
        startsWith(MAINT_MARK_PREFIX),
        sql`not exists (select 1 from ${maintenanceTasks} where substr(${notificationMarks.key}, 1, length(${maintenanceTasks.id}) + ${MAINT_MARK_PREFIX.length + 1}) = ${MAINT_MARK_PREFIX} || ${maintenanceTasks.id} || ':')`,
      ),
    )
    .run();
}
