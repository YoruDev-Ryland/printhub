import type { FastifyInstance } from 'fastify';
import { and, count, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { UserDirectoryEntry, UserSummary } from '@printhub/shared';
import { audit } from '../audit/log.js';
import { requireAdmin, requireUser } from '../auth/guard.js';
import { hashPassword } from '../auth/password.js';
import { newCredentials, parse } from '../auth/routes.js';
import { createSession, setSessionCookie } from '../auth/sessions.js';
import { sessions, users } from '../db/schema.js';
import { HttpError } from '../http-error.js';
import { InviteError, acceptInvite, createInvite, inviteState } from './invites.js';

const createBody = z.object({ makeAdmin: z.boolean().optional() }).default({});
const patchBody = z.object({ isAdmin: z.boolean().optional(), disabled: z.boolean().optional() });

const LAST_ADMIN = 'At least one site admin is required';

function toSummary(u: typeof users.$inferSelect): UserSummary {
  return {
    id: u.id,
    username: u.username,
    isAdmin: u.isAdmin,
    disabled: u.disabledAt !== null,
    createdAt: new Date(u.createdAt).toISOString(),
  };
}

export async function userRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;

  app.post('/api/invites', { preHandler: requireAdmin }, async (req, reply) => {
    const { makeAdmin } = parse(createBody, req.body ?? {});
    const { token, expiresAt } = createInvite(db, req.user!.id, makeAdmin ?? false);
    return reply.code(201).send({
      token,
      path: `/invite/${token}`, // the web app prefixes its own origin; the server may sit behind a TLS proxy
      expiresAt: new Date(expiresAt).toISOString(),
    });
  });

  const gone = (reason: string) => ({ error: `Invite is ${reason}`, reason });

  app.get<{ Params: { token: string } }>('/api/invites/:token', async (req, reply) => {
    const state = inviteState(db, req.params.token);
    if (state !== 'valid') return reply.code(410).send(gone(state));
    return { valid: true };
  });

  app.post<{ Params: { token: string } }>('/api/invites/:token/accept', async (req, reply) => {
    const { username, password } = parse(newCredentials, req.body);
    // Cheap pre-check so bad tokens don't cost an argon2 hash; the transaction re-checks authoritatively.
    const pre = inviteState(db, req.params.token);
    if (pre !== 'valid') return reply.code(410).send(gone(pre));
    const passwordHash = await hashPassword(password);
    try {
      const me = acceptInvite(db, req.params.token, username, passwordHash);
      setSessionCookie(reply, config, createSession(db, me.id).token);
      return reply.code(201).send(me);
    } catch (e) {
      if (e instanceof InviteError) {
        if (e.reason === 'username_taken') throw new HttpError(409, 'Username is already taken');
        return reply.code(410).send(gone(e.reason));
      }
      throw e;
    }
  });

  app.get('/api/users', { preHandler: requireAdmin }, async () =>
    db.select().from(users).orderBy(users.createdAt).all().map(toSummary),
  );

  // Printer owners (not only admins) pick people to grant access to. Enabled users, id + username only.
  app.get('/api/users/directory', { preHandler: requireUser }, async (): Promise<UserDirectoryEntry[]> =>
    db
      .select({ id: users.id, username: users.username })
      .from(users)
      .where(isNull(users.disabledAt))
      .orderBy(users.username)
      .all(),
  );

  app.patch<{ Params: { id: string } }>('/api/users/:id', { preHandler: requireAdmin }, async (req) => {
    const body = parse(patchBody, req.body);
    const actor = req.user!;
    const updated = db.transaction(
      (tx) => {
        const target = tx.select().from(users).where(eq(users.id, req.params.id)).get();
        if (!target) throw new HttpError(404, 'User not found');
        const wasEnabledAdmin = target.isAdmin && target.disabledAt === null;
        const nextAdmin = body.isAdmin ?? target.isAdmin;
        const nextDisabled = body.disabled ?? target.disabledAt !== null;
        const willBeEnabledAdmin = nextAdmin && !nextDisabled;
        if (wasEnabledAdmin && !willBeEnabledAdmin) {
          const n = tx
            .select({ n: count() })
            .from(users)
            .where(and(eq(users.isAdmin, true), isNull(users.disabledAt)))
            .get()?.n ?? 0;
          if (n <= 1) throw new HttpError(409, LAST_ADMIN);
        }
        const set: Partial<typeof users.$inferInsert> = {};
        if (nextAdmin !== target.isAdmin) {
          set.isAdmin = nextAdmin;
          audit(tx, { userId: actor.id, action: nextAdmin ? 'user_admin_granted' : 'user_admin_revoked', detail: { targetUserId: target.id } });
        }
        if (nextDisabled !== (target.disabledAt !== null)) {
          set.disabledAt = nextDisabled ? Date.now() : null;
          if (nextDisabled) tx.delete(sessions).where(eq(sessions.userId, target.id)).run();
          audit(tx, { userId: actor.id, action: nextDisabled ? 'user_disabled' : 'user_enabled', detail: { targetUserId: target.id } });
        }
        if (Object.keys(set).length > 0) tx.update(users).set(set).where(eq(users.id, target.id)).run();
        return tx.select().from(users).where(eq(users.id, target.id)).get()!;
      },
      { behavior: 'immediate' },
    );
    if (updated.disabledAt !== null) app.bus.publish({ type: 'sessionEnded', userId: updated.id });
    return toSummary(updated);
  });
}
