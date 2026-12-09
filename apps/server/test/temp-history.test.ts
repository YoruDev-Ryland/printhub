import { afterEach, describe, expect, it, vi } from 'vitest';
import { offlineSnapshot } from '@printhub/drivers';
import type { PrinterSnapshot } from '@printhub/shared';
import { EventBus } from '../src/bus/event-bus.js';
import { openDb } from '../src/db/client.js';
import { printers, tempSamples } from '../src/db/schema.js';
import { TempHistory } from '../src/telemetry/temp-history.js';

function snap(id: string, bed: number): PrinterSnapshot {
  return {
    ...offlineSnapshot(id),
    state: 'idle',
    bed: { current: bed, target: 60 },
    chamber: null,
    tools: [{ index: 0, label: 'T0', nozzleDiameterMm: 0.4, temp: { current: bed + 100, target: 210 }, active: true, slotId: null }],
  };
}

function setup() {
  let now = 1_000_000;
  const bus = new EventBus();
  const history = new TempHistory(bus, () => now);
  const feed = (id: string, bed: number) => bus.publish({ type: 'snapshot', snapshot: snap(id, bed) });
  return { bus, history, feed, advance: (ms: number) => (now += ms) };
}

describe('TempHistory', () => {
  it('keeps at most one sample per 5 s', () => {
    const { history, feed, advance } = setup();
    feed('p', 20);
    advance(1000);
    feed('p', 21);
    advance(1000);
    feed('p', 22);
    expect(history.samples('p')).toHaveLength(1);
    advance(3000);
    feed('p', 23);
    const s = history.samples('p');
    expect(s).toHaveLength(2);
    expect(s[1]).toEqual({
      t: 1_005_000, bed: 23, chamber: null, tools: [123], bedTarget: 60, chamberTarget: null, toolTargets: [210],
    });
  });

  it('keeps 360 samples, dropping the oldest', () => {
    const { history, feed, advance } = setup();
    for (let i = 0; i < 365; i++) {
      feed('p', i);
      advance(5000);
    }
    const s = history.samples('p');
    expect(s).toHaveLength(360);
    expect(s[0]!.bed).toBe(5);
    expect(s.at(-1)!.bed).toBe(364);
  });

  it('drops a printer on printerRemoved, and returns [] for unknown printers', () => {
    const { bus, history, feed } = setup();
    feed('p', 20);
    bus.publish({ type: 'printerRemoved', printerId: 'p' });
    expect(history.samples('p')).toEqual([]);
    expect(history.samples('nope')).toEqual([]);
  });
});

describe('TempHistory sampling of steady printers', () => {
  afterEach(() => vi.useRealTimers());

  function timed() {
    vi.useFakeTimers({ now: 1_000_000 });
    const bus = new EventBus();
    const history = new TempHistory(bus, () => Date.now());
    return { bus, history };
  }

  it('samples the latest snapshot every 5 s when the printer sends nothing new', () => {
    const { bus, history } = timed();
    bus.publish({ type: 'snapshot', snapshot: snap('p', 60) });
    vi.advanceTimersByTime(30_000);
    const s = history.samples('p');
    expect(s.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < s.length; i++) expect(s[i]!.t - s[i - 1]!.t).toBeGreaterThanOrEqual(5_000);
    expect(s.at(-1)!.t).toBeGreaterThan(1_000_000 + 30_000 - 10_000);
    expect(s.every((x) => x.bed === 60)).toBe(true);
    history.close();
  });

  it('does not sample offline printers', () => {
    const { bus, history } = timed();
    bus.publish({ type: 'snapshot', snapshot: offlineSnapshot('off') });
    vi.advanceTimersByTime(30_000);
    expect(history.samples('off')).toHaveLength(1);
    history.close();
  });

  it('stops sampling on close', () => {
    const { bus, history } = timed();
    bus.publish({ type: 'snapshot', snapshot: snap('p', 60) });
    history.close();
    vi.advanceTimersByTime(30_000);
    expect(history.samples('p')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps sampling a steady printer only until it is removed', () => {
    const { bus, history } = timed();
    bus.publish({ type: 'snapshot', snapshot: snap('p', 60) });
    bus.publish({ type: 'printerRemoved', printerId: 'p' });
    vi.advanceTimersByTime(30_000);
    expect(history.samples('p')).toEqual([]);
    history.close();
  });
});

describe('TempHistory saved readings', () => {
  const MIN = 60_000;

  function saved() {
    let now = 1_000 * 3_600_000;
    const db = openDb(':memory:');
    db.insert(printers).values({ id: 'p', name: 'P', driver: 'sim', createdAt: 1 }).run();
    const bus = new EventBus();
    const make = () => new TempHistory(bus, () => now, db);
    let history = make();
    const feed = (bed: number, state: PrinterSnapshot['state'] = 'idle') =>
      bus.publish({ type: 'snapshot', snapshot: { ...snap('p', bed), state } });
    return {
      db,
      feed,
      advance: (ms: number) => (now += ms),
      history: () => history,
      restart: () => {
        history.close();
        history = make();
      },
    };
  }

  it('saves one reading a minute and serves the longer ranges from them', () => {
    const { history, feed, advance } = saved();
    for (let i = 0; i < 90; i++) {
      feed(20 + i);
      history().save();
      advance(MIN);
    }
    const sixHours = history().samples('p', '6h');
    expect(sixHours).toHaveLength(90);
    expect(sixHours[0]).toMatchObject({ bed: 20, tools: [120], bedTarget: 60, toolTargets: [210] });
    expect(sixHours.at(-1)!.bed).toBe(109);
    // a week is thinned to one reading per ten minutes
    expect(history().samples('p', '7d')).toHaveLength(9);
    history().close();
  });

  it('after a restart, the live range starts with the saved minutes instead of empty', () => {
    const { history, feed, advance, restart } = saved();
    for (let i = 0; i < 10; i++) {
      feed(30 + i);
      history().save();
      advance(MIN);
    }
    restart();
    expect(history().samples('p').map((s) => s.bed)).toEqual([30, 31, 32, 33, 34, 35, 36, 37, 38, 39]);
    feed(50);
    expect(history().samples('p').map((s) => s.bed)).toEqual([30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 50]);
    history().close();
  });

  it('saves nothing for an offline printer and drops readings older than a week', () => {
    const { db, history, feed, advance } = saved();
    feed(20);
    history().save();
    advance(MIN);
    feed(20, 'offline');
    history().save();
    expect(db.select().from(tempSamples).all()).toHaveLength(1);
    advance(8 * 24 * 3_600_000);
    feed(25);
    history().save();
    expect(db.select().from(tempSamples).all().map((r) => JSON.parse(r.dataJson).bed)).toEqual([25]);
    history().close();
  });
});
