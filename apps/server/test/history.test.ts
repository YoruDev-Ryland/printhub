import { afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { HistoryPage, StatsView } from '@printhub/shared';
import type { Db } from '../src/db/client.js';
import { auditLog, jobs, printerGrants, printers, users } from '../src/db/schema.js';
import { setCostSettings } from '../src/costs/prices.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
const DAY = 86_400_000;

let app: FastifyInstance;
let db: Db;
let seq = 0;

afterEach(async () => {
  await app?.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;
const idOf = (username: string) => db.select({ id: users.id }).from(users).where(eq(users.username, username)).get()!.id;

/** alice (admin), bob, carol, dan. */
async function boot() {
  ({ app, db } = await testApp());
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const alice = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const add = async (username: string) => {
    const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: alice }, payload: {} });
    return cookieOf(await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username, password: PASSWORD } }));
  };
  return { alice, bob: await add('bob'), carol: await add('carol'), dan: await add('dan') };
}

function printer(name: string, grants: Record<string, 'viewer' | 'operator' | 'owner'>): string {
  const id = `p-${name}`;
  db.insert(printers).values({ id, name, driver: 'sim', createdAt: 0 }).run();
  for (const [u, role] of Object.entries(grants)) db.insert(printerGrants).values({ printerId: id, userId: idOf(u), role, estop: false }).run();
  return id;
}

type JobOver = Partial<typeof jobs.$inferInsert>;
function job(printerId: string, over: JobOver = {}): string {
  const id = over.id ?? `j-${String(++seq).padStart(4, '0')}`;
  db.insert(jobs)
    .values({
      id,
      printerId,
      fileName: 'cube.gcode',
      plate: 1,
      status: 'finished',
      createdAt: 0,
      startedAt: 1000,
      endedAt: 2000,
      ...over,
    })
    .run();
  return id;
}

const get = async <T>(cookie: string, url: string): Promise<T> => {
  const res = await app.inject({ method: 'GET', url, headers: { cookie } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as T;
};

describe('GET /api/history', () => {
  it('shows a job\'s timelapse, deletable by the printer owner and the job\'s user only', async () => {
    const { alice, bob, carol } = await boot();
    const p = printer('T', { alice: 'owner', bob: 'operator', carol: 'operator' });
    job(p, { id: 'with', userId: idOf('bob'), timelapseStatus: 'ready', timelapseFrames: 9, timelapseBytes: 500 });
    job(p, { id: 'without', userId: idOf('bob') });
    const entry = async (cookie: string, id: string) =>
      (await get<HistoryPage>(cookie, '/api/history')).entries.find((e) => e.id === id)!;
    expect((await entry(bob, 'with')).timelapse).toEqual({ status: 'ready', frames: 9, bytes: 500, canDelete: true });
    expect((await entry(alice, 'with')).timelapse!.canDelete).toBe(true);
    expect((await entry(carol, 'with')).timelapse!.canDelete).toBe(false);
    expect((await entry(bob, 'without')).timelapse).toBeNull();
  });

  it('pages across 120 jobs in a stable order', async () => {
    const { bob } = await boot();
    const p = printer('A', { bob: 'viewer' });
    // Pairs share an end time, so the tie-break matters.
    for (let i = 0; i < 120; i++) job(p, { id: `j${String(i).padStart(3, '0')}`, endedAt: 10_000 + Math.floor(i / 2) });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: HistoryPage = await get(bob, `/api/history${cursor ? `?cursor=${cursor}` : ''}`);
      seen.push(...page.entries.map((e) => e.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    const ends = seen.map((id) => db.select().from(jobs).where(eq(jobs.id, id)).get()!.endedAt!);
    expect(ends).toEqual([...ends].sort((a, b) => b - a));
    expect(seen.slice(0, 2)).toEqual(['j119', 'j118']);
  });

  it('rejects a bad cursor and an oversized limit', async () => {
    const { bob } = await boot();
    const res = await app.inject({ method: 'GET', url: '/api/history?cursor=nonsense', headers: { cookie: bob } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Bad cursor');
    expect((await app.inject({ method: 'GET', url: '/api/history?limit=101', headers: { cookie: bob } })).statusCode).toBe(400);
  });

  it('needs a signed-in user and leaves out active jobs', async () => {
    const { bob } = await boot();
    const p = printer('A', { bob: 'viewer' });
    job(p, { status: 'printing', endedAt: null });
    job(p, { id: 'done' });
    expect((await app.inject({ method: 'GET', url: '/api/history' })).statusCode).toBe(401);
    expect((await get<HistoryPage>(bob, '/api/history')).entries.map((e) => e.id)).toEqual(['done']);
  });

  it('filters by printer, user, none, outcome and range', async () => {
    const { bob } = await boot();
    const a = printer('A', { bob: 'viewer' });
    const b = printer('B', { bob: 'viewer' });
    job(a, { id: 'a-bob', userId: idOf('bob'), endedAt: 1000 });
    job(a, { id: 'a-none', userId: null, source: 'outside', endedAt: 2000 });
    job(b, { id: 'b-fail', userId: idOf('carol'), status: 'failed', endedAt: 3000 });
    job(b, { id: 'b-sf', status: 'start_failed', endedAt: 4000 });
    const ids = async (q: string) => (await get<HistoryPage>(bob, `/api/history?${q}`)).entries.map((e) => e.id);
    expect(await ids(`printerId=${a}`)).toEqual(['a-none', 'a-bob']);
    expect(await ids(`userId=${idOf('bob')}`)).toEqual(['a-bob']);
    expect(await ids('userId=none')).toEqual(['b-sf', 'a-none']);
    expect(await ids('outcome=failed')).toEqual(['b-fail']);
    expect(await ids('outcome=start_failed')).toEqual(['b-sf']);
    expect(await ids('from=2000&to=4000')).toEqual(['b-fail', 'a-none']);
  });

  it('history only shows viewable printers', async () => {
    const { bob } = await boot();
    const p = printer('A', { bob: 'viewer' });
    job(p, { id: 'x' });
    expect((await get<HistoryPage>(bob, '/api/history')).entries).toHaveLength(1);
    db.delete(printerGrants).where(and(eq(printerGrants.printerId, p), eq(printerGrants.userId, idOf('bob')))).run();
    expect((await get<HistoryPage>(bob, '/api/history')).entries).toEqual([]);
    expect(await get<HistoryPage>(bob, `/api/history?printerId=${p}`)).toEqual({ entries: [], nextCursor: null });
    expect(await get<HistoryPage>(bob, `/api/history?printerId=nope`)).toEqual({ entries: [], nextCursor: null });
  });

  it('a userId filter shows nothing once the grant is removed', async () => {
    const { bob } = await boot();
    const p = printer('A', { bob: 'viewer' });
    job(p, { userId: idOf('carol') });
    expect((await get<HistoryPage>(bob, `/api/history?userId=${idOf('carol')}`)).entries).toHaveLength(1);
    db.delete(printerGrants).where(eq(printerGrants.printerId, p)).run();
    expect((await get<HistoryPage>(bob, `/api/history?userId=${idOf('carol')}`)).entries).toEqual([]);
    expect((await get<HistoryPage>(bob, '/api/history?userId=none')).entries).toEqual([]);
  });

  it('finds prints by a case-insensitive part of the file name', async () => {
    const { bob } = await boot();
    const p = printer('A', { bob: 'viewer' });
    job(p, { id: 'benchy', fileName: '3DBenchy.gcode.3mf', endedAt: 3000 });
    job(p, { id: 'bench', fileName: 'Garden bench leg.3mf', endedAt: 2000 });
    job(p, { id: 'cube', fileName: 'cube.gcode', endedAt: 1000 });
    const ids = async (q: string) => (await get<HistoryPage>(bob, `/api/history?q=${encodeURIComponent(q)}`)).entries.map((e) => e.id);
    expect(await ids('BENCH')).toEqual(['benchy', 'bench']);
    expect(await ids('benchy')).toEqual(['benchy']);
    expect(await ids('  cube  ')).toEqual(['cube']);
    expect(await ids('nothing like it')).toEqual([]);
    expect(await ids('   ')).toEqual(['benchy', 'bench', 'cube']);
  });

  it('matches % and _ in a search literally', async () => {
    const { bob } = await boot();
    const p = printer('A', { bob: 'viewer' });
    job(p, { id: 'pct', fileName: '100% infill.3mf', endedAt: 4000 });
    job(p, { id: 'plain', fileName: '100 infill.3mf', endedAt: 3000 });
    job(p, { id: 'under', fileName: 'top_plate.3mf', endedAt: 2000 });
    job(p, { id: 'other', fileName: 'topxplate.3mf', endedAt: 1000 });
    job(p, { id: 'slash', fileName: 'a\\b.3mf', endedAt: 500 });
    const ids = async (q: string) => (await get<HistoryPage>(bob, `/api/history?q=${encodeURIComponent(q)}`)).entries.map((e) => e.id);
    expect(await ids('100%')).toEqual(['pct']);
    expect(await ids('%')).toEqual(['pct']);
    expect(await ids('p_p')).toEqual(['under']);
    expect(await ids('top_')).toEqual(['under']);
    expect(await ids('_')).toEqual(['under']);
    expect(await ids('\\')).toEqual(['slash']);
  });

  it("a search never finds prints on printers you can't see", async () => {
    const { bob } = await boot();
    const mine = printer('Mine', { bob: 'viewer' });
    const other = printer('Other', { carol: 'owner' });
    job(mine, { id: 'mine', fileName: 'benchy.3mf' });
    job(other, { id: 'theirs', fileName: 'benchy.3mf' });
    expect((await get<HistoryPage>(bob, '/api/history?q=benchy')).entries.map((e) => e.id)).toEqual(['mine']);
    expect((await get<HistoryPage>(bob, `/api/history?q=benchy&printerId=${other}`)).entries).toEqual([]);
  });

  it('combines a search with the other filters and pages through it', async () => {
    const { bob } = await boot();
    const a = printer('A', { bob: 'viewer' });
    const b = printer('B', { bob: 'viewer' });
    for (let i = 0; i < 7; i++) job(a, { id: `a${i}`, fileName: `Benchy ${i}.3mf`, endedAt: 10_000 + Math.floor(i / 2) });
    job(a, { id: 'a-cube', fileName: 'cube.3mf', endedAt: 20_000 });
    job(a, { id: 'a-fail', fileName: 'benchy-failed.3mf', status: 'failed', endedAt: 20_001 });
    job(b, { id: 'b-benchy', fileName: 'benchy.3mf', endedAt: 20_002 });
    const ids = async (q: string) => (await get<HistoryPage>(bob, `/api/history?${q}`)).entries.map((e) => e.id);
    expect(await ids(`q=benchy&printerId=${b}`)).toEqual(['b-benchy']);
    expect(await ids('q=benchy&outcome=failed')).toEqual(['a-fail']);
    expect(await ids('q=benchy&from=20000&to=20002')).toEqual(['a-fail']);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: HistoryPage = await get(bob, `/api/history?q=benchy&printerId=${a}&outcome=finished&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...page.entries.map((e) => e.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(['a6', 'a5', 'a4', 'a3', 'a2', 'a1', 'a0']);
  });

  it('rejects a search over 100 characters', async () => {
    const { bob } = await boot();
    expect((await app.inject({ method: 'GET', url: `/api/history?q=${'x'.repeat(100)}`, headers: { cookie: bob } })).statusCode).toBe(200);
    const res = await app.inject({ method: 'GET', url: `/api/history?q=${'x'.repeat(101)}`, headers: { cookie: bob } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Use at most 100 characters in a search');
  });

  it('describes an entry: printer, duration, filaments, canAssign', async () => {
    const { bob, alice } = await boot();
    const p = printer('A', { alice: 'owner', bob: 'operator' });
    job(p, {
      id: 'out',
      source: 'outside',
      startedAt: 1000,
      endedAt: 61_000,
      filamentJson: JSON.stringify([{ material: 'PLA', colorHex: '#ff0000', grams: 5, pricePerKg: 20 }]),
    });
    const mine = (await get<HistoryPage>(alice, '/api/history')).entries[0]!;
    expect(mine).toMatchObject({ printer: { id: p, name: 'A' }, durationS: 60, canAssign: true, filaments: [{ material: 'PLA', colorHex: '#ff0000' }] });
    expect(mine).not.toHaveProperty('fileId');
    expect((await get<HistoryPage>(bob, '/api/history')).entries[0]!.canAssign).toBe(false);
  });
});

describe('GET /api/stats', () => {
  const at = (day: number, hour = 10) => new Date(2026, 5, day, hour).getTime();

  it('adds up a fixed fixture', async () => {
    const { bob } = await boot();
    const a = printer('A', { bob: 'viewer' });
    const b = printer('B', { bob: 'viewer' });
    const base = { startedAt: at(2, 8) };
    job(a, { ...base, userId: idOf('bob'), endedAt: at(2, 9), usedG: 10, cost: 0.5, currency: 'USD' });
    job(a, { ...base, userId: idOf('bob'), endedAt: at(2, 10), usedG: 20.25, cost: 1.25, currency: 'USD' });
    job(a, { ...base, userId: idOf('carol'), status: 'failed', endedAt: at(4), usedG: 5, cost: null });
    job(b, { ...base, userId: idOf('carol'), status: 'cancelled', endedAt: at(4), usedG: 1 });
    job(b, { ...base, status: 'start_failed', endedAt: at(4), usedG: 0 });
    job(b, { ...base, source: 'outside', userId: null, endedAt: at(5), usedG: 4, cost: null });
    const s = await get<StatsView>(bob, `/api/stats?from=${at(1, 0)}&to=${at(30, 0)}`);
    expect(s.currency).toBe('USD');
    expect(s.totals).toMatchObject({ id: null, prints: 5, finished: 3, failed: 1, cancelled: 1, grams: 40.3, cost: 1.75 });
    expect(s.totals.successRate).toBeCloseTo(3 / 5);
    expect(s.byUser.map((g) => [g.name, g.prints, g.cost])).toEqual([
      ['bob', 2, 1.75],
      ['carol', 2, null],
      ['', 1, null],
    ]);
    expect(s.byUser[2]!.id).toBeNull();
    expect(s.byPrinter.map((g) => [g.name, g.prints])).toEqual([
      ['A', 3],
      ['B', 2],
    ]);
  });

  it('computes print time and a null rate with no prints', async () => {
    const { bob } = await boot();
    const a = printer('A', { bob: 'viewer' });
    job(a, { startedAt: 0, endedAt: 3_600_000 });
    const s = await get<StatsView>(bob, `/api/stats?from=0&to=${DAY}`);
    expect(s.totals.printS).toBe(3600);
    const empty = await get<StatsView>(bob, `/api/stats?from=${DAY * 5}&to=${DAY * 6}`);
    expect(empty.totals).toMatchObject({ prints: 0, successRate: null, cost: null, grams: 0, printS: 0 });
    expect(empty.byUser).toEqual([]);
  });

  it("stats ignore printers you can't see", async () => {
    const { bob } = await boot();
    const mine = printer('Mine', { bob: 'viewer' });
    const other = printer('Other', { carol: 'viewer' });
    job(mine, { endedAt: 5000, usedG: 1 });
    job(other, { endedAt: 5000, usedG: 100 });
    const s = await get<StatsView>(bob, `/api/stats?from=0&to=${DAY}`);
    expect(s.totals).toMatchObject({ prints: 1, grams: 1 });
    expect(s.byPrinter.map((g) => g.name)).toEqual(['Mine']);
    const filtered = await get<StatsView>(bob, `/api/stats?from=0&to=${DAY}&printerId=${other}`);
    expect(filtered.totals.prints).toBe(0);
    expect((await get<StatsView>(bob, `/api/stats?from=0&to=${DAY}&printerId=${mine}`)).totals.prints).toBe(1);
  });

  it('drops a printer from stats once the grant is removed', async () => {
    const { bob } = await boot();
    const p = printer('A', { bob: 'viewer' });
    job(p, { endedAt: 5000, usedG: 3 });
    expect((await get<StatsView>(bob, `/api/stats?from=0&to=${DAY}`)).totals.prints).toBe(1);
    db.delete(printerGrants).where(eq(printerGrants.printerId, p)).run();
    const s = await get<StatsView>(bob, `/api/stats?from=0&to=${DAY}`);
    expect(s.totals.prints).toBe(0);
    expect(s.byPrinter).toEqual([]);
    expect((await get<StatsView>(bob, `/api/stats?from=0&to=${DAY}&printerId=${p}`)).totals.prints).toBe(0);
  });

  it('fills empty days', async () => {
    const { bob } = await boot();
    const a = printer('A', { bob: 'viewer' });
    job(a, { startedAt: at(1), endedAt: at(1), usedG: 3 });
    job(a, { startedAt: at(3), endedAt: at(3, 23), usedG: 2 });
    const s = await get<StatsView>(bob, `/api/stats?from=${at(1, 0)}&to=${at(5, 0)}`);
    expect(s.byDay).toEqual([
      { day: '2026-06-01', prints: 1, grams: 3 },
      { day: '2026-06-02', prints: 0, grams: 0 },
      { day: '2026-06-03', prints: 1, grams: 2 },
      { day: '2026-06-04', prints: 0, grams: 0 },
    ]);
  });

  it('buckets ranges over 400 days by month', async () => {
    const { bob } = await boot();
    const a = printer('A', { bob: 'viewer' });
    job(a, { startedAt: at(1), endedAt: at(1) });
    const s = await get<StatsView>(bob, `/api/stats?from=${new Date(2026, 0, 1).getTime()}&to=${new Date(2027, 11, 1).getTime()}`);
    expect(s.byDay).toHaveLength(18);
    expect(s.byDay[0]).toMatchObject({ day: '2026-06', prints: 1 });
    expect(s.byDay[17]!.day).toBe('2027-11');
  });

  it('an all-time range starts its buckets at the first print', async () => {
    const { bob } = await boot();
    const a = printer('A', { bob: 'viewer' });
    const to = new Date(2027, 0, 1).getTime();
    expect((await get<StatsView>(bob, `/api/stats?from=0&to=${to}`)).byDay.length).toBeGreaterThan(600);
    job(a, { startedAt: at(2), endedAt: at(2), usedG: 3 });
    job(a, { startedAt: at(20), endedAt: new Date(2026, 8, 20).getTime(), usedG: 2 });
    const s = await get<StatsView>(bob, `/api/stats?from=0&to=${to}`);
    expect(s.from).toBe(0);
    expect(s.byDay.map((d) => [d.day, d.prints])).toEqual([
      ['2026-06', 1],
      ['2026-07', 0],
      ['2026-08', 0],
      ['2026-09', 1],
      ['2026-10', 0],
      ['2026-11', 0],
      ['2026-12', 0],
    ]);
  });

  it('a daily range keeps the days before its first print', async () => {
    const { bob } = await boot();
    const a = printer('A', { bob: 'viewer' });
    job(a, { startedAt: at(3), endedAt: at(3), usedG: 1 });
    const s = await get<StatsView>(bob, `/api/stats?from=${at(1, 0)}&to=${at(5, 0)}`);
    expect(s.byDay.map((d) => d.day)).toEqual(['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04']);
  });

  it('defaults to the current month', async () => {
    const { bob } = await boot();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 1, 28, 23, 30) });
    try {
      const s = await get<StatsView>(bob, '/api/stats');
      expect(s.from).toBe(new Date(2026, 1, 1).getTime());
      expect(s.to).toBe(new Date(2026, 2, 1).getTime());
      expect(s.byDay).toHaveLength(28);
      expect(s.byDay[0]!.day).toBe('2026-02-01');
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts at the month of `to` when only `to` is given', async () => {
    const { bob } = await boot();
    const s = await get<StatsView>(bob, `/api/stats?to=${new Date(2026, 3, 10).getTime()}`);
    expect(s.from).toBe(new Date(2026, 3, 1).getTime());
  });

  it('sums only costs in the current currency and counts the rest', async () => {
    const { bob } = await boot();
    const a = printer('A', { bob: 'viewer' });
    setCostSettings(db, { currency: 'EUR' });
    job(a, { userId: idOf('bob'), endedAt: at(2), cost: 1, currency: 'USD' });
    job(a, { userId: idOf('bob'), endedAt: at(3), cost: 2.5, currency: 'EUR' });
    job(a, { userId: idOf('bob'), endedAt: at(4), cost: 4, currency: 'EUR' });
    job(a, { userId: idOf('bob'), endedAt: at(5), cost: null });
    const s = await get<StatsView>(bob, `/api/stats?from=${at(1, 0)}&to=${at(30, 0)}`);
    expect(s.currency).toBe('EUR');
    expect(s.otherCurrencyPrints).toBe(1);
    expect(s.totals).toMatchObject({ prints: 4, cost: 6.5 });
    expect(s.byUser[0]!.cost).toBe(6.5);
    expect(s.byPrinter[0]!.cost).toBe(6.5);
  });

  it('validates the range before querying', async () => {
    const { bob } = await boot();
    const res = await app.inject({ method: 'GET', url: `/api/stats?to=${new Date(2020, 0, 1).getTime()}&from=${new Date(2020, 5, 1).getTime()}`, headers: { cookie: bob } });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a backwards range', async () => {
    const { bob } = await boot();
    const res = await app.inject({ method: 'GET', url: '/api/stats?from=100&to=50', headers: { cookie: bob } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('The start of the range must be before its end');
  });
});

describe('PATCH /api/jobs/:id', () => {
  const patch = (cookie: string, id: string, userId: string | null) =>
    app.inject({ method: 'PATCH', url: `/api/jobs/${id}`, headers: { cookie }, payload: { userId } });

  it('lets the owner assign and unassign an outside print, and audits it', async () => {
    const { alice } = await boot();
    const p = printer('A', { alice: 'owner', bob: 'viewer' });
    const id = job(p, { source: 'outside', userId: null, cost: null });
    const res = await patch(alice, id, idOf('bob'));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id, user: { username: 'bob' }, printer: { name: 'A' }, canAssign: true });
    expect(db.select().from(jobs).where(eq(jobs.id, id)).get()!.userId).toBe(idOf('bob'));
    const row = db.select().from(auditLog).where(eq(auditLog.action, 'job_assigned')).get()!;
    expect(row).toMatchObject({ userId: idOf('alice'), printerId: p });
    expect(JSON.parse(row.detailJson!)).toEqual({ jobId: id, userId: idOf('bob') });
    const back = await patch(alice, id, null);
    expect(back.json().user).toBeNull();
  });

  it('is for owners only', async () => {
    const { bob, dan } = await boot();
    const p = printer('A', { alice: 'owner', bob: 'operator' });
    const id = job(p, { source: 'outside' });
    expect((await patch(bob, id, idOf('bob'))).statusCode).toBe(403);
    expect((await patch(dan, id, null)).statusCode).toBe(404);
    expect((await patch(bob, 'missing', null)).json().error).toBe('Print not found');
  });

  it('gives a site admin who is not an owner a 403', async () => {
    const { alice } = await boot();
    const p = printer('A', { alice: 'operator', bob: 'owner' });
    const id = job(p, { source: 'outside' });
    expect((await patch(alice, id, null)).statusCode).toBe(403);
  });

  it('only takes outside prints and assignees who can view the printer', async () => {
    const { alice } = await boot();
    const p = printer('A', { alice: 'owner', bob: 'viewer' });
    const own = job(p, { source: 'printhub' });
    const out = job(p, { source: 'outside' });
    const r1 = await patch(alice, own, idOf('bob'));
    expect(r1.statusCode).toBe(409);
    expect(r1.json().error).toBe('Only prints started outside Printhub can be assigned');
    const r2 = await patch(alice, out, idOf('carol'));
    expect(r2.statusCode).toBe(409);
    expect(r2.json().error).toBe("That person can't see this printer");
    expect((await patch(alice, out, 'ghost')).statusCode).toBe(409);
    expect(db.select().from(auditLog).where(eq(auditLog.action, 'job_assigned')).all()).toHaveLength(0);
  });

  it('moves the print into the assignee’s stats', async () => {
    const { alice } = await boot();
    const p = printer('A', { alice: 'owner', bob: 'viewer' });
    const id = job(p, { source: 'outside', userId: null, usedG: 7 });
    await patch(alice, id, idOf('bob'));
    const s = await get<StatsView>(alice, `/api/stats?from=0&to=${DAY}`);
    expect(s.byUser.map((g) => [g.id, g.prints])).toEqual([[idOf('bob'), 1]]);
  });
});
