import { beforeEach, describe, expect, it, vi } from 'vitest';
import { count, eq } from 'drizzle-orm';
import { offlineSnapshot } from '@printhub/drivers';
import type { Hotend, PrinterSnapshot } from '@printhub/shared';
import { EventBus } from '../src/bus/event-bus.js';
import { openDb, type Db } from '../src/db/client.js';
import { hotendSamples, printers } from '../src/db/schema.js';
import { HotendLog } from '../src/telemetry/hotend-log.js';

const P = 'printer-1';
const HOUR = 3_600_000;
let db: Db;
let bus: EventBus;
let log: HotendLog;
let now: number;

const hotend = (serial: string, over: Partial<Hotend> = {}): Hotend => ({
  serial, mountedOn: null, typeCode: 'HS01', diameterMm: 0.4, runtimeS: 1000, filamentId: null, colorHex: null,
  raw: { tm: 350, wear: 0, stat: 0 }, ...over,
});
const feed = (hotends: Hotend[], state: PrinterSnapshot['state'] = 'idle', printerId = P) =>
  bus.publish({ type: 'snapshot', snapshot: { ...offlineSnapshot(printerId), state, hotends } });
const rows = () => db.select({ n: count() }).from(hotendSamples).get()!.n;

beforeEach(() => {
  db = openDb(':memory:');
  db.insert(printers).values({ id: P, name: 'H2C', driver: 'sim', createdAt: 1 }).run();
  bus = new EventBus();
  now = 1_000 * HOUR;
  log = new HotendLog(db, bus, () => now);
});

describe('HotendLog', () => {
  it('records a hotend when first seen and returns it with its history', () => {
    feed([hotend('A', { mountedOn: 0, runtimeS: 7200, filamentId: 'GFG00', colorHex: '#688197' })]);
    expect(log.views(P)).toEqual([{
      serial: 'A', mountedOn: 0, typeCode: 'HS01', diameterMm: 0.4, runtimeS: 7200, filamentId: 'GFG00', colorHex: '#688197',
      raw: { tm: 350, wear: 0, stat: 0 }, firstSeenAt: now, lastSeenAt: now, history: [{ at: now, runtimeS: 7200 }],
    }]);
  });

  it('adds a row only when runtime moves on 6 minutes or the hotend changes; otherwise notes when it was seen, hourly', () => {
    feed([hotend('A', { runtimeS: 1000 })]);
    now += 1000;
    feed([hotend('A', { runtimeS: 1359 })]);
    expect(rows()).toBe(1);
    feed([hotend('A', { runtimeS: 1360 })]);
    expect(rows()).toBe(2);
    feed([hotend('A', { runtimeS: 1360, mountedOn: 1 })]);
    expect(rows()).toBe(3);
    feed([hotend('A', { runtimeS: 1360, mountedOn: 1, raw: { tm: 1, wear: 2, stat: 3 } })]);
    expect(rows()).toBe(3);
    const seen = now;
    now += HOUR - 1;
    feed([hotend('A', { runtimeS: 1360, mountedOn: 1 })]);
    expect(log.views(P)[0]?.lastSeenAt).toBe(seen);
    now += 1;
    feed([hotend('A', { runtimeS: 1360, mountedOn: 1 })]);
    expect(rows()).toBe(3);
    expect(log.views(P)[0]?.lastSeenAt).toBe(now);
    feed([hotend('A', { runtimeS: 10, mountedOn: 1 })]); // counter reset
    expect(rows()).toBe(4);
  });

  it('ignores offline snapshots and keeps state across a restart', () => {
    feed([hotend('A')], 'offline');
    expect(rows()).toBe(0);
    feed([hotend('A', { runtimeS: 1000 })]);
    log.close();
    log = new HotendLog(db, bus, () => now);
    const load = vi.spyOn(log as unknown as { load: () => unknown }, 'load');
    for (let i = 0; i < 20; i++) feed([hotend('A', { runtimeS: 1100 })]);
    expect(rows()).toBe(1);
    expect(load).toHaveBeenCalledTimes(1); // read once after the restart, then from memory
  });

  it('counts a serial once per snapshot', () => {
    feed([hotend('A', { runtimeS: 1000 }), hotend('A', { runtimeS: 5000, mountedOn: 1 })]);
    expect(rows()).toBe(1);
  });

  it('keeps a hotend that is no longer reported and sorts most used first', () => {
    feed([hotend('A', { runtimeS: 100 }), hotend('B', { runtimeS: 9000 }), hotend('C', { runtimeS: null })]);
    now += 1000;
    feed([hotend('B', { runtimeS: 9000 })]);
    const v = log.views(P);
    expect(v.map((h) => h.serial)).toEqual(['B', 'A', 'C']);
    expect(v.find((h) => h.serial === 'C')?.history).toEqual([]);
  });

  it('caps the serial numbers a printer can add, without a query per refused serial', () => {
    feed(Array.from({ length: 32 }, (_, i) => hotend(`S${i}`)));
    feed(Array.from({ length: 32 }, (_, i) => hotend(`T${i}`)));
    expect(rows()).toBe(64);
    const load = vi.spyOn(log as unknown as { load: () => unknown }, 'load');
    for (let i = 0; i < 10; i++) feed(Array.from({ length: 32 }, (_, j) => hotend(`U${i}-${j}`)));
    expect(rows()).toBe(64);
    expect(load).not.toHaveBeenCalled();
  });

  it('keeps hotends per printer and forgets them with the printer', () => {
    db.insert(printers).values({ id: 'p2', name: 'P2S', driver: 'sim', createdAt: 1 }).run();
    feed([hotend('A')]);
    feed([hotend('A', { runtimeS: 5 })], 'idle', 'p2');
    expect(log.views(P)[0]?.runtimeS).toBe(1000);
    expect(log.views('p2')[0]?.runtimeS).toBe(5);
    db.delete(printers).where(eq(printers.id, 'p2')).run();
    bus.publish({ type: 'printerRemoved', printerId: 'p2' });
    expect(log.views('p2')).toEqual([]);
  });

  it('keeps at most 5000 rows per hotend, always including its first', () => {
    const first = now;
    for (let i = 0; i < 5100; i++) {
      now += HOUR;
      feed([hotend('A', { runtimeS: 1000 + i * 400 })]);
    }
    expect(rows()).toBe(5000);
    const v = log.views(P)[0]!;
    expect(v.firstSeenAt).toBe(first + HOUR);
    expect(v.history).toHaveLength(120);
  });
});
