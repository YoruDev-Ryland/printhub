import { beforeEach, describe, expect, it } from 'vitest';
import { MaintenanceTaskBodySchema, maintenanceState } from '@printhub/shared';
import { openDb, type Db } from '../src/db/client.js';
import { jobs, maintenanceTasks, printerGrants, printers, users } from '../src/db/schema.js';
import { taskViews } from '../src/maintenance/query.js';
import { usageFor } from '../src/maintenance/usage.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = 100 * DAY;

let db: Db;
let seq = 0;

beforeEach(() => {
  db = openDb(':memory:');
  for (const username of ['ann', 'ben', 'cy']) {
    db.insert(users).values({ id: username, username, passwordHash: 'x', createdAt: 0 }).run();
  }
});

function printer(id: string, grants: Record<string, 'viewer' | 'operator' | 'owner'> = { ann: 'owner' }): string {
  db.insert(printers).values({ id, name: `Printer ${id}`, driver: 'sim', createdAt: 0 }).run();
  for (const [userId, role] of Object.entries(grants)) db.insert(printerGrants).values({ printerId: id, userId, role, estop: false }).run();
  return id;
}

function job(printerId: string, over: Partial<typeof jobs.$inferInsert> = {}): void {
  db.insert(jobs)
    .values({ id: `j${++seq}`, printerId, fileName: 'cube.gcode', plate: 1, status: 'finished', createdAt: 0, startedAt: NOW - 10 * HOUR, endedAt: NOW - 8 * HOUR, ...over })
    .run();
}

function task(printerId: string, over: Partial<typeof maintenanceTasks.$inferInsert> = {}): string {
  const id = over.id ?? `t${++seq}`;
  db.insert(maintenanceTasks)
    .values({ id, printerId, name: 'Oil the rails', unit: 'hours', every: 100, lastDoneAt: NOW - 20 * HOUR, lastDoneBy: null, createdAt: NOW - 20 * HOUR, ...over })
    .run();
  return id;
}

describe('usage since last done', () => {
  it('new task is ok', () => {
    const p = printer('p1');
    task(p, { lastDoneAt: NOW, createdAt: NOW });
    const [view] = taskViews(db, 'ann', {}, NOW);
    expect(view).toMatchObject({ used: 0, ratio: 0, state: 'ok', lastDoneBy: null });
    expect(usageFor(db, p, NOW, NOW)).toEqual({ hours: 0, prints: 0 });
  });

  it('hours sum only ended jobs after lastDoneAt', () => {
    const p = printer('p1');
    job(p, { startedAt: NOW - 10 * HOUR, endedAt: NOW - 8 * HOUR });
    job(p, { status: 'failed', startedAt: NOW - 7 * HOUR, endedAt: NOW - 6 * HOUR });
    job(p, { status: 'cancelled', startedAt: NOW - 3 * HOUR, endedAt: NOW - 2.5 * HOUR });
    job(p, { startedAt: NOW - 30 * HOUR, endedAt: NOW - 25 * HOUR });
    job(p, { status: 'printing', startedAt: NOW - HOUR, endedAt: null });
    job(p, { status: 'start_failed', startedAt: NOW - 4 * HOUR, endedAt: NOW - 3.9 * HOUR });
    job(p, { startedAt: null, endedAt: NOW - HOUR });
    const usage = usageFor(db, p, NOW - 20 * HOUR, NOW);
    expect(usage.hours).toBeCloseTo(3.5);
    expect(usage.prints).toBe(3);
  });

  it('a job recorded as ending before it started counts as no time', () => {
    const p = printer('p1');
    job(p, { startedAt: NOW - 5 * HOUR, endedAt: NOW - 6 * HOUR });
    job(p, { startedAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR });
    const usage = usageFor(db, p, NOW - 20 * HOUR, NOW);
    expect(usage.hours).toBeCloseTo(1);
    expect(usage.prints).toBe(2);
  });

  it('ignores other printers', () => {
    const p = printer('p1');
    const q = printer('p2');
    job(q);
    expect(usageFor(db, p, 0, NOW)).toEqual({ hours: 0, prints: 0 });
  });

  it('counts prints and days', () => {
    const p = printer('p1');
    job(p);
    job(p);
    task(p, { id: 'prints', unit: 'prints', every: 4 });
    task(p, { id: 'days', unit: 'days', every: 40, lastDoneAt: NOW - 10.26 * DAY });
    const views = Object.fromEntries(taskViews(db, 'ann', {}, NOW).map((v) => [v.id, v]));
    expect(views.prints).toMatchObject({ used: 2, ratio: 0.5, state: 'ok' });
    expect(views.days).toMatchObject({ used: 10.3, state: 'ok' });
    expect(views.days!.ratio).toBeCloseTo(10.26 / 40);
  });

  it('rounds hours to one decimal from unrounded usage', () => {
    const p = printer('p1');
    job(p, { startedAt: NOW - 3 * HOUR, endedAt: NOW - 3 * HOUR + 4_000_000 });
    task(p, { every: 1 });
    const [view] = taskViews(db, 'ann', {}, NOW);
    expect(view!.used).toBe(1.1);
    expect(view!.ratio).toBeCloseTo(4_000_000 / HOUR);
  });
});

describe('state thresholds', () => {
  it.each([
    [0, 'ok'],
    [0.89, 'ok'],
    [0.9, 'soon'],
    [0.99, 'soon'],
    [1.0, 'due'],
    [1.24, 'due'],
    [1.25, 'overdue'],
    [3, 'overdue'],
  ])('ratio %s is %s', (ratio, state) => {
    expect(maintenanceState(ratio)).toBe(state);
  });

  it('views carry the state of their ratio', () => {
    const p = printer('p1');
    for (const [id, used] of [['a', 89], ['b', 90], ['c', 100], ['d', 125]] as const) {
      task(p, { id, unit: 'days', every: 100, lastDoneAt: NOW - used * DAY });
    }
    const states = Object.fromEntries(taskViews(db, 'ann', {}, NOW).map((v) => [v.id, v.state]));
    expect(states).toEqual({ a: 'ok', b: 'soon', c: 'due', d: 'overdue' });
  });
});

describe('task views', () => {
  it('orders by urgency across printers', () => {
    const p = printer('p1');
    const q = printer('p2');
    task(p, { id: 'low', unit: 'days', every: 100, lastDoneAt: NOW - 10 * DAY });
    task(q, { id: 'high', unit: 'days', every: 100, lastDoneAt: NOW - 130 * DAY });
    task(p, { id: 'mid', unit: 'days', every: 100, lastDoneAt: NOW - 95 * DAY });
    expect(taskViews(db, 'ann', {}, NOW).map((v) => v.id)).toEqual(['high', 'mid', 'low']);
  });

  it('excludes printers without a grant', () => {
    const p = printer('p1', { ann: 'owner', ben: 'viewer' });
    const q = printer('p2', { ann: 'owner' });
    task(p, { id: 'shared' });
    task(q, { id: 'private' });
    expect(taskViews(db, 'ben', {}, NOW).map((v) => v.id)).toEqual(['shared']);
    expect(taskViews(db, 'cy', {}, NOW)).toEqual([]);
  });

  it('canManage is true for the owner only', () => {
    const p = printer('p1', { ann: 'owner', ben: 'operator', cy: 'viewer' });
    task(p);
    expect(taskViews(db, 'ann', {}, NOW)[0]!.canManage).toBe(true);
    expect(taskViews(db, 'ben', {}, NOW)[0]!.canManage).toBe(false);
    expect(taskViews(db, 'cy', {}, NOW)[0]!.canManage).toBe(false);
  });

  it('filters by printer and names who did it', () => {
    const p = printer('p1');
    const q = printer('p2');
    task(p, { id: 'a', lastDoneBy: 'ben' });
    task(q, { id: 'b' });
    const views = taskViews(db, 'ann', { printerId: 'p1' }, NOW);
    expect(views.map((v) => v.id)).toEqual(['a']);
    expect(views[0]).toMatchObject({ printerName: 'Printer p1', lastDoneBy: { id: 'ben', username: 'ben' } });
  });
});

describe('task body', () => {
  const parse = (body: unknown) => MaintenanceTaskBodySchema.safeParse(body);
  const messages = (body: unknown) => {
    const res = parse(body);
    return res.success ? [] : res.error.issues.map((i) => i.message);
  };

  it('accepts valid bodies', () => {
    expect(parse({ name: 'Oil the rails', unit: 'hours', every: 100000 }).success).toBe(true);
    expect(parse({ name: 'x', unit: 'days', every: 3650 }).success).toBe(true);
  });

  it('rejects bad intervals with the unit max', () => {
    expect(messages({ name: 'a', unit: 'hours', every: 0 })).toEqual(['Use a whole number from 1 to 100000']);
    expect(messages({ name: 'a', unit: 'hours', every: 100001 })).toEqual(['Use a whole number from 1 to 100000']);
    expect(messages({ name: 'a', unit: 'days', every: 3651 })).toEqual(['Use a whole number from 1 to 3650']);
    expect(messages({ name: 'a', unit: 'prints', every: 1.5 })).toEqual(['Use a whole number from 1 to 100000']);
  });

  it('rejects empty and long names', () => {
    expect(messages({ name: '', unit: 'hours', every: 1 })).toEqual(['Use 1 to 60 characters for the task']);
    expect(messages({ name: '   ', unit: 'hours', every: 1 })).toEqual(['Use 1 to 60 characters for the task']);
    expect(messages({ name: 'x'.repeat(61), unit: 'hours', every: 1 })).toEqual(['Use 1 to 60 characters for the task']);
    expect(parse({ name: 'x'.repeat(60), unit: 'hours', every: 1 }).success).toBe(true);
  });
});
