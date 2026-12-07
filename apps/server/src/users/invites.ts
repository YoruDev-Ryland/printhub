import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Me } from '@printhub/shared';
import { audit } from '../audit/log.js';
import { hashToken } from '../auth/sessions.js';
import type { Db } from '../db/client.js';
import { invites, users } from '../db/schema.js';

export const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

export type InviteState = 'valid' | 'expired' | 'used' | 'unknown';

export class InviteError extends Error {
  constructor(readonly reason: 'expired' | 'used' | 'unknown' | 'username_taken') {
    super(reason);
  }
}

export function createInvite(
  db: Db,
  createdBy: string,
  makeAdmin: boolean,
  now = Date.now(),
): { token: string; expiresAt: number } {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = now + INVITE_TTL_MS;
  db.transaction((tx) => {
    tx.insert(invites)
      .values({ id: randomUUID(), tokenHash: hashToken(token), createdBy, expiresAt, makeAdmin })
      .run();
    audit(tx, { userId: createdBy, action: 'invite_created', detail: { makeAdmin } });
  });
  return { token, expiresAt };
}

function stateOf(row: { expiresAt: number; acceptedAt: number | null } | undefined, now: number): InviteState {
  if (!row) return 'unknown';
  if (row.acceptedAt !== null) return 'used';
  if (row.expiresAt <= now) return 'expired';
  return 'valid';
}

export function inviteState(db: Db, token: string, now = Date.now()): InviteState {
  return stateOf(db.select().from(invites).where(eq(invites.tokenHash, hashToken(token))).get(), now);
}

/**
 * Validates the invite, creates the user and marks the invite accepted in one immediate
 * transaction, so a token cannot be redeemed twice. Throws InviteError otherwise.
 */
export function acceptInvite(
  db: Db,
  token: string,
  username: string,
  passwordHash: string,
  now = Date.now(),
): Me {
  return db.transaction(
    (tx) => {
      const invite = tx.select().from(invites).where(eq(invites.tokenHash, hashToken(token))).get();
      const state = stateOf(invite, now);
      if (state !== 'valid' || !invite) throw new InviteError(state === 'valid' ? 'unknown' : state);
      if (tx.select().from(users).where(eq(users.username, username)).get()) {
        throw new InviteError('username_taken');
      }
      const me: Me = { id: randomUUID(), username, isAdmin: invite.makeAdmin };
      tx.insert(users)
        .values({ id: me.id, username, passwordHash, isAdmin: me.isAdmin, createdAt: now })
        .run();
      tx.update(invites).set({ acceptedBy: me.id, acceptedAt: now }).where(eq(invites.id, invite.id)).run();
      audit(tx, { userId: me.id, action: 'invite_accepted', detail: { inviteId: invite.id, createdBy: invite.createdBy } });
      return me;
    },
    { behavior: 'immediate' },
  );
}
