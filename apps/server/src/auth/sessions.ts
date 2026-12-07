import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Me } from '@printhub/shared';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { sessions, users } from '../db/schema.js';

export const SESSION_COOKIE = 'ph_session';
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
/** Sliding expiry is only persisted when the stored expiry is at least this stale. */
const EXTEND_AFTER_MS = 24 * 3600 * 1000;

/**
 * The session cookie's attributes for this request. `Secure` follows PRINTHUB_SECURE_COOKIES; with `auto` it is
 * set exactly when the request arrived over HTTPS (`req.protocol`, which believes X-Forwarded-Proto only from a
 * trusted proxy).
 */
export function sessionCookieOptions(req: FastifyRequest, config: Config) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    secure: config.secureCookies === 'auto' ? req.protocol === 'https' : config.secureCookies,
  };
}

export function setSessionCookie(reply: FastifyReply, config: Config, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, { ...sessionCookieOptions(reply.request, config), maxAge: SESSION_TTL_MS / 1000 });
}

/** Removes the session cookie with the attributes it was set with. */
export function clearSessionCookie(reply: FastifyReply, config: Config): void {
  reply.clearCookie(SESSION_COOKIE, sessionCookieOptions(reply.request, config));
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createSession(db: Db, userId: string, now = Date.now()): { token: string; expiresAt: number } {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = now + SESSION_TTL_MS;
  db.insert(sessions)
    .values({ id: randomUUID(), userId, tokenHash: hashToken(token), expiresAt, createdAt: now })
    .run();
  return { token, expiresAt };
}

export function deleteSession(db: Db, token: string): void {
  db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token))).run();
}

/** Resolves a raw session token to its user, or null if unknown, expired or the user is disabled. */
export async function sessionUserFromToken(db: Db, token: string, now = Date.now()): Promise<Me | null> {
  return (await resolveSession(db, token, now))?.user ?? null;
}

/** Like sessionUserFromToken, but also reports whether the sliding expiry was just extended. */
export async function resolveSession(
  db: Db,
  token: string,
  now = Date.now(),
): Promise<{ user: Me; extended: boolean } | null> {
  if (!token) return null;
  const row = db
    .select({
      sessionId: sessions.id,
      expiresAt: sessions.expiresAt,
      id: users.id,
      username: users.username,
      isAdmin: users.isAdmin,
      disabledAt: users.disabledAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, hashToken(token)))
    .get();
  if (!row) return null;
  if (row.expiresAt <= now) {
    db.delete(sessions).where(eq(sessions.id, row.sessionId)).run();
    return null;
  }
  if (row.disabledAt !== null) return null;
  const newExpiry = now + SESSION_TTL_MS;
  const extended = newExpiry - row.expiresAt >= EXTEND_AFTER_MS;
  if (extended) {
    db.update(sessions).set({ expiresAt: newExpiry }).where(eq(sessions.id, row.sessionId)).run();
  }
  return { user: { id: row.id, username: row.username, isAdmin: row.isAdmin }, extended };
}
