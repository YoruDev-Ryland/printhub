import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { count, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Me } from '@printhub/shared';
import { seedSimulators } from '../core/seed-simulators.js';
import { users } from '../db/schema.js';
import { HttpError } from '../http-error.js';
import { requireUser } from './guard.js';
import { hashPassword, verifyAgainstDummy, verifyPassword } from './password.js';
import {
  SESSION_COOKIE,
  clearSessionCookie,
  createSession,
  deleteSession,
  hashToken,
  sessionUserFromToken,
  setSessionCookie,
} from './sessions.js';
import { throttleMessage } from './throttle.js';

const credentials = z.object({
  username: z.string().trim().min(1, 'username is required').max(64),
  password: z.string().max(256),
});
export const newCredentials = credentials.extend({
  password: z.string().min(10, 'password must be at least 10 characters').max(256),
});

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) {
    throw new HttpError(400, r.error.issues.map((i) => i.message).join('; '));
  }
  return r.data;
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const { db, config } = app;

  function startSession(reply: FastifyReply, userId: string): void {
    const { token } = createSession(db, userId);
    setSessionCookie(reply, config, token);
  }

  const userCount = () => db.select({ n: count() }).from(users).get()?.n ?? 0;

  app.get('/api/setup', async () => ({ needed: userCount() === 0 }));

  app.post('/api/setup', async (req, reply) => {
    const { username, password } = parse(newCredentials, req.body);
    const taken = () => new HttpError(409, 'Setup has already been completed');
    if (userCount() > 0) throw taken();

    const passwordHash = await hashPassword(password);
    const me: Me = { id: randomUUID(), username, isAdmin: true };
    // Check and insert in one immediate transaction so concurrent setups cannot both win.
    db.transaction(
      (tx) => {
        if ((tx.select({ n: count() }).from(users).get()?.n ?? 0) > 0) throw taken();
        tx.insert(users)
          .values({ id: me.id, username, passwordHash, isAdmin: true, createdAt: Date.now() })
          .run();
      },
      { behavior: 'immediate' },
    );
    if (config.simulators) {
      // First run gets the demo printers, owned by the first admin.
      for (const id of seedSimulators(db, config.secretKey, me.id, app.bus)) void app.drivers.reload(id);
    }
    return reply.code(201).send(me);
  });

  app.post('/api/auth/login', async (req, reply) => {
    const { username, password } = parse(credentials, req.body);
    // Checked (and counted) before any password work: a refused attempt costs no hashing.
    // req.ip can be missing if the connection is already gone; such requests share one key
    const ip = req.ip ?? 'unknown';
    const refused = app.loginThrottle.begin(ip, username);
    if (refused) {
      req.log.warn({ ip }, 'sign-in refused: too many failed attempts');
      return reply
        .code(429)
        .header('retry-after', String(Math.max(1, Math.ceil(refused.retryAfterMs / 1000))))
        .send({ error: throttleMessage(refused.retryAfterMs) });
    }
    const invalid = new HttpError(401, 'Invalid username or password');
    const user = db.select().from(users).where(eq(users.username, username)).get();
    if (!user) {
      await verifyAgainstDummy(password);
      throw invalid;
    }
    const ok = await verifyPassword(user.passwordHash, password);
    if (!ok || user.disabledAt !== null) throw invalid;
    app.loginThrottle.succeeded(ip, username);
    startSession(reply, user.id);
    const me: Me = { id: user.id, username: user.username, isAdmin: user.isAdmin };
    return me;
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      const me = await sessionUserFromToken(db, token);
      deleteSession(db, token);
      if (me) app.bus.publish({ type: 'sessionEnded', userId: me.id, tokenHash: hashToken(token) });
    }
    clearSessionCookie(reply, config);
    return reply.code(204).send();
  });

  app.get('/api/me', { preHandler: requireUser }, async (req) => req.user);
}
