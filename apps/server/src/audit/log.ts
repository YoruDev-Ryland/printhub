import { randomUUID } from 'node:crypto';
import type { Db } from '../db/client.js';
import { auditLog } from '../db/schema.js';

type Tx = Pick<Db, 'insert'>;

/** Appends an audit row. Synchronous; accepts a transaction so it can commit atomically with the action. */
export function audit(
  db: Tx,
  entry: { userId: string | null; printerId?: string; action: string; detail?: unknown },
): void {
  db.insert(auditLog)
    .values({
      id: randomUUID(),
      at: Date.now(),
      userId: entry.userId,
      printerId: entry.printerId ?? null,
      action: entry.action,
      detailJson: entry.detail === undefined ? null : JSON.stringify(entry.detail),
    })
    .run();
}
