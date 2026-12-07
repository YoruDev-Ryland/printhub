import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Me } from '@printhub/shared';
import { HttpError } from '../http-error.js';
import { SESSION_COOKIE, resolveSession, setSessionCookie } from './sessions.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: Me | null;
  }
}

/** Fastify preHandler: resolves the session cookie, sets `request.user`, throws 401 otherwise. */
export async function requireUser(req: FastifyRequest, reply?: FastifyReply): Promise<Me> {
  const token = req.cookies[SESSION_COOKIE];
  const session = token ? await resolveSession(req.server.db, token) : null;
  if (!session || !token) throw new HttpError(401, 'Not signed in');
  // Sliding expiry: the cookie's Max-Age is fixed when sent, so re-send it whenever the DB row was extended.
  if (session.extended && reply) setSessionCookie(reply, req.server.config, token);
  req.user = session.user;
  return session.user;
}

/** Fastify preHandler: 401 if anonymous, 403 if signed in but not a site admin. */
export async function requireAdmin(req: FastifyRequest, reply?: FastifyReply): Promise<Me> {
  const user = await requireUser(req, reply);
  if (!user.isAdmin) throw new HttpError(403, 'Admin access required');
  return user;
}
