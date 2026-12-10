import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, asc, eq, sql } from 'drizzle-orm';
import { BOARDS_PER_USER, BoardConfigSchema, BoardInputSchema, DEFAULT_BOARD_CONFIG, type BoardView } from '@printhub/shared';
import { requireUser } from '../auth/guard.js';
import { parse } from '../auth/routes.js';
import { boards } from '../db/schema.js';
import { HttpError } from '../http-error.js';

type IdParams = { Params: { id: string } };
type Row = typeof boards.$inferSelect;

/** A stored board. A config an older version saved that no longer parses falls back to the automatic board. */
function view(r: Row): BoardView {
  let stored: unknown = null;
  try {
    stored = JSON.parse(r.configJson);
  } catch {
    // falls through to the default below
  }
  const config = BoardConfigSchema.safeParse(stored);
  return { id: r.id, name: r.name, config: config.success ? config.data : DEFAULT_BOARD_CONFIG, updatedAt: r.updatedAt };
}

/** Wall boards. Each belongs to the person who made it: nobody else can list, open or change it. */
export async function boardRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;
  app.addHook('onRequest', async (req, reply) => {
    await requireUser(req, reply);
  });

  const mine = (id: string, userId: string): Row => {
    const row = db.select().from(boards).where(and(eq(boards.id, id), eq(boards.userId, userId))).get();
    if (!row) throw new HttpError(404, 'Board not found');
    return row;
  };

  app.get('/api/boards', async (req): Promise<BoardView[]> =>
    db.select().from(boards).where(eq(boards.userId, req.user!.id)).orderBy(asc(boards.createdAt), asc(boards.id)).all().map(view),
  );

  app.post('/api/boards', async (req, reply) => {
    const input = parse(BoardInputSchema, req.body);
    const have = db.select({ n: sql<number>`count(*)` }).from(boards).where(eq(boards.userId, req.user!.id)).get()!.n;
    if (have >= BOARDS_PER_USER) throw new HttpError(409, `You can keep up to ${BOARDS_PER_USER} boards. Delete one first`);
    const now = Date.now();
    const row: Row = { id: randomUUID(), userId: req.user!.id, name: input.name, configJson: JSON.stringify(input.config), createdAt: now, updatedAt: now };
    db.insert(boards).values(row).run();
    return reply.code(201).send(view(row));
  });

  app.put<IdParams>('/api/boards/:id', async (req): Promise<BoardView> => {
    const input = parse(BoardInputSchema, req.body);
    const row = mine(req.params.id, req.user!.id);
    const next: Row = { ...row, name: input.name, configJson: JSON.stringify(input.config), updatedAt: Date.now() };
    db.update(boards).set({ name: next.name, configJson: next.configJson, updatedAt: next.updatedAt }).where(eq(boards.id, row.id)).run();
    return view(next);
  });

  app.delete<IdParams>('/api/boards/:id', async (req, reply) => {
    const row = mine(req.params.id, req.user!.id);
    db.delete(boards).where(eq(boards.id, row.id)).run();
    return reply.code(204).send();
  });
}
