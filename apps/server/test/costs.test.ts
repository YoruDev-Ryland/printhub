import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db/client.js';
import { auditLog, printerGrants, printers, users } from '../src/db/schema.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
let app: FastifyInstance;
let db: Db;

afterEach(async () => {
  await app?.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;
const idOf = (username: string) => db.select({ id: users.id }).from(users).where(eq(users.username, username)).get()!.id;

async function boot() {
  ({ app, db } = await testApp());
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const alice = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const add = async (username: string) => {
    const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: alice }, payload: {} });
    return cookieOf(await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username, password: PASSWORD } }));
  };
  const bob = await add('bob');
  const carol = await add('carol');
  db.insert(printers).values({ id: 'p1', name: 'P', driver: 'sim', createdAt: 0 }).run();
  db.insert(printerGrants).values({ printerId: 'p1', userId: idOf('bob'), role: 'owner', estop: false }).run();
  db.insert(printerGrants).values({ printerId: 'p1', userId: idOf('carol'), role: 'operator', estop: false }).run();
  return { alice, bob, carol };
}

const put = (cookie: string, url: string, payload: object) => app.inject({ method: 'PUT', url, headers: { cookie }, payload });
const getReq = (cookie: string, url: string) => app.inject({ method: 'GET', url, headers: { cookie } });

describe('install cost settings', () => {
  it('are for site admins only', async () => {
    const { bob } = await boot();
    expect((await getReq(bob, '/api/admin/costs')).statusCode).toBe(403);
    expect((await put(bob, '/api/admin/costs', { currency: 'EUR' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/admin/costs' })).statusCode).toBe(401);
  });

  it('default to USD with no prices, then store normalised materials', async () => {
    const { alice } = await boot();
    expect((await getReq(alice, '/api/admin/costs')).json()).toEqual({ currency: 'USD', prices: {} });
    const res = await put(alice, '/api/admin/costs', { currency: 'EUR', prices: { ' pla ': 20, 'petg-cf': 35.5 } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ currency: 'EUR', prices: { PLA: 20, 'PETG-CF': 35.5 } });
    expect((await getReq(alice, '/api/admin/costs')).json()).toEqual(res.json());
    const row = db.select().from(auditLog).where(eq(auditLog.action, 'cost_settings_changed')).get()!;
    expect(JSON.parse(row.detailJson!)).toEqual({ currency: 'EUR', materials: 2 });
  });

  it('keeps the other part when only one is sent', async () => {
    const { alice } = await boot();
    await put(alice, '/api/admin/costs', { prices: { PLA: 20 } });
    const res = await put(alice, '/api/admin/costs', { currency: 'GBP' });
    expect(res.json()).toEqual({ currency: 'GBP', prices: { PLA: 20 } });
  });

  it('rejects bad currency, material and price', async () => {
    const { alice } = await boot();
    const bad = await put(alice, '/api/admin/costs', { currency: 'usd1' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('Use a three-letter currency code, such as USD or EUR');
    expect((await put(alice, '/api/admin/costs', { currency: 'ZZZ' })).statusCode).toBe(400);
    const m = await put(alice, '/api/admin/costs', { prices: { 'bad/name': 1 } });
    expect(m.json().error).toBe('Material names use letters, numbers, spaces and + - . (up to 20)');
    const p = await put(alice, '/api/admin/costs', { prices: { PLA: 10_001 } });
    expect(p.json().error).toBe('Prices are between 0 and 10000 per kg');
    expect(db.select().from(auditLog).where(eq(auditLog.action, 'cost_settings_changed')).all()).toHaveLength(0);
  });
});

describe('printer prices', () => {
  it('are for the printer’s owner only', async () => {
    const { alice, bob, carol } = await boot();
    expect((await getReq(carol, '/api/printers/p1/prices')).statusCode).toBe(403);
    expect((await put(carol, '/api/printers/p1/prices', { prices: { PLA: 1 } })).statusCode).toBe(403);
    // A site admin with no grant can't even see the printer.
    expect((await getReq(alice, '/api/printers/p1/prices')).statusCode).toBe(404);
    expect((await getReq(bob, '/api/printers/p1/prices')).statusCode).toBe(200);
  });

  it('show install prices next to the overrides, and audit changes', async () => {
    const { alice, bob } = await boot();
    await put(alice, '/api/admin/costs', { currency: 'EUR', prices: { PLA: 20 } });
    const res = await put(bob, '/api/printers/p1/prices', { prices: { 'petg': 30 } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ currency: 'EUR', installPrices: { PLA: 20 }, prices: { PETG: 30 } });
    const row = db.select().from(auditLog).where(eq(auditLog.action, 'printer_prices_changed')).get()!;
    expect(row.printerId).toBe('p1');
    expect(JSON.parse(row.detailJson!)).toEqual({ materials: 1 });
    const cleared = await put(bob, '/api/printers/p1/prices', { prices: {} });
    expect(cleared.json().prices).toEqual({});
  });

  it('reject a bad price', async () => {
    const { bob } = await boot();
    const res = await put(bob, '/api/printers/p1/prices', { prices: { PLA: -1 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Prices are between 0 and 10000 per kg');
  });
});
