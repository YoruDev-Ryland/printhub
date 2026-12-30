import { and, count, eq } from 'drizzle-orm';
import type { Me, Permission, PrinterGrant, Role } from '@printhub/shared';
import { can } from '@printhub/shared';
import type { FastifyRequest } from 'fastify';
import type { EventBus } from '../bus/event-bus.js';
import { requireUser } from '../auth/guard.js';
import type { Db } from '../db/client.js';
import { printerGrants, printers } from '../db/schema.js';
import { HttpError } from '../http-error.js';

type Reader = Pick<Db, 'select'>;

export function grantFor(db: Reader, printerId: string, userId: string): PrinterGrant {
  const row = db
    .select()
    .from(printerGrants)
    .where(and(eq(printerGrants.printerId, printerId), eq(printerGrants.userId, userId)))
    .get();
  return row ? { role: row.role, estop: row.estop } : { role: null, estop: false };
}

/** Whether the user may print on at least one printer (uploading needs it). */
export function canPrintSomewhere(db: Reader, userId: string): boolean {
  return db
    .select({ role: printerGrants.role, estop: printerGrants.estop })
    .from(printerGrants)
    .where(eq(printerGrants.userId, userId))
    .all()
    .some((g) => can(g, 'print'));
}

export function printerExists(db: Reader, printerId: string): boolean {
  return !!db.select({ id: printers.id }).from(printers).where(eq(printers.id, printerId)).get();
}

/** 401 if anonymous, 404 if the caller cannot even view the printer, 403 if they lack `p`. Site admin status grants nothing here. */
export async function requirePrinterPermission(
  req: FastifyRequest,
  printerId: string,
  p: Permission,
): Promise<Me> {
  const me = await requireUser(req);
  const grant = grantFor(req.server.db, printerId, me.id);
  if (!can(grant, 'view')) throw new HttpError(404, 'Printer not found');
  if (!can(grant, p)) throw new HttpError(403, 'Not allowed');
  return me;
}

export const LAST_OWNER = 'A printer needs at least one owner';

/**
 * The single place grants are written. Runs in an immediate transaction so the last-owner check and the
 * write cannot race. `role: null` removes the grant. `onWrite` runs inside the transaction (audit).
 */
export function setGrant(
  db: Db,
  printerId: string,
  userId: string,
  next: { role: Role | null; estop: boolean },
  onWrite: (tx: Pick<Db, 'insert'>) => void,
  bus: EventBus,
): void {
  db.transaction(
    (tx) => {
      const current = grantFor(tx, printerId, userId);
      if (current.role === 'owner' && next.role !== 'owner') {
        const owners =
          tx
            .select({ n: count() })
            .from(printerGrants)
            .where(and(eq(printerGrants.printerId, printerId), eq(printerGrants.role, 'owner')))
            .get()?.n ?? 0;
        if (owners <= 1) throw new HttpError(409, LAST_OWNER);
      }
      if (next.role === null) {
        tx.delete(printerGrants)
          .where(and(eq(printerGrants.printerId, printerId), eq(printerGrants.userId, userId)))
          .run();
      } else {
        tx.insert(printerGrants)
          .values({ printerId, userId, role: next.role, estop: next.estop })
          .onConflictDoUpdate({
            target: [printerGrants.printerId, printerGrants.userId],
            set: { role: next.role, estop: next.estop },
          })
          .run();
      }
      onWrite(tx);
    },
    { behavior: 'immediate' },
  );
  bus.publish({ type: 'grantsChanged', printerId, userId });
}
