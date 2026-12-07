import { asc, count, eq } from 'drizzle-orm';
import type { EventBus } from '../bus/event-bus.js';
import type { Db } from '../db/client.js';
import { meta, printers, users } from '../db/schema.js';
import { createPrinter } from '../printers/registry.js';

const SIMULATORS = [
  { name: 'Creator 5 Pro (sim)', config: { profile: 'creator5pro' } },
  { name: 'Bambu H2C (sim)', config: { profile: 'h2c' } },
  { name: 'Bambu P2S (sim)', config: { profile: 'p2s', failAt: 41 } },
];

/** Creates the three demo printers, owned by `ownerUserId`. Returns their ids. */
export function seedSimulators(db: Db, key: Buffer, ownerUserId: string, bus: EventBus): string[] {
  const ids = SIMULATORS.map(
    (s) =>
      createPrinter(db, key, ownerUserId, { name: s.name, driver: 'sim', config: s.config, ownerUserIds: [ownerUserId] }, bus).id,
  );
  // Seed once ever: deleting the demo printers must not bring them back on the next boot.
  db.insert(meta).values({ key: SEEDED, value: '1' }).onConflictDoNothing().run();
  return ids;
}

const SEEDED = 'sims_seeded';

/** Boot-time seeding: only on the first run (no `sims_seeded` flag), when no printers exist and an admin exists. Owner = first admin. */
export function seedSimulatorsIfEmpty(db: Db, key: Buffer, bus: EventBus): string[] {
  if (db.select().from(meta).where(eq(meta.key, SEEDED)).get()) return [];
  if ((db.select({ n: count() }).from(printers).get()?.n ?? 0) > 0) return [];
  const admin = db.select().from(users).where(eq(users.isAdmin, true)).orderBy(asc(users.createdAt)).get();
  return admin ? seedSimulators(db, key, admin.id, bus) : [];
}
