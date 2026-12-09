import { describe, expect, it } from 'vitest';
import { offlineSnapshot } from '@printhub/drivers';
import type { PrinterSnapshot } from '@printhub/shared';
import { EventBus } from '../src/bus/event-bus.js';
import { ACTIVE_MAX_AGE_MS, FrameKeeper, IDLE_MAX_AGE_MS, RETRY_AFTER_MS } from '../src/cameras/keeper.js';

const snap = (id: string, state: PrinterSnapshot['state'], cameras = 1): PrinterSnapshot => {
  const base = offlineSnapshot(id);
  return {
    ...base,
    state,
    capabilities: { ...base.capabilities, cameras: Array.from({ length: cameras }, (_, i) => ({ id: `cam${i}`, label: `Camera ${i}` })) },
  };
};

function setup(opts: { fail?: boolean } = {}) {
  let now = 1_000_000;
  const bus = new EventBus();
  const kept = new Map<string, { jpeg: Buffer; at: number }>();
  const fetched: string[] = [];
  const cameras = {
    latestFrame: (p: string, c: string) => kept.get(`${p}/${c}`) ?? null,
    frame: async (p: string, c: string) => {
      fetched.push(`${p}/${c}`);
      if (opts.fail) throw new Error('unavailable');
      kept.set(`${p}/${c}`, { jpeg: Buffer.from('x'), at: now });
      return Buffer.from('x');
    },
  };
  const keeper = new FrameKeeper(cameras, bus, () => now);
  keeper.start();
  const settle = () => new Promise((r) => setImmediate(r));
  return { bus, keeper, fetched, settle, advance: (ms: number) => (now += ms) };
}

describe('FrameKeeper', () => {
  it('fetches a frame as soon as a camera appears, then once a minute while printing', async () => {
    const { bus, keeper, fetched, settle, advance } = setup();
    bus.publish({ type: 'snapshot', snapshot: snap('p', 'printing') });
    await settle();
    expect(fetched).toEqual(['p/cam0']);
    advance(ACTIVE_MAX_AGE_MS - 1);
    keeper.check();
    await settle();
    expect(fetched).toHaveLength(1);
    advance(1);
    keeper.check();
    await settle();
    expect(fetched).toHaveLength(2);
    keeper.stop();
  });

  it('refreshes an idle printer every five minutes and leaves offline ones alone', async () => {
    const { bus, keeper, fetched, settle, advance } = setup();
    bus.publish({ type: 'snapshot', snapshot: snap('idle', 'idle') });
    bus.publish({ type: 'snapshot', snapshot: snap('off', 'offline') });
    await settle();
    expect(fetched).toEqual(['idle/cam0']);
    advance(ACTIVE_MAX_AGE_MS * 2);
    keeper.check();
    await settle();
    expect(fetched).toHaveLength(1);
    advance(IDLE_MAX_AGE_MS);
    keeper.check();
    await settle();
    expect(fetched).toEqual(['idle/cam0', 'idle/cam0']);
    keeper.stop();
  });

  it('waits before asking a failing camera again, and forgets removed printers', async () => {
    const { bus, keeper, fetched, settle, advance } = setup({ fail: true });
    bus.publish({ type: 'snapshot', snapshot: snap('p', 'printing') });
    await settle();
    keeper.check();
    await settle();
    expect(fetched).toHaveLength(1);
    advance(RETRY_AFTER_MS);
    keeper.check();
    await settle();
    expect(fetched).toHaveLength(2);
    bus.publish({ type: 'printerRemoved', printerId: 'p' });
    advance(RETRY_AFTER_MS);
    keeper.check();
    await settle();
    expect(fetched).toHaveLength(2);
    keeper.stop();
  });
});
