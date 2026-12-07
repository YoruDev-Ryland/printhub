import { describe, expect, it, vi } from 'vitest';
import { Outbox, type Delivery } from '../src/notifications/outbox.js';
import type { SendResult } from '../src/notifications/senders.js';

const OK: SendResult = { ok: true };
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function setup() {
  const warn = vi.fn();
  const error = vi.fn();
  const sleeps: Array<{ ms: number; resolve: () => void }> = [];
  const sleep = (ms: number) => new Promise<void>((resolve) => sleeps.push({ ms, resolve }));
  const outbox = new Outbox({ log: { warn, error }, sleep });
  return { outbox, warn, error, sleeps };
}
const delivery = (send: () => Promise<SendResult>, over: Partial<Delivery> = {}): Delivery => ({ channel: 'discord', target: 'install', send, ...over });
const deferred = () => {
  let resolve!: (r: SendResult) => void;
  const promise = new Promise<SendResult>((r) => (resolve = r));
  return { promise, resolve };
};

describe('outbox', () => {
  it('delivers in order', async () => {
    const { outbox } = setup();
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) outbox.push(delivery(async () => (seen.push(i), OK)));
    await outbox.drain();
    expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('runs at most 4 at once', async () => {
    const { outbox } = setup();
    const gates = Array.from({ length: 6 }, deferred);
    let active = 0;
    let peak = 0;
    gates.forEach((g) =>
      outbox.push(
        delivery(async () => {
          peak = Math.max(peak, ++active);
          const r = await g.promise;
          active--;
          return r;
        }),
      ),
    );
    await flush();
    expect(active).toBe(4);
    gates.forEach((g) => g.resolve(OK));
    await outbox.drain();
    expect(peak).toBe(4);
  });

  it('retries after 5, 30 and 120 s, then gives up with one warn', async () => {
    const { outbox, warn, sleeps } = setup();
    const send = vi.fn(async (): Promise<SendResult> => ({ ok: false, retry: true, reason: 'status', status: 503 }));
    outbox.push(delivery(send, { printerId: 'p1' }));
    for (const ms of [5_000, 30_000, 120_000]) {
      await flush();
      expect(sleeps.map((s) => s.ms)).toContain(ms);
      sleeps.shift()!.resolve();
    }
    await outbox.drain();
    expect(send).toHaveBeenCalledTimes(4);
    expect(sleeps).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toEqual({ channel: 'discord', target: 'install', printerId: 'p1', status: 503 });
  });

  it('honours retryAfterMs', async () => {
    const { outbox, sleeps } = setup();
    const results: SendResult[] = [{ ok: false, retry: true, reason: 'status', status: 429, retryAfterMs: 2500 }, OK];
    outbox.push(delivery(async () => results.shift()!));
    await flush();
    expect(sleeps[0]!.ms).toBe(2500);
    sleeps[0]!.resolve();
    await outbox.drain();
  });

  it('caps a long retry wait', async () => {
    const { outbox, sleeps } = setup();
    const results: SendResult[] = [{ ok: false, retry: true, reason: 'status', status: 429, retryAfterMs: 600_000 }, OK];
    outbox.push(delivery(async () => results.shift()!));
    await flush();
    expect(sleeps[0]!.ms).toBe(60_000);
    sleeps[0]!.resolve();
    await outbox.drain();
  });

  it('does not retry a permanent failure', async () => {
    const { outbox, warn, sleeps } = setup();
    const send = vi.fn(async (): Promise<SendResult> => ({ ok: false, retry: false, reason: 'status', status: 404 }));
    outbox.push(delivery(send, { channel: 'ntfy', target: 'user', userId: 'u1' }));
    await outbox.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(sleeps).toHaveLength(0);
    expect(warn.mock.calls[0]![0]).toEqual({ channel: 'ntfy', target: 'user', userId: 'u1', status: 404 });
  });

  it("a hanging endpoint doesn't delay others", async () => {
    const { outbox, sleeps } = setup();
    const gates = Array.from({ length: 4 }, deferred);
    gates.forEach((g) => outbox.push(delivery(() => g.promise, { target: 'printer', printerId: 'slow' })));
    const fifth = vi.fn(async () => OK);
    outbox.push(delivery(fifth, { channel: 'ntfy', target: 'user', userId: 'u2' }));
    await flush();
    expect(fifth).not.toHaveBeenCalled();
    gates[0]!.resolve({ ok: false, retry: true, reason: 'timeout' });
    await flush();
    expect(fifth).toHaveBeenCalledTimes(1);
    expect(sleeps.map((s) => s.ms)).toEqual([5_000]);
    gates.slice(1).forEach((g) => g.resolve({ ok: false, retry: true, reason: 'timeout' }));
    await flush();
    expect(sleeps).toHaveLength(4);
    outbox.close();
  });

  it('is bounded', async () => {
    const { outbox, warn } = setup();
    const gate = deferred();
    const ran: number[] = [];
    for (let i = 0; i < 505; i++) {
      outbox.push(delivery(async () => (ran.push(i), i < 4 ? (await gate.promise) : OK), { printerId: `p${i}` }));
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toEqual([{ channel: 'discord', target: 'install', printerId: 'p4' }, 'notification dropped: outbox full']);
    outbox.push(delivery(async () => OK, { printerId: 'x' }));
    expect(warn).toHaveBeenCalledTimes(2);
    gate.resolve(OK);
    await outbox.drain();
    expect(ran).not.toContain(4);
    expect(ran).not.toContain(5);
    expect(ran).toContain(6);
  });

  it('counts deliveries waiting for a retry toward the bound', async () => {
    const { outbox, warn, sleeps } = setup();
    const send = vi.fn(async (): Promise<SendResult> => ({ ok: false, retry: true, reason: 'status', status: 503 }));
    for (let i = 0; i < 1200; i++) outbox.push(delivery(send));
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(sleeps.length).toBeLessThanOrEqual(500);
    expect(sleeps.length).toBeGreaterThan(0);
    expect(warn.mock.calls.some((c) => c[1] === 'notification dropped: outbox full')).toBe(true);
    outbox.close();
  });

  it('failure logs carry no URL', async () => {
    const { outbox, warn, error } = setup();
    const secret = 'https://discord.com/api/webhooks/123/SECRET-TOKEN';
    outbox.push(delivery(async () => ({ ok: false, retry: false, reason: 'status', status: 400 })));
    outbox.push(
      delivery(async () => {
        throw new Error(`boom ${secret}`);
      }),
    );
    await outbox.drain();
    const logged = JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
    expect(warn).toHaveBeenCalled();
    expect(logged).not.toContain('SECRET-TOKEN');
    expect(logged).not.toContain('discord.com');
  });

  it('push never throws, even if send throws synchronously', async () => {
    const { outbox } = setup();
    const next = vi.fn(async () => OK);
    expect(() =>
      outbox.push(
        delivery(() => {
          throw new Error('sync');
        }),
      ),
    ).not.toThrow();
    outbox.push(delivery(next));
    await outbox.drain();
    expect(next).toHaveBeenCalled();
  });

  it('close stops retries and releases drain', async () => {
    const { outbox, sleeps } = setup();
    const send = vi.fn(async (): Promise<SendResult> => ({ ok: false, retry: true, reason: 'network' }));
    outbox.push(delivery(send));
    await flush();
    outbox.close();
    sleeps[0]!.resolve();
    await outbox.drain();
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    outbox.push(delivery(send));
    expect(send).toHaveBeenCalledTimes(1);
  });
});
