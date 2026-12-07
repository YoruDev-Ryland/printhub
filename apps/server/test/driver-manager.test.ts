import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { simDriverFactory, type DriverFactory } from '@printhub/drivers';
import { EventBus } from '../src/bus/event-bus.js';
import { openDb } from '../src/db/client.js';
import { printers } from '../src/db/schema.js';
import { DriverManager } from '../src/core/driver-manager.js';

afterEach(() => vi.useRealTimers());

function setup() {
  const db = openDb(':memory:');
  db.insert(printers).values({ id: 'p1', name: 'P', driver: 'flaky', configJson: '{}', createdAt: 1 }).run();
  let calls = 0;
  const flaky: DriverFactory = (p) => {
    if (++calls === 1) throw new Error('boom');
    return simDriverFactory({ ...p, config: { profile: 'creator5pro' } });
  };
  const log = { warn: vi.fn(), error: vi.fn() };
  const mgr = new DriverManager(db, new EventBus(), { flaky }, randomBytes(32), log);
  return { mgr, calls: () => calls };
}

describe('DriverManager retry', () => {
  it('retries a driver whose factory threw after 60 s', async () => {
    vi.useFakeTimers();
    const { mgr, calls } = setup();
    await mgr.startAll();
    expect(calls()).toBe(1);
    expect(mgr.get('p1')).toBeUndefined();
    expect(mgr.snapshot('p1')?.state).toBe('offline');
    await vi.advanceTimersByTimeAsync(59_000);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(calls()).toBe(2);
    expect(mgr.get('p1')).toBeDefined();
    await mgr.stopAll();
  });

  it('stopAll clears a pending retry', async () => {
    vi.useFakeTimers();
    const { mgr, calls } = setup();
    await mgr.startAll();
    await mgr.stopAll();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls()).toBe(1);
  });
});
