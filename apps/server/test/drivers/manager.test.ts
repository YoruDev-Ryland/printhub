import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { PrinterSnapshotSchema, type PrinterSnapshot } from '@printhub/shared';
import { EventBus, type BusEvent } from '../../src/bus/event-bus.js';
import { offlineSnapshot, type DriverFactory, type PrinterDriver } from '@printhub/drivers';
import { DriverManager } from '../../src/core/driver-manager.js';
import { simDriverFactory } from '@printhub/drivers';
import { seedSimulators, seedSimulatorsIfEmpty } from '../../src/core/seed-simulators.js';
import { createPrinter } from '../../src/printers/registry.js';
import { printerGrants, printers, users } from '../../src/db/schema.js';
import { openDb, type Db } from '../../src/db/client.js';
import { testApp, testConfig } from './../helpers.js';

const silent = { warn: vi.fn(), error: vi.fn() };
const key = testConfig().secretKey;
let db: Db;
let bus: EventBus;
let events: BusEvent[];
let mgr: DriverManager | undefined;
let app: FastifyInstance | undefined;

function addUser(id: string, isAdmin = true) {
  db.insert(users).values({ id, username: id, passwordHash: 'x', isAdmin, createdAt: Date.now() }).run();
}
const snapshotsFor = (id: string) =>
  events.flatMap((e) => (e.type === 'snapshot' && e.snapshot.printerId === id ? [e.snapshot] : []));

beforeEach(() => {
  db = openDb(':memory:');
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  silent.warn.mockClear();
  silent.error.mockClear();
  addUser('u1');
});
afterEach(async () => {
  await mgr?.stopAll();
  await app?.close();
  mgr = undefined;
  app = undefined;
});

describe('EventBus', () => {
  it('delivers to subscribers, supports unsubscribe, isolates throwing subscribers', () => {
    const b = new EventBus();
    const got: BusEvent[] = [];
    b.subscribe(() => {
      throw new Error('boom');
    });
    const off = b.subscribe((e) => got.push(e));
    b.publish({ type: 'grantsChanged', printerId: 'p', userId: 'u' });
    off();
    b.publish({ type: 'grantsChanged', printerId: 'p', userId: 'u' });
    expect(got).toHaveLength(1);
  });
});

describe('DriverManager', () => {
  it('startAll publishes a valid snapshot per printer; reload after deletion stops the driver', async () => {
    const ids = seedSimulators(db, key, 'u1', bus);
    mgr = new DriverManager(db, bus, { sim: simDriverFactory }, key, silent);
    await mgr.startAll();
    for (const id of ids) {
      expect(mgr.get(id)).toBeDefined();
      PrinterSnapshotSchema.parse(snapshotsFor(id)[0]);
    }
    const stopSpy = vi.spyOn(mgr.get(ids[0]!)!, 'stop');
    db.delete(printers).where(eq(printers.id, ids[0]!)).run();
    await mgr.reload(ids[0]!);
    expect(stopSpy).toHaveBeenCalled();
    expect(mgr.get(ids[0]!)).toBeUndefined();
    expect(mgr.get(ids[1]!)).toBeDefined();
  });

  it('passes decrypted secrets and parsed config to the factory', async () => {
    const { id } = createPrinter(db, key, 'u1', {
      name: 'x', driver: 'fake', config: { a: 1 }, secrets: { token: 't0k' }, ownerUserIds: ['u1'],
    }, bus);
    const factory = vi.fn<DriverFactory>(() => fakeDriver(id));
    mgr = new DriverManager(db, bus, { fake: factory }, key, silent);
    await mgr.reload(id);
    expect(factory).toHaveBeenCalledWith({ id, config: { a: 1 }, secrets: { token: 't0k' } });
  });

  it('a throwing factory, throwing start(), invalid sim config or unknown driver yields an offline snapshot without crashing startAll', async () => {
    const mk = (driver: string, config: object = {}) =>
      createPrinter(db, key, 'u1', { name: driver, driver, config, ownerUserIds: ['u1'] }, bus).id;
    const a = mk('throwsFactory');
    const b = mk('throwsStart');
    const c = mk('sim', { profile: 'nope' });
    const d = mk('missing');
    const ok = mk('fine');
    mgr = new DriverManager(
      db,
      bus,
      {
        throwsFactory: () => {
          throw new Error('bad');
        },
        throwsStart: ({ id }) => ({
          ...fakeDriver(id),
          start: () => Promise.reject(new Error('unreachable')),
        }),
        sim: simDriverFactory,
        fine: ({ id }) => fakeDriver(id),
      },
      key,
      silent,
    );
    await expect(mgr.startAll()).resolves.toBeUndefined();
    for (const id of [a, b, c, d]) {
      expect(snapshotsFor(id).at(-1)!.state).toBe('offline');
      expect(mgr.get(id)).toBeUndefined();
    }
    expect(snapshotsFor(ok).at(-1)!.state).toBe('idle');
    expect(silent.error).toHaveBeenCalledTimes(4);
  });

  it('reload replaces a running driver (old one stopped)', async () => {
    const { id } = createPrinter(db, key, 'u1', { name: 'x', driver: 'fake', config: {}, ownerUserIds: ['u1'] }, bus);
    const made: PrinterDriver[] = [];
    mgr = new DriverManager(db, bus, { fake: ({ id }) => (made.push(fakeDriver(id)), made.at(-1)!) }, key, silent);
    await Promise.all([mgr.reload(id), mgr.reload(id)]);
    expect(made).toHaveLength(2);
    expect(made[0]!.stop).toHaveBeenCalledTimes(1);
    expect(mgr.get(id)).toBe(made[1]);
  });
});

describe('simulator seeding', () => {
  it('seeds three owned printers once, only if an admin exists and none are present', () => {
    expect(seedSimulatorsIfEmpty(openDb(':memory:'), key, bus)).toEqual([]); // no admin
    const ids = seedSimulatorsIfEmpty(db, key, bus);
    expect(ids).toHaveLength(3);
    const rows = db.select().from(printers).all();
    expect(rows.map((r) => r.name).sort()).toEqual(['Bambu H2C (sim)', 'Bambu P2S (sim)', 'Creator 5 Pro (sim)']);
    expect(rows.every((r) => r.driver === 'sim')).toBe(true);
    expect(rows.map((r) => JSON.parse(r.configJson))).toContainEqual({ profile: 'p2s', failAt: 41 });
    expect(db.select().from(printerGrants).all().every((g) => g.userId === 'u1' && g.role === 'owner')).toBe(true);
    expect(seedSimulatorsIfEmpty(db, key, bus)).toEqual([]);
  });

  it('seeds only on the first run: deleting the demo printers does not bring them back', () => {
    expect(seedSimulatorsIfEmpty(db, key, bus)).toHaveLength(3);
    db.delete(printers).run();
    expect(seedSimulatorsIfEmpty(db, key, bus)).toEqual([]);
    expect(db.select().from(printers).all()).toHaveLength(0);
  });

  it('POST /api/setup seeds and starts sims when enabled; not when disabled', async () => {
    ({ app } = await testApp({ simulators: true }));
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'root', password: 'correct horse battery' } });
    expect(res.statusCode).toBe(201);
    const rows = (app as FastifyInstance).db.select().from(printers).all();
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(app.drivers.get(r.id)).toBeDefined();
    await app.close();
    app = undefined;
    ({ app } = await testApp());
    await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'root', password: 'correct horse battery' } });
    expect(app.db.select().from(printers).all()).toHaveLength(0);
  });

  it('printer create/delete routes start and stop drivers', async () => {
    ({ app } = await testApp());
    const pw = 'correct horse battery';
    await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'root', password: pw } });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'root', password: pw } });
    const cookie = `ph_session=${login.cookies.find((c) => c.name === 'ph_session')!.value}`;
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json<{ id: string }>();
    const created = await app.inject({
      method: 'POST', url: '/api/printers', headers: { cookie },
      payload: { name: 'S', driver: 'sim', config: { profile: 'p2s' }, ownerUserIds: [me.id] },
    });
    const id = created.json<{ id: string }>().id;
    expect(app.drivers.get(id)).toBeDefined();
    await app.inject({ method: 'DELETE', url: `/api/printers/${id}`, headers: { cookie } });
    expect(app.drivers.get(id)).toBeUndefined();
  });
});

function fakeDriver(id: string): PrinterDriver {
  const snap: PrinterSnapshot = { ...offlineSnapshot(id), state: 'idle' };
  return {
    printerId: id,
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    snapshot: () => snap,
    command: vi.fn(async () => {}),
    onSnapshot: () => () => {},
  };
}

describe('DriverManager.reload never rejects', () => {
  it('logs and resolves when the database throws', async () => {
    const broken = { select: () => { throw new Error('db down'); } } as unknown as Db;
    mgr = new DriverManager(broken, bus, { sim: simDriverFactory }, key, silent);
    await expect(mgr.reload('whatever')).resolves.toBeUndefined();
    expect(silent.error).toHaveBeenCalledWith(expect.objectContaining({ printerId: 'whatever' }), expect.any(String));
  });
});
