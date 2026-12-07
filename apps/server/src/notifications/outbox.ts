import type { SendResult } from './senders.js';

export interface Logger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface Delivery {
  channel: 'discord' | 'ntfy';
  target: 'install' | 'printer' | 'user';
  printerId?: string;
  userId?: string;
  send: () => Promise<SendResult>;
}

const CONCURRENCY = 4;
const MAX_PENDING = 500;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
const MAX_RETRY_AFTER_MS = 60_000;

interface Item {
  d: Delivery;
  /** Attempts made so far. */
  attempts: number;
}

/** Only these fields of a delivery ever reach a log line: its closure may hold URLs and tokens. */
const logFields = (d: Delivery, status?: number): Record<string, unknown> => {
  const f: Record<string, unknown> = { channel: d.channel, target: d.target };
  if (d.printerId !== undefined) f.printerId = d.printerId;
  if (d.userId !== undefined) f.userId = d.userId;
  if (status !== undefined) f.status = status;
  return f;
};

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** Background delivery: bounded FIFO, a few at a time, retries scheduled outside the concurrency slots. */
export class Outbox {
  private readonly log: Logger;
  private readonly sleep: (ms: number) => Promise<void>;
  private queue: Item[] = [];
  private inFlight = 0;
  private waiting = 0;
  private closed = false;
  private idle: Array<() => void> = [];

  constructor(opts: { log: Logger; sleep?: (ms: number) => Promise<void> }) {
    this.log = opts.log;
    this.sleep = opts.sleep ?? realSleep;
  }

  push(d: Delivery): void {
    try {
      this.enqueue({ d, attempts: 0 });
    } catch (err) {
      this.safeLog('error', { err }, 'notification handling failed');
    }
  }

  /** Resolves when nothing is pending, waiting for a retry or in flight. */
  drain(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idle.push(resolve));
  }

  /** Stops retries; pending work is dropped. */
  close(): void {
    this.closed = true;
    this.queue = [];
    this.waiting = 0;
    this.notifyIdle();
  }

  private isIdle(): boolean {
    return this.queue.length === 0 && this.inFlight === 0 && this.waiting === 0;
  }

  private notifyIdle(): void {
    if (!this.isIdle()) return;
    const resolvers = this.idle;
    this.idle = [];
    for (const r of resolvers) r();
  }

  private safeLog(level: 'warn' | 'error', obj: object, msg: string): void {
    try {
      this.log[level](obj, msg);
    } catch {
      // Logging must never break delivery.
    }
  }

  private enqueue(item: Item): void {
    if (this.closed) return;
    this.queue.push(item);
    while (this.queue.length + this.waiting > MAX_PENDING && this.queue.length > 0) {
      const dropped = this.queue.shift()!;
      this.safeLog('warn', logFields(dropped.d), 'notification dropped: outbox full');
    }
    this.pump();
  }

  private pump(): void {
    while (!this.closed && this.inFlight < CONCURRENCY && this.queue.length > 0) {
      const item = this.queue.shift()!;
      this.inFlight++;
      void this.run(item);
    }
  }

  private async run(item: Item): Promise<void> {
    let result: SendResult;
    try {
      result = await item.d.send();
    } catch {
      result = { ok: false, retry: false, reason: 'network' };
    }
    item.attempts++;
    this.inFlight--;
    try {
      this.settle(item, result);
    } finally {
      this.pump();
      this.notifyIdle();
    }
  }

  private settle(item: Item, result: SendResult): void {
    if (result.ok) return;
    const delay = RETRY_DELAYS_MS[item.attempts - 1];
    if (result.retry && delay !== undefined && !this.closed) {
      if (this.queue.length + this.waiting >= MAX_PENDING) {
        this.safeLog('warn', logFields(item.d, result.status), 'notification dropped: outbox full');
        return;
      }
      const wait = result.retryAfterMs !== undefined ? Math.min(Math.max(result.retryAfterMs, 0), MAX_RETRY_AFTER_MS) : delay;
      this.waiting++;
      void this.sleep(wait).then(
        () => this.wake(item),
        () => this.wake(item),
      );
      return;
    }
    this.safeLog('warn', logFields(item.d, result.status), 'notification delivery failed');
  }

  private wake(item: Item): void {
    if (this.closed) return;
    this.waiting--;
    try {
      this.enqueue(item);
    } finally {
      this.notifyIdle();
    }
  }
}
