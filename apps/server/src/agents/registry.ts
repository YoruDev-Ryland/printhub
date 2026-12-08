import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { and, count, eq, isNull } from 'drizzle-orm';
import { audit } from '../audit/log.js';
import type { Db } from '../db/client.js';
import { agents, printers } from '../db/schema.js';
import { HttpError } from '../http-error.js';

export type AgentRow = typeof agents.$inferSelect;

const KEY_PREFIX = 'pha_';
/** `pha_` + base64url of 32 random bytes (43 chars, no padding). */
const KEY_FORMAT = /^pha_[A-Za-z0-9_-]{43}$/;

export function generateAgentKey(): string {
  return KEY_PREFIX + randomBytes(32).toString('base64url');
}

export function hashAgentKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * The live (not revoked) agent this key belongs to, or null. The lookup is by SHA-256 hash, and the
 * stored hash is compared in constant time as well, so neither the key nor its hash leaks through timing.
 */
export function agentForKey(db: Pick<Db, 'select'>, key: string): AgentRow | null {
  if (!KEY_FORMAT.test(key)) return null;
  const hash = hashAgentKey(key);
  const row = db.select().from(agents).where(eq(agents.keyHash, hash)).get();
  if (!row || row.revokedAt !== null) return null;
  const a = Buffer.from(row.keyHash, 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b) ? row : null;
}

export function liveAgent(db: Pick<Db, 'select'>, agentId: string): AgentRow | null {
  return db.select().from(agents).where(and(eq(agents.id, agentId), isNull(agents.revokedAt))).get() ?? null;
}

export function listLiveAgents(db: Db): (AgentRow & { printerCount: number })[] {
  const counts = new Map(
    db
      .select({ agentId: printers.agentId, n: count() })
      .from(printers)
      .groupBy(printers.agentId)
      .all()
      .map((r) => [r.agentId, r.n]),
  );
  return db
    .select()
    .from(agents)
    .where(isNull(agents.revokedAt))
    .orderBy(agents.name)
    .all()
    .map((a) => ({ ...a, printerCount: counts.get(a.id) ?? 0 }));
}

function nameTaken(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'SQLITE_CONSTRAINT_UNIQUE' && /agents\.name/.test(err.message);
}

/** Creates an agent and returns its key. The key is returned only here; only its hash is stored or audited. */
export function createAgent(db: Db, actorId: string, name: string): { agent: AgentRow; key: string } {
  const key = generateAgentKey();
  const agent: AgentRow = {
    id: randomUUID(),
    name,
    keyHash: hashAgentKey(key),
    createdAt: Date.now(),
    autoUpdate: true,
    lastSeenAt: null,
    lastVersion: null,
    lastPlatform: null,
    revokedAt: null,
  };
  try {
    db.transaction((tx) => {
      tx.insert(agents).values(agent).run();
      audit(tx, { userId: actorId, action: 'agent_created', detail: { agentId: agent.id, name } });
    });
  } catch (err) {
    if (nameTaken(err)) throw new HttpError(409, 'An agent with this name already exists');
    throw err;
  }
  return { agent, key };
}

/** Replaces the agent's key. The old key stops working at once (the caller closes its connection). */
export function rotateAgentKey(db: Db, actorId: string, agentId: string): string {
  const key = generateAgentKey();
  db.transaction(
    (tx) => {
      const row = liveAgent(tx, agentId);
      if (!row) throw new HttpError(404, 'Agent not found');
      tx.update(agents).set({ keyHash: hashAgentKey(key) }).where(eq(agents.id, agentId)).run();
      audit(tx, { userId: actorId, action: 'agent_key_rotated', detail: { agentId, name: row.name } });
    },
    { behavior: 'immediate' },
  );
  return key;
}

/** Revokes (soft-deletes) an agent. 409 while printers are still assigned to it. */
export function revokeAgent(db: Db, actorId: string, agentId: string): void {
  db.transaction(
    (tx) => {
      const row = liveAgent(tx, agentId);
      if (!row) throw new HttpError(404, 'Agent not found');
      const assigned = tx.select({ n: count() }).from(printers).where(eq(printers.agentId, agentId)).get()?.n ?? 0;
      if (assigned > 0) {
        throw new HttpError(409, `Move or delete this agent's printers first (${assigned} assigned)`);
      }
      tx.update(agents).set({ revokedAt: Date.now() }).where(eq(agents.id, agentId)).run();
      audit(tx, { userId: actorId, action: 'agent_deleted', detail: { agentId, name: row.name } });
    },
    { behavior: 'immediate' },
  );
}

export function recordAgentSeen(db: Db, agentId: string, seen: { version?: string; platform?: string }): void {
  db.update(agents)
    .set({
      lastSeenAt: Date.now(),
      ...(seen.version !== undefined ? { lastVersion: seen.version } : {}),
      ...(seen.platform !== undefined ? { lastPlatform: seen.platform } : {}),
    })
    .where(eq(agents.id, agentId))
    .run();
}
