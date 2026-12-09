import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { can, type AdminPrinterSummary, type PrinterGrant, type PrinterSummary, type UserDirectoryEntry } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';
import { liveAgent } from '../agents/registry.js';
import { audit } from '../audit/log.js';
import type { Db } from '../db/client.js';
import { agents, jobs, printerGrants, printers, users } from '../db/schema.js';
import { HttpError } from '../http-error.js';
import { currentJobView, type JobRow } from '../jobs/registry.js';
import { decryptSecret, encryptSecret, isLegacySecret } from '../secrets/crypto.js';
import { grantFor } from './access.js';

export type Secrets = Record<string, string>;

export function createPrinter(
  db: Db,
  key: Buffer,
  actorId: string,
  input: { name: string; driver: string; config: object; secrets?: Secrets; ownerUserIds: string[]; agentId?: string },
  bus: EventBus,
): { id: string; name: string; driver: string; agentId: string | null } {
  const ownerIds = [...new Set(input.ownerUserIds)];
  const created = db.transaction(
    (tx) => {
      const found = tx.select().from(users).where(inArray(users.id, ownerIds)).all();
      if (found.length !== ownerIds.length || found.some((u) => u.disabledAt !== null)) {
        throw new HttpError(400, 'ownerUserIds must reference existing, enabled users');
      }
      if (input.agentId !== undefined && !liveAgent(tx, input.agentId)) {
        throw new HttpError(400, 'agentId must reference an existing agent');
      }
      const id = randomUUID();
      tx.insert(printers)
        .values({
          id,
          name: input.name,
          driver: input.driver,
          configJson: JSON.stringify(input.config),
          secretsEnc: input.secrets ? encryptSecret(key, JSON.stringify(input.secrets), id) : null,
          createdAt: Date.now(),
          agentId: input.agentId ?? null,
          // Recorded whenever the printer has a camera; its owners can turn it off.
          timelapse: true,
        })
        .run();
      for (const userId of ownerIds) {
        tx.insert(printerGrants).values({ printerId: id, userId, role: 'owner', estop: false }).run();
      }
      audit(tx, {
        userId: actorId,
        printerId: id,
        action: 'printer_created',
        detail: { name: input.name, driver: input.driver, ownerUserIds: ownerIds, agentId: input.agentId ?? null },
      });
      return { id, name: input.name, driver: input.driver, agentId: input.agentId ?? null };
    },
    { behavior: 'immediate' },
  );
  for (const userId of ownerIds) bus.publish({ type: 'grantsChanged', printerId: created.id, userId });
  return created;
}

export type AgentRef = { id: string; name: string };

export function agentRef(db: Pick<Db, 'select'>, agentId: string | null): AgentRef | null {
  if (!agentId) return null;
  return db.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.id, agentId)).get() ?? null;
}

export function listPrintersFor(db: Db, userId: string): PrinterSummary[] {
  const grants = new Map<string, PrinterGrant>(
    db
      .select()
      .from(printerGrants)
      .where(eq(printerGrants.userId, userId))
      .all()
      .map((g) => [g.printerId, { role: g.role, estop: g.estop }]),
  );
  return db
    .select()
    .from(printers)
    .orderBy(printers.createdAt)
    .all()
    .flatMap((p) => {
      const grant = grants.get(p.id) ?? { role: null, estop: false };
      return can(grant, 'view')
        ? [{ id: p.id, name: p.name, driver: p.driver, grant, agent: agentRef(db, p.agentId), timelapse: p.timelapse, activeJob: currentJobView(db, p.id, { userId, grant }) }]
        : [];
    });
}

export function summaryFor(
  db: Db,
  userId: string,
  p: { id: string; name: string; driver: string; agentId?: string | null; timelapse: boolean },
): PrinterSummary {
  const grant = grantFor(db, p.id, userId);
  return {
    id: p.id,
    name: p.name,
    driver: p.driver,
    grant,
    agent: agentRef(db, p.agentId ?? null),
    timelapse: p.timelapse,
    activeJob: currentJobView(db, p.id, { userId, grant }),
  };
}

/** Deletes the printer and, by cascade, its grants and jobs. Returns the deleted jobs' thumbnail info, for cleanup. */
export function deletePrinter(db: Db, actorId: string, printerId: string, bus: EventBus): Pick<JobRow, 'id' | 'thumbnail'>[] {
  const removed = db.transaction(
    (tx) => {
      const row = tx.select().from(printers).where(eq(printers.id, printerId)).get();
      if (!row) throw new HttpError(404, 'Printer not found');
      const jobThumbs = tx.select({ id: jobs.id, thumbnail: jobs.thumbnail }).from(jobs).where(eq(jobs.printerId, printerId)).all();
      tx.delete(printers).where(eq(printers.id, printerId)).run();
      audit(tx, { userId: actorId, printerId, action: 'printer_deleted', detail: { name: row.name } });
      return jobThumbs;
    },
    { behavior: 'immediate' },
  );
  bus.publish({ type: 'printerRemoved', printerId });
  return removed;
}

export function readSecrets(db: Db, key: Buffer, printerId: string): Secrets {
  const row = db.select({ s: printers.secretsEnc }).from(printers).where(eq(printers.id, printerId)).get();
  return row?.s ? (JSON.parse(decryptSecret(key, row.s, printerId)) as Secrets) : {};
}

/** Rewrites every v1 secret blob as v2 (bound to its printer). Returns how many rows changed; idempotent. */
export function upgradeLegacySecrets(db: Db, key: Buffer, onSkip: (printerId: string) => void = () => {}): number {
  return db.transaction((tx) => {
    let n = 0;
    for (const row of tx.select({ id: printers.id, s: printers.secretsEnc }).from(printers).all()) {
      if (!row.s || !isLegacySecret(row.s)) continue;
      let plain: string;
      try {
        plain = decryptSecret(key, row.s, row.id);
      } catch {
        onSkip(row.id); // corrupt blob or wrong key: leave the row alone, it only breaks that printer
        continue;
      }
      tx.update(printers).set({ secretsEnc: encryptSecret(key, plain, row.id) }).where(eq(printers.id, row.id)).run();
      n++;
    }
    return n;
  });
}

/** Replaces the whole record. Audit detail lists key names only, never values. */
export function writeSecrets(db: Db, key: Buffer, actorId: string, printerId: string, secrets: Secrets): void {
  db.transaction((tx) => {
    tx.update(printers)
      .set({ secretsEnc: encryptSecret(key, JSON.stringify(secrets), printerId) })
      .where(eq(printers.id, printerId))
      .run();
    audit(tx, { userId: actorId, printerId, action: 'printer_secrets_changed', detail: { keys: Object.keys(secrets) } });
  });
}

/** Applies a name/config/agent/model/approval/Discord-sharing change and audits the changed field names (never values). Returns the new row. */
export function updatePrinter(
  db: Db,
  actorId: string,
  printerId: string,
  patch: { name?: string; config?: Record<string, unknown>; agentId?: string | null; model?: string | null; requireApproval?: boolean; discordShared?: boolean; timelapse?: boolean },
): typeof printers.$inferSelect {
  return db.transaction(
    (tx) => {
      if (!tx.select({ id: printers.id }).from(printers).where(eq(printers.id, printerId)).get()) {
        throw new HttpError(404, 'Printer not found');
      }
      if (patch.agentId && !liveAgent(tx, patch.agentId)) {
        throw new HttpError(400, 'agentId must reference an existing agent');
      }
      const set: Partial<typeof printers.$inferInsert> = {};
      if (patch.name !== undefined) set.name = patch.name;
      if (patch.config !== undefined) set.configJson = JSON.stringify(patch.config);
      if (patch.agentId !== undefined) set.agentId = patch.agentId;
      if (patch.model !== undefined) set.model = patch.model;
      if (patch.requireApproval !== undefined) set.requireApproval = patch.requireApproval;
      if (patch.discordShared !== undefined) set.discordShared = patch.discordShared;
      if (patch.timelapse !== undefined) set.timelapse = patch.timelapse;
      tx.update(printers).set(set).where(eq(printers.id, printerId)).run();
      audit(tx, {
        userId: actorId,
        printerId,
        action: 'printer_updated',
        detail: { fields: (['name', 'config', 'agentId', 'model', 'requireApproval', 'discordShared', 'timelapse'] as const).filter((f) => patch[f] !== undefined) },
      });
      return tx.select().from(printers).where(eq(printers.id, printerId)).get()!;
    },
    { behavior: 'immediate' },
  );
}

export function listAdminPrinters(db: Db, adminId: string): AdminPrinterSummary[] {
  const owners = new Map<string, UserDirectoryEntry[]>();
  for (const o of db
    .select({ printerId: printerGrants.printerId, id: users.id, username: users.username })
    .from(printerGrants)
    .innerJoin(users, eq(users.id, printerGrants.userId))
    .where(eq(printerGrants.role, 'owner'))
    .orderBy(users.username)
    .all()) {
    const list = owners.get(o.printerId) ?? [];
    list.push({ id: o.id, username: o.username });
    owners.set(o.printerId, list);
  }
  return db
    .select()
    .from(printers)
    .orderBy(printers.createdAt)
    .all()
    .map((p) => ({
      id: p.id,
      name: p.name,
      driver: p.driver,
      agent: agentRef(db, p.agentId),
      owners: owners.get(p.id) ?? [],
      myRole: grantFor(db, p.id, adminId).role,
    }));
}
