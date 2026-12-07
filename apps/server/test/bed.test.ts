import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { CommandStateError, type DriverFactory } from '@printhub/drivers';
import type { PrinterSnapshot } from '@printhub/shared';
import { auditLog, printers, users } from '../src/db/schema.js';
import type { BusEvent } from '../src/bus/event-bus.js';
import { bedReady } from '../src/printers/bed.js';
import { testApp } from './helpers.js';
import { stubFactory, type StubDriver } from './support/stub-driver.js';

const PASSWORD = 'correct horse battery';
const snap = (state: PrinterSnapshot['state'], bedClear: boolean) => ({ state, bedClear }) as PrinterSnapshot;

describe('bedReady', () => {
  it('is false without a confirmation, even if the printer says the bed is clear', () => {
    expect(bedReady({ bedConfirmedAt: null, bedUsedAt: null }, snap('idle', true))).toBe(false);
    expect(bedReady({ bedConfirmedAt: null, bedUsedAt: 5 }, snap('idle', true))).toBe(false);
  });
  it('needs the confirmation to be newer than the last use', () => {
    expect(bedReady({ bedConfirmedAt: 5, bedUsedAt: 5 }, snap('idle', true))).toBe(false);
    expect(bedReady({ bedConfirmedAt: 4, bedUsedAt: 5 }, snap('idle', true))).toBe(false);
    expect(bedReady({ bedConfirmedAt: 6, bedUsedAt: 5 }, snap('idle', true))).toBe(true);
    expect(bedReady({ bedConfirmedAt: 6, bedUsedAt: null }, snap('idle', true))).toBe(true);
  });
  it('needs the printer to agree', () => {
    expect(bedReady({ bedConfirmedAt: 6, bedUsedAt: 5 }, snap('idle', false))).toBe(false);
    for (const s of ['printing', 'paused', 'error', 'offline'] as const) {
      expect(bedReady({ bedConfirmedAt: 6, bedUsedAt: 5 }, snap(s, true))).toBe(false);
    }
    expect(bedReady({ bedConfirmedAt: 6, bedUsedAt: 5 }, snap('finished', true))).toBe(true);
  });
});

let app: FastifyInstance;
let dir = '';
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function boot() {
  dir = mkdtempSync(join(tmpdir(), 'printhub-bed-'));
  const s = stubFactory();
  const driverFactories: Record<string, DriverFactory> = { sim: s.factory };
  ({ app } = await testApp({ dataDir: dir }, { driverFactories }));
  await app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'alice', password: PASSWORD } });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: PASSWORD } });
  const cookie = `ph_session=${res.cookies.find((x) => x.name === 'ph_session')!.value}`;
  const aliceId = app.db.select({ id: users.id }).from(users).where(eq(users.username, 'alice')).get()!.id;
  const created = await app.inject({
    method: 'POST',
    url: '/api/printers',
    headers: { cookie },
    payload: { name: 'P', driver: 'sim', config: { profile: 'p2s' }, ownerUserIds: [aliceId] },
  });
  const pid = created.json().id as string;
  const end = Date.now() + 3000;
  while (!app.drivers.get(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  const driver = s.drivers.get(pid) as StubDriver;
  const events: BusEvent[] = [];
  app.bus.subscribe((e) => events.push(e));
  const confirm = () =>
    app.inject({ method: 'POST', url: `/api/printers/${pid}/commands`, headers: { cookie }, payload: { kind: 'confirmBedClear' } });
  const row = () => app.db.select().from(printers).where(eq(printers.id, pid)).get()!;
  return { pid, driver, events, confirm, row };
}

describe('confirmBedClear command', () => {
  it('on an idle printer the driver already calls clear is accepted and recorded', async () => {
    const { driver, events, confirm, row, pid } = await boot();
    driver.set({ state: 'idle', bedClear: true });
    driver.calls.length = 0;
    const res = await confirm();
    expect(res.statusCode).toBe(202);
    expect(row().bedConfirmedAt).not.toBeNull();
    expect(driver.calls).toEqual([]);
    expect(app.db.select().from(auditLog).all().some((a) => a.action === 'printer_command')).toBe(true);
    expect(events).toContainEqual({ type: 'bedConfirmed', printerId: pid });
  });

  it('on a printing printer the confirm goes to the driver, and its refusal records nothing', async () => {
    const { driver, events, confirm, row, pid } = await boot();
    driver.set({ state: 'printing', bedClear: false });
    const before = row().bedConfirmedAt;
    driver.calls.length = 0;
    driver.onCommand = (cmd) => {
      if (cmd.kind === 'confirmBedClear') throw new CommandStateError("Can't confirm the bed while printing");
    };
    const res = await confirm();
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("Can't confirm the bed while printing");
    expect(driver.calls).toEqual([{ kind: 'confirmBedClear' }]);
    expect(row().bedConfirmedAt).toBe(before);
    expect(events.some((e) => e.type === 'bedConfirmed')).toBe(false);
  });

  it('a driver confirm also records and publishes', async () => {
    const { driver, events, confirm, row, pid } = await boot();
    driver.set({ state: 'finished', bedClear: false });
    driver.calls.length = 0;
    const res = await confirm();
    expect(res.statusCode).toBe(202);
    expect(driver.calls).toEqual([{ kind: 'confirmBedClear' }]);
    expect(row().bedConfirmedAt).not.toBeNull();
    expect(events).toContainEqual({ type: 'bedConfirmed', printerId: pid });
  });
});
