import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { JobView, MaintenanceTaskView } from '@printhub/shared';
import type { BusEvent } from '../src/bus/event-bus.js';
import type { Db } from '../src/db/client.js';
import { auditLog, jobs, maintenanceTasks, notificationMarks, printerGrants, printers, users } from '../src/db/schema.js';
import type { FetchFn } from '../src/notifications/senders.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';

let app: FastifyInstance;
let db: Db;
let events: BusEvent[] = [];
/** Titles of the ntfy messages the hub sent. */
let sentTitles: string[] = [];
const fetchFn = (async (_url: string, init: RequestInit) => {
  sentTitles.push((JSON.parse(init.body as string) as { title: string }).title);
  return new Response(null, { status: 200 });
}) as unknown as FetchFn;

afterEach(async () => {
  await app?.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;
const idOf = (username: string) => db.select({ id: users.id }).from(users).where(eq(users.username, username)).get()!.id;

/** alice (admin), bob, carol. */
async function boot() {
  ({ app, db } = await testApp({}, { fetchFn }));
  events = [];
  sentTitles = [];
  app.bus.subscribe((e) => events.push(e));
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const alice = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const add = async (username: string) => {
    const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: alice }, payload: {} });
    return cookieOf(await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username, password: PASSWORD } }));
  };
  return { alice, bob: await add('bob'), carol: await add('carol') };
}

function printer(name: string, grants: Record<string, 'viewer' | 'operator' | 'owner'>): string {
  const id = `p-${name}`;
  db.insert(printers).values({ id, name, driver: 'sim', createdAt: 0 }).run();
  for (const [u, role] of Object.entries(grants)) db.insert(printerGrants).values({ printerId: id, userId: idOf(u), role, estop: false }).run();
  return id;
}

const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', cookie: string, url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });

const add = (cookie: string, printerId: string, payload: unknown = { name: 'Lube rails', unit: 'hours', every: 200 }) =>
  call('POST', cookie, `/api/printers/${printerId}/maintenance`, payload);

const auditActions = () => db.select().from(auditLog).all().map((a) => a.action);

describe('maintenance API', () => {
  it('owner adds a task, which starts ok and is listed by both GETs', async () => {
    const { bob } = await boot();
    const p = printer('a', { bob: 'owner' });
    const res = await add(bob, p, { name: '  Lube rails  ', unit: 'hours', every: 200 });
    expect(res.statusCode).toBe(201);
    const view = res.json() as MaintenanceTaskView;
    expect(view).toMatchObject({ printerId: p, printerName: 'a', name: 'Lube rails', unit: 'hours', every: 200, used: 0, state: 'ok', lastDoneBy: null, canManage: true });
    expect((await call('GET', bob, `/api/printers/${p}/maintenance`)).json().tasks.map((t: MaintenanceTaskView) => t.id)).toEqual([view.id]);
    expect((await call('GET', bob, '/api/maintenance')).json().tasks.map((t: MaintenanceTaskView) => t.id)).toEqual([view.id]);
    const row = db.select().from(auditLog).where(eq(auditLog.action, 'maintenance_task_added')).get()!;
    expect(JSON.parse(row.detailJson!)).toEqual({ taskId: view.id, name: 'Lube rails' });
    expect(events).toContainEqual({ type: 'maintenanceChanged', printerId: p });
  });

  it('operators see tasks but cannot write; strangers get 404', async () => {
    const { bob, carol } = await boot();
    const p = printer('a', { bob: 'owner', carol: 'operator' });
    const stranger = printer('b', {});
    const task = (await add(bob, p)).json() as MaintenanceTaskView;
    expect((await call('GET', carol, `/api/printers/${p}/maintenance`)).json().tasks[0].canManage).toBe(false);
    expect((await add(carol, p)).statusCode).toBe(403);
    expect((await call('PATCH', carol, `/api/maintenance/${task.id}`, { name: 'x' })).statusCode).toBe(403);
    expect((await call('DELETE', carol, `/api/maintenance/${task.id}`)).statusCode).toBe(403);
    expect((await call('POST', carol, `/api/maintenance/${task.id}/done`)).statusCode).toBe(403);
    expect((await add(carol, stranger)).statusCode).toBe(404);
    expect((await call('GET', carol, `/api/printers/${stranger}/maintenance`)).statusCode).toBe(404);
  });

  it('hides unknown tasks and tasks on printers the caller cannot view the same way', async () => {
    const { bob, carol } = await boot();
    const p = printer('a', { bob: 'owner' });
    const task = (await add(bob, p)).json() as MaintenanceTaskView;
    for (const [method, url] of [
      ['PATCH', `/api/maintenance/${task.id}`],
      ['DELETE', `/api/maintenance/${task.id}`],
      ['POST', `/api/maintenance/${task.id}/done`],
      ['PATCH', '/api/maintenance/nope'],
      ['DELETE', '/api/maintenance/nope'],
      ['POST', '/api/maintenance/nope/done'],
    ] as const) {
      const res = await call(method, carol, url, method === 'PATCH' ? { name: 'x' } : undefined);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: 'Maintenance task not found' });
    }
  });

  it('validates names, intervals and units with their error messages', async () => {
    const { bob } = await boot();
    const p = printer('a', { bob: 'owner' });
    const bad = async (payload: unknown, message: string) => {
      const res = await add(bob, p, payload);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: message });
    };
    await bad({ name: '   ', unit: 'hours', every: 5 }, 'Use 1 to 60 characters for the task');
    await bad({ name: 'x'.repeat(61), unit: 'hours', every: 5 }, 'Use 1 to 60 characters for the task');
    await bad({ unit: 'hours', every: 5 }, 'Use 1 to 60 characters for the task');
    await bad({ name: 'a', unit: 'hours', every: 0 }, 'Use a whole number from 1 to 100000');
    await bad({ name: 'a', unit: 'hours', every: 1.5 }, 'Use a whole number from 1 to 100000');
    await bad({ name: 'a', unit: 'days', every: 3651 }, 'Use a whole number from 1 to 3650');
    await bad({ name: 'a', unit: 'prints', every: '5' }, 'Use a whole number from 1 to 100000');
    await bad({ name: 'a', unit: 'weeks', every: 5 }, 'Use hours, prints or days for the unit');
    expect((await add(bob, p, { name: 'a'.repeat(60), unit: 'days', every: 3650 })).statusCode).toBe(201);
  });

  it('refuses a 51st task', async () => {
    const { bob } = await boot();
    const p = printer('a', { bob: 'owner' });
    for (let i = 0; i < 50; i++) expect((await add(bob, p, { name: `t${i}`, unit: 'days', every: 30 })).statusCode).toBe(201);
    const res = await add(bob, p);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'A printer can have at most 50 maintenance tasks' });
    expect(db.select().from(maintenanceTasks).all()).toHaveLength(50);
  });

  it('edits keep lastDoneAt; a partial change is checked against the resulting unit', async () => {
    const { bob } = await boot();
    const p = printer('a', { bob: 'owner' });
    const task = (await add(bob, p)).json() as MaintenanceTaskView;
    db.update(maintenanceTasks).set({ lastDoneAt: 12345 }).where(eq(maintenanceTasks.id, task.id)).run();
    const res = await call('PATCH', bob, `/api/maintenance/${task.id}`, { name: ' Oil ', every: 5000 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Oil', every: 5000, unit: 'hours', lastDoneAt: 12345 });
    const unitOnly = await call('PATCH', bob, `/api/maintenance/${task.id}`, { unit: 'days' });
    expect(unitOnly.statusCode).toBe(400);
    expect(unitOnly.json()).toEqual({ error: 'Use a whole number from 1 to 3650' });
    expect((await call('PATCH', bob, `/api/maintenance/${task.id}`, { name: '' })).json()).toEqual({ error: 'Use 1 to 60 characters for the task' });
    expect((await call('PATCH', bob, `/api/maintenance/${task.id}`, { unit: 'prints', every: 9 })).json()).toMatchObject({ unit: 'prints', every: 9, lastDoneAt: 12345 });
    expect(auditActions().filter((a) => a === 'maintenance_task_changed')).toHaveLength(2);
    expect(events.filter((e) => e.type === 'maintenanceChanged')).toHaveLength(3);
  });

  it('done resets usage and records who did it', async () => {
    const { bob } = await boot();
    const p = printer('a', { bob: 'owner' });
    const task = (await add(bob, p, { name: 'Belts', unit: 'prints', every: 2 })).json() as MaintenanceTaskView;
    db.update(maintenanceTasks).set({ lastDoneAt: 1000 }).where(eq(maintenanceTasks.id, task.id)).run();
    for (const id of ['j1', 'j2']) {
      db.insert(jobs).values({ id, printerId: p, fileName: 'a.gcode', plate: 1, status: 'finished', createdAt: 0, startedAt: 2000, endedAt: 3000 }).run();
    }
    const before = (await call('GET', bob, `/api/printers/${p}/maintenance`)).json().tasks[0];
    expect(before).toMatchObject({ used: 2, state: 'due' });
    const res = await call('POST', bob, `/api/maintenance/${task.id}/done`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ used: 0, state: 'ok', lastDoneBy: { id: idOf('bob'), username: 'bob' } });
    expect(res.json().lastDoneAt).toBeGreaterThan(1000);
    expect(auditActions()).toContain('maintenance_done');
    expect(events).toContainEqual({ type: 'maintenanceChanged', printerId: p });
  });

  it('delete returns 204, audits and publishes', async () => {
    const { bob } = await boot();
    const p = printer('a', { bob: 'owner' });
    const task = (await add(bob, p)).json() as MaintenanceTaskView;
    events.length = 0;
    expect((await call('DELETE', bob, `/api/maintenance/${task.id}`)).statusCode).toBe(204);
    expect(db.select().from(maintenanceTasks).all()).toHaveLength(0);
    expect(auditActions()).toContain('maintenance_task_removed');
    expect(events).toEqual([{ type: 'maintenanceChanged', printerId: p }]);
  });

  describe('changing the interval', () => {
    let seq = 0;
    /** Records `n` finished prints on the printer and announces the last one's end. */
    const printed = (printerId: string, n: number) => {
      let id = '';
      for (let i = 0; i < n; i++) {
        id = `job-${++seq}`;
        db.insert(jobs).values({ id, printerId, fileName: 'a.gcode', plate: 1, status: 'finished', createdAt: 0, startedAt: 2000, endedAt: 3000 }).run();
      }
      app.bus.publish({ type: 'job', printerId, job: { id, printerId, status: 'finished' } as JobView });
    };
    const setup = async () => {
      const { bob } = await boot();
      const p = printer('Bench', { bob: 'owner' });
      await call('PUT', bob, '/api/me/notifications/ntfy', { server: 'https://ntfy.example', topic: 'bob-topic', enabled: true });
      const task = (await add(bob, p, { name: 'Belts', unit: 'prints', every: 1 })).json() as MaintenanceTaskView;
      db.update(maintenanceTasks).set({ lastDoneAt: 1000 }).where(eq(maintenanceTasks.id, task.id)).run();
      const titles = async () => {
        await app.outbox.drain();
        return sentTitles;
      };
      return { bob, p, task, titles };
    };

    it('raised past a sent reminder, reminds again at the new threshold', async () => {
      const { bob, p, task, titles } = await setup();
      printed(p, 1);
      expect(await titles()).toEqual(['Bench: Belts is due']);

      expect((await call('PATCH', bob, `/api/maintenance/${task.id}`, { every: 3 })).json()).toMatchObject({ state: 'ok' });
      printed(p, 1);
      expect(await titles()).toEqual(['Bench: Belts is due']);
      printed(p, 1);
      expect(await titles()).toEqual(['Bench: Belts is due', 'Bench: Belts is due']);
    });

    it('a cycle that reached overdue does not say due, unless raised back below due', async () => {
      const { bob, p, task, titles } = await setup();
      printed(p, 2);
      expect(await titles()).toEqual(['Bench: Belts is overdue']);

      expect((await call('PATCH', bob, `/api/maintenance/${task.id}`, { every: 2 })).json()).toMatchObject({ state: 'due' });
      expect(await titles()).toEqual(['Bench: Belts is overdue']);

      expect((await call('PATCH', bob, `/api/maintenance/${task.id}`, { every: 5 })).json()).toMatchObject({ state: 'ok' });
      printed(p, 3);
      expect(await titles()).toEqual(['Bench: Belts is overdue', 'Bench: Belts is due']);
    });

    it('a name change keeps the reminders sent', async () => {
      const { bob, p, task, titles } = await setup();
      printed(p, 1);
      await call('PATCH', bob, `/api/maintenance/${task.id}`, { name: 'Belts and pulleys' });
      expect(await titles()).toEqual(['Bench: Belts is due']);
    });
  });

  it('done and delete forget the task’s reminders, and only those', async () => {
    const { bob } = await boot();
    const p = printer('a', { bob: 'owner' });
    const first = ((await add(bob, p)).json() as MaintenanceTaskView).id;
    const second = ((await add(bob, p)).json() as MaintenanceTaskView).id;
    const marks = (id: string) => [`maint:${id}:1:due`, `maint:${id}:1:overdue`, `maint:${id}:2:due`];
    db.insert(notificationMarks)
      .values([...marks(first), ...marks(second), 'bed:x:0'].map((key) => ({ key, at: 1 })))
      .run();
    const keys = () => db.select().from(notificationMarks).all().map((m) => m.key).sort();

    expect((await call('POST', bob, `/api/maintenance/${first}/done`)).statusCode).toBe(200);
    expect(keys()).toEqual([...marks(second), 'bed:x:0'].sort());
    expect((await call('DELETE', bob, `/api/maintenance/${second}`)).statusCode).toBe(204);
    expect(keys()).toEqual(['bed:x:0']);
  });

  it('a removed grant hides the tasks and blocks the task routes', async () => {
    const { bob, carol } = await boot();
    const p = printer('a', { bob: 'owner', carol: 'viewer' });
    const task = (await add(bob, p)).json() as MaintenanceTaskView;
    expect((await call('GET', carol, '/api/maintenance')).json().tasks).toHaveLength(1);
    db.delete(printerGrants).where(eq(printerGrants.userId, idOf('carol'))).run();
    expect((await call('GET', carol, '/api/maintenance')).json().tasks).toEqual([]);
    expect((await call('GET', carol, `/api/printers/${p}/maintenance`)).statusCode).toBe(404);
    expect((await call('POST', carol, `/api/maintenance/${task.id}/done`)).statusCode).toBe(404);
  });

  it('requires a login', async () => {
    await boot();
    expect((await app.inject({ method: 'GET', url: '/api/maintenance' })).statusCode).toBe(401);
  });
});
