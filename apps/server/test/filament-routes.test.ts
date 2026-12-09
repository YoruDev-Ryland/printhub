import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { offlineSnapshot, type DriverCommand, type DriverFactory, type PrinterDriver } from '@printhub/drivers';
import type { ConsoleLine, PrinterSnapshot } from '@printhub/shared';
import type { BusEvent } from '../src/bus/event-bus.js';
import type { Db } from '../src/db/client.js';
import { auditLog, printerGrants, printers, users } from '../src/db/schema.js';
import { testApp } from './helpers.js';

const PASSWORD = 'correct horse battery';
const P = 'p-klipper';

let app: FastifyInstance;
let db: Db;
let events: BusEvent[] = [];
let commands: DriverCommand[] = [];
let emit: (s: PrinterSnapshot) => void = () => {};
let say: (lines: ConsoleLine[], reset: boolean) => void = () => {};

/** A Klipper-like printer: two toolheads that say nothing about what is left, a console, and usage in grams. */
function state(usedG: number | null = null, remainingPct: number | null = null): PrinterSnapshot {
  const base = offlineSnapshot(P);
  return {
    ...base,
    state: usedG === null ? 'idle' : 'printing',
    slots: [0, 1].map((i) => ({
      id: `tool-${i}`,
      source: { kind: 'toolhead' as const, unit: i },
      material: null,
      colorHex: null,
      remainingPct,
      brand: null,
      feedsTool: i,
      active: i === 0,
    })),
    job: usedG === null ? null : { fileName: 'a.gcode', progressPct: 1, layer: 1, totalLayers: 9, zMm: 1, elapsedS: 1, remainingS: 9, filamentUsedG: usedG },
    capabilities: { ...base.capabilities, commands: { ...base.capabilities.commands, gcode: true, excludeObject: true } },
  };
}

let current = state();
const factory: DriverFactory = ({ id }): PrinterDriver => ({
  printerId: id,
  start: async () => {},
  stop: async () => {},
  snapshot: () => current,
  command: async (cmd) => void commands.push(cmd),
  onSnapshot: (l) => {
    emit = (s) => {
      current = s;
      l(s);
    };
    return () => {};
  },
  consoleLines: () => [{ t: 1, kind: 'response', text: '// ready' }],
  onConsole: (l) => {
    say = l;
    return () => {};
  },
});

afterEach(async () => {
  await app?.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;
const idOf = (username: string) => db.select({ id: users.id }).from(users).where(eq(users.username, username)).get()!.id;

/** alice owns the printer, bob operates it, carol only views it. */
async function boot() {
  current = state();
  commands = [];
  ({ app, db } = await testApp({}, { driverFactories: { sim: factory } }));
  events = [];
  app.bus.subscribe((e) => events.push(e));
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const alice = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } }));
  const add = async (username: string) => {
    const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: alice }, payload: {} });
    return cookieOf(await app.inject({ method: 'POST', url: `/api/invites/${inv.json().token}/accept`, payload: { username, password: PASSWORD } }));
  };
  const bob = await add('bob');
  const carol = await add('carol');
  db.insert(printers).values({ id: P, name: 'C5P', driver: 'sim', createdAt: 0 }).run();
  for (const [u, role] of Object.entries({ alice: 'owner', bob: 'operator', carol: 'viewer' } as const)) {
    db.insert(printerGrants).values({ printerId: P, userId: idOf(u), role, estop: false }).run();
  }
  await app.drivers.reload(P);
  return { alice, bob, carol };
}

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', cookie: string, url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const spool = { material: 'PETG', colorHex: '#aa5500', brand: null, capacityG: 1000, remainingG: 800 };
const slot0 = () => app.drivers.get(P)!.snapshot().slots[0]!;
const lastAudit = () => {
  const row = db.select().from(auditLog).all().at(-1)!;
  return { action: row.action, detail: JSON.parse(row.detailJson ?? 'null') as unknown };
};

describe('spools', () => {
  it('an operator sets a spool: every snapshot shows it from then on, and printing counts it down', async () => {
    const { bob } = await boot();
    expect((await call('PUT', bob, `/api/printers/${P}/spools/tool-0`, spool)).statusCode).toBe(204);
    expect(slot0()).toMatchObject({ material: 'PETG', colorHex: '#aa5500', remainingG: 800, capacityG: 1000, remainingPct: 80 });
    const published = events.filter((e) => e.type === 'snapshot').at(-1);
    expect(published?.type === 'snapshot' && published.snapshot.slots[0]!.remainingG).toBe(800);
    expect(lastAudit()).toEqual({ action: 'spool_set', detail: { slotId: 'tool-0', capacityG: 1000, remainingG: 800 } });
    emit(state(0));
    emit(state(25.5));
    expect(slot0().remainingG).toBe(774.5);
  });

  it('a viewer cannot set one; a slot the printer counts itself, or does not report, is refused', async () => {
    const { bob, carol } = await boot();
    expect((await call('PUT', carol, `/api/printers/${P}/spools/tool-0`, spool)).statusCode).toBe(403);
    expect((await call('PUT', bob, `/api/printers/${P}/spools/tool-9`, spool)).statusCode).toBe(409);
    emit(state(null, 40));
    expect((await call('PUT', bob, `/api/printers/${P}/spools/tool-0`, spool)).statusCode).toBe(409);
    expect((await call('PUT', bob, `/api/printers/${P}/spools/tool-1`, { ...spool, remainingG: 1200 })).statusCode).toBe(400);
  });

  it('removing a spool stops the count and gives the slot back to the printer', async () => {
    const { bob } = await boot();
    await call('PUT', bob, `/api/printers/${P}/spools/tool-0`, spool);
    expect((await call('DELETE', bob, `/api/printers/${P}/spools/tool-0`)).statusCode).toBe(204);
    expect(slot0()).toMatchObject({ material: null, remainingPct: null });
    expect(slot0().remainingG).toBeUndefined();
  });
});

describe('console', () => {
  it('only an owner reads the console, and its new lines go out on the bus', async () => {
    const { alice, bob } = await boot();
    expect((await call('GET', alice, `/api/printers/${P}/console`)).json()).toEqual({ lines: [{ t: 1, kind: 'response', text: '// ready' }] });
    expect((await call('GET', bob, `/api/printers/${P}/console`)).statusCode).toBe(403);
    say([{ t: 2, kind: 'response', text: 'ok' }], false);
    expect(events.at(-1)).toEqual({ type: 'console', printerId: P, reset: false, lines: [{ t: 2, kind: 'response', text: 'ok' }] });
  });

  it('only an owner sends G-code, runs a macro or leaves a part out; the audit log keeps what was sent', async () => {
    const { alice, bob } = await boot();
    for (const cmd of [{ kind: 'gcode', script: 'G28' }, { kind: 'macro', name: 'PARK' }, { kind: 'excludeObject', name: 'cube' }]) {
      expect((await call('POST', bob, `/api/printers/${P}/commands`, cmd)).statusCode).toBe(403);
    }
    expect(commands).toEqual([]);
    expect((await call('POST', alice, `/api/printers/${P}/commands`, { kind: 'gcode', script: '  G28 X  ' })).statusCode).toBe(202);
    expect(commands).toEqual([{ kind: 'gcode', script: 'G28 X' }]);
    expect(lastAudit()).toEqual({ action: 'printer_command', detail: { kind: 'gcode', script: 'G28 X' } });
    expect((await call('POST', alice, `/api/printers/${P}/commands`, { kind: 'macro', name: 'PARK' })).statusCode).toBe(202);
    expect(lastAudit()).toEqual({ action: 'printer_command', detail: { kind: 'macro', name: 'PARK' } });
    expect((await call('POST', alice, `/api/printers/${P}/commands`, { kind: 'gcode', script: '   ' })).statusCode).toBe(400);
  });
});
