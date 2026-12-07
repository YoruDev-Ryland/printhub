import { eq } from 'drizzle-orm';
import { can, maintenanceState, type MaintenanceTaskView, type PrinterGrant } from '@printhub/shared';
import type { Db } from '../db/client.js';
import { maintenanceTasks, printerGrants, printers, users } from '../db/schema.js';
import { usageFor } from './usage.js';

type Reader = Pick<Db, 'select'>;

const DAY_MS = 86_400_000;

type TaskRow = typeof maintenanceTasks.$inferSelect;

/** A task row with its usage since it was last done. */
export interface TaskState extends TaskRow {
  used: number;
  ratio: number;
  state: MaintenanceTaskView['state'];
}

/** Every task on a printer with its unrounded usage, ratio and state. */
export function printerTaskStates(db: Reader, printerId: string, now: number): TaskState[] {
  const rows = db.select().from(maintenanceTasks).where(eq(maintenanceTasks.printerId, printerId)).all();
  const usageSince = new Map<number, { hours: number; prints: number }>();
  return rows.map((row) => {
    let usage = usageSince.get(row.lastDoneAt);
    if (!usage) usageSince.set(row.lastDoneAt, (usage = usageFor(db, printerId, row.lastDoneAt, now)));
    const used = row.unit === 'hours' ? usage.hours : row.unit === 'prints' ? usage.prints : Math.max(0, now - row.lastDoneAt) / DAY_MS;
    const ratio = used / row.every;
    return { ...row, used, ratio, state: maintenanceState(ratio) };
  });
}

const round = (unit: TaskState['unit'], used: number): number => (unit === 'prints' ? Math.round(used) : Math.round(used * 10) / 10);

/** Tasks on printers the viewer can view, most urgent first. */
export function taskViews(db: Reader, viewerId: string, opts: { printerId?: string } = {}, now = Date.now()): MaintenanceTaskView[] {
  const grants = new Map<string, PrinterGrant>(
    db
      .select({ printerId: printerGrants.printerId, role: printerGrants.role, estop: printerGrants.estop })
      .from(printerGrants)
      .where(eq(printerGrants.userId, viewerId))
      .all()
      .map((g) => [g.printerId, { role: g.role, estop: g.estop }]),
  );
  const names = new Map(db.select({ id: printers.id, name: printers.name }).from(printers).all().map((p) => [p.id, p.name]));
  const people = new Map(db.select({ id: users.id, username: users.username }).from(users).all().map((u) => [u.id, u.username]));

  const views: MaintenanceTaskView[] = [];
  for (const [printerId, grant] of grants) {
    if (opts.printerId !== undefined && printerId !== opts.printerId) continue;
    const printerName = names.get(printerId);
    if (printerName === undefined || !can(grant, 'view')) continue;
    for (const t of printerTaskStates(db, printerId, now)) {
      const by = t.lastDoneBy !== null ? people.get(t.lastDoneBy) : undefined;
      views.push({
        id: t.id,
        printerId,
        printerName,
        name: t.name,
        unit: t.unit,
        every: t.every,
        used: round(t.unit, t.used),
        ratio: t.ratio,
        state: t.state,
        lastDoneAt: t.lastDoneAt,
        lastDoneBy: t.lastDoneBy !== null && by !== undefined ? { id: t.lastDoneBy, username: by } : null,
        canManage: can(grant, 'manage'),
      });
    }
  }
  return views.sort((a, b) => b.ratio - a.ratio || a.printerName.localeCompare(b.printerName) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
