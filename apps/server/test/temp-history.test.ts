import { afterEach, describe, expect, it, vi } from 'vitest';
import { offlineSnapshot } from '@printhub/drivers';
import type { PrinterSnapshot } from '@printhub/shared';
import { EventBus } from '../src/bus/event-bus.js';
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
