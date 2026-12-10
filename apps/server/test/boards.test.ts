import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { BOARDS_PER_USER, DEFAULT_BOARD_CONFIG, gridFor, widgetFits, type BoardConfig, type BoardWidget } from '@printhub/shared';
import type { Db } from '../src/db/client.js';
import { boards } from '../src/db/schema.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
let app: FastifyInstance;
let db: Db;
afterEach(async () => {
  await app?.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;

async function boot() {
  ({ app, db } = await testApp());
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const alice = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: alice }, payload: {} });
  const bob = cookieOf(await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username: 'bob', password: PASSWORD } }));
  return { alice, bob };
}

const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { cookie }, payload });
const widget = (id: string, x: number, y: number, w: number, h: number, o: Partial<BoardWidget> = {}): BoardWidget => ({ id, kind: 'clock', x, y, w, h, ...o });
const custom = (widgets: BoardWidget[], o: Partial<BoardConfig> = {}): BoardConfig => ({ ...DEFAULT_BOARD_CONFIG, layout: 'custom', widgets, ...o });

describe('wall boards', () => {
  it('a person keeps several boards, in the order they made them, and changes or deletes them', async () => {
    const { alice } = await boot();
    expect((await call(alice, 'GET', '/api/boards')).json()).toEqual([]);
    const a = await call(alice, 'POST', '/api/boards', { name: '  Shop wall ', config: DEFAULT_BOARD_CONFIG });
    expect(a.statusCode).toBe(201);
    expect(a.json()).toMatchObject({ name: 'Shop wall', config: DEFAULT_BOARD_CONFIG });
    const config = custom([widget('w1', 0, 0, 6, 4, { kind: 'camera' }), widget('w2', 6, 0, 2, 1)], { printers: { mode: 'chosen', ids: ['p1'] }, cameraSeconds: 15 });
    const b = (await call(alice, 'POST', '/api/boards', { name: 'Desk', config })).json();
    expect((await call(alice, 'GET', '/api/boards')).json().map((x: { name: string }) => x.name)).toEqual(['Shop wall', 'Desk']);
    const put = await call(alice, 'PUT', `/api/boards/${b.id}`, { name: 'Desk, ultrawide', config: { ...config, cols: 16 } });
    expect(put.json()).toMatchObject({ id: b.id, name: 'Desk, ultrawide', config: { cols: 16, cameraSeconds: 15 } });
    expect((await call(alice, 'DELETE', `/api/boards/${a.json().id}`)).statusCode).toBe(204);
    expect((await call(alice, 'GET', '/api/boards')).json().map((x: { name: string }) => x.name)).toEqual(['Desk, ultrawide']);
  });

  it('a board is its maker’s alone: nobody else lists, changes or deletes it, and it needs signing in', async () => {
    const { alice, bob } = await boot();
    const b = (await call(alice, 'POST', '/api/boards', { name: 'Mine', config: DEFAULT_BOARD_CONFIG })).json();
    expect((await call(bob, 'GET', '/api/boards')).json()).toEqual([]);
    expect((await call(bob, 'PUT', `/api/boards/${b.id}`, { name: 'x', config: DEFAULT_BOARD_CONFIG })).statusCode).toBe(404);
    expect((await call(bob, 'DELETE', `/api/boards/${b.id}`)).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/boards' })).statusCode).toBe(401);
    expect((await call(alice, 'GET', '/api/boards')).json()).toHaveLength(1);
  });

  it('refuses widgets that overlap, leave the grid or share an id, a nameless board, and one too many', async () => {
    const { alice } = await boot();
    const post = (config: object, name = 'x') => call(alice, 'POST', '/api/boards', { name, config });
    expect((await post(custom([widget('a', 0, 0, 4, 4), widget('b', 3, 3, 2, 2)]))).statusCode).toBe(400);
    expect((await post(custom([widget('a', 10, 0, 4, 2)]))).statusCode).toBe(400);
    expect((await post(custom([widget('a', 0, 0, 1, 1), widget('a', 2, 0, 1, 1)]))).statusCode).toBe(400);
    expect((await post(custom([widget('a', 0, 0, 1, 1, { kind: 'nope' as never })]))).statusCode).toBe(400);
    expect((await post({ ...DEFAULT_BOARD_CONFIG, pageSeconds: 0 })).statusCode).toBe(400);
    expect((await post(DEFAULT_BOARD_CONFIG, '   ')).statusCode).toBe(400);
    expect(db.select().from(boards).all()).toEqual([]);
    for (let i = 0; i < BOARDS_PER_USER; i++) expect((await post(DEFAULT_BOARD_CONFIG, `b${i}`)).statusCode).toBe(201);
    expect((await post(DEFAULT_BOARD_CONFIG, 'one more')).statusCode).toBe(409);
  });

  it('a stored board that no longer makes sense opens as the automatic board, and one saved before themes gets the first', async () => {
    const { alice } = await boot();
    const b = (await call(alice, 'POST', '/api/boards', { name: 'Old', config: DEFAULT_BOARD_CONFIG })).json();
    const { theme: _theme, ...before } = custom([widget('w', 0, 0, 2, 2)]);
    db.update(boards).set({ configJson: JSON.stringify(before) }).where(eq(boards.id, b.id)).run();
    expect((await call(alice, 'GET', '/api/boards')).json()[0].config).toMatchObject({ layout: 'custom', theme: 'ruled' });
    db.update(boards).set({ configJson: '{"layout":"sideways"}' }).where(eq(boards.id, b.id)).run();
    expect((await call(alice, 'GET', '/api/boards')).json()[0].config).toEqual(DEFAULT_BOARD_CONFIG);
  });
});

describe('board geometry', () => {
  it('picks a grid from the screen’s shape: six cells on the short side', () => {
    expect(gridFor(1920, 1080)).toEqual({ cols: 12, rows: 6 });
    expect(gridFor(3440, 1440)).toEqual({ cols: 16, rows: 6 });
    expect(gridFor(5120, 1440)).toEqual({ cols: 24, rows: 6 });
    expect(gridFor(1024, 768)).toEqual({ cols: 9, rows: 6 });
    expect(gridFor(1080, 1080)).toEqual({ cols: 7, rows: 6 });
    expect(gridFor(1080, 1920)).toEqual({ cols: 6, rows: 9 });
    expect(gridFor(0, 0)).toEqual({ cols: 12, rows: 6 });
  });

  it('knows when a widget fits', () => {
    const others = [widget('a', 0, 0, 4, 4)];
    expect(widgetFits(widget('b', 4, 0, 2, 2), others, 12, 6)).toBe(true);
    expect(widgetFits(widget('b', 3, 3, 2, 2), others, 12, 6)).toBe(false);
    expect(widgetFits(widget('b', 11, 5, 2, 1), others, 12, 6)).toBe(false);
    // A widget never collides with itself, so moving it within its own footprint is fine.
    expect(widgetFits(widget('a', 1, 1, 4, 4), others, 12, 6)).toBe(true);
  });
});
