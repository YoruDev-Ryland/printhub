import { eq } from 'drizzle-orm';
import type { PrinterSnapshot } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';
import type { Db } from '../db/client.js';
import { printers } from '../db/schema.js';
import { readSecrets } from '../printers/registry.js';
import { offlineSnapshot, type DriverFactory, type PrinterDriver } from '@printhub/drivers';

export interface ManagerLogger {
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/** Builds the hub-side proxy for a printer run by a remote agent (see agents/remote-printer.ts). */
export type RemoteDriverFactory = (printer: {
  id: string;
  driver: string;
  config: unknown;
  secrets: Record<string, string>;
  agentId: string;
}) => PrinterDriver;

/** Sees every snapshot before it is published and may add to it (see filament/spools.ts). */
export interface SnapshotHooks {
  observe(snapshot: PrinterSnapshot): void;
  decorate(snapshot: PrinterSnapshot): PrinterSnapshot;
}

/** A printer whose driver failed to start is tried again after this long. */
const RETRY_MS = 60_000;

interface Running {
  driver: PrinterDriver;
  unsubscribe: () => void;
}

/** Owns driver lifecycles. It is the only place secrets are decrypted; drivers get plain values. */
export class DriverManager {
  private readonly running = new Map<string, Running>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly last = new Map<string, PrinterSnapshot>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
    private readonly factories: Record<string, DriverFactory>,
    private readonly key: Buffer,
    private readonly log: ManagerLogger = console,
    /** Used instead of `factories` when a printer has an agentId. Without it, such printers stay offline. */
    private readonly remote?: RemoteDriverFactory,
    private readonly hooks?: SnapshotHooks,
  ) {}

  async startAll(): Promise<void> {
    this.stopped = false;
    const rows = this.db.select({ id: printers.id }).from(printers).all();
    await Promise.all(rows.map((r) => this.reload(r.id)));
  }

  /** (Re)starts the driver for a printer, or stops it if the printer no longer exists. */
  reload(printerId: string): Promise<void> {
    // Serialise per printer so overlapping reloads cannot leave two drivers running.
    const prev = this.queues.get(printerId) ?? Promise.resolve();
    // Never rejects: callers fire-and-forget, so a failure (e.g. a database error) is logged here instead.
    const next = prev
      .then(() => this.doReload(printerId))
      .catch((err: unknown) => this.log.error({ err, printerId }, 'driver reload failed'));
    this.queues.set(printerId, next);
    void next.finally(() => {
      if (this.queues.get(printerId) === next) this.queues.delete(printerId);
    });
    return next;
  }

  async stopAll(): Promise<void> {
    this.stopped = true;
    for (const id of [...this.retryTimers.keys()]) this.clearRetry(id);
    await Promise.all([...this.queues.values()]);
    await Promise.all([...this.running.keys()].map((id) => this.stopOne(id)));
  }

  /** Why a new printer of this driver kind cannot be created, or null if it can. */
  configProblem(driver: string, config: unknown): string | null {
    const factory = this.factories[driver];
    if (!factory) return `Driver "${driver}" is not available`;
    const result = factory.configSchema?.safeParse(config);
    if (!result || result.success) return null;
    const detail = result.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ');
    return `Invalid config for driver "${driver}": ${detail}`;
  }

  /** Why these secrets are invalid for this driver kind (zod message, never the values), or null. */
  secretsProblem(driver: string, secrets: unknown): string | null {
    const result = this.factories[driver]?.secretsSchema?.safeParse(secrets);
    if (!result || result.success) return null;
    const detail = result.error.issues.map((i) => `${i.path.join('.') || 'secrets'}: ${i.message}`).join('; ');
    return `Invalid secrets for driver "${driver}": ${detail}`;
  }

  get(printerId: string): PrinterDriver | undefined {
    return this.running.get(printerId)?.driver;
  }

  private async stopOne(printerId: string): Promise<void> {
    const r = this.running.get(printerId);
    if (!r) return;
    this.running.delete(printerId);
    r.unsubscribe();
    try {
      await r.driver.stop();
    } catch (err) {
      this.log.warn({ err, printerId }, 'driver stop failed');
    }
  }

  /** Last snapshot published for a printer, including the offline one when its driver failed to start. */
  snapshot(printerId: string): PrinterSnapshot | undefined {
    return this.last.get(printerId);
  }

  /** Publishes the printer's snapshot again: something the hub adds to it changed. */
  republish(printerId: string): void {
    const driver = this.running.get(printerId)?.driver;
    if (driver) this.publish(driver.snapshot());
  }

  private publish(raw: PrinterSnapshot): void {
    let snapshot = raw;
    if (this.hooks) {
      try {
        this.hooks.observe(raw);
        snapshot = this.hooks.decorate(raw);
      } catch (err) {
        this.log.error({ err, printerId: raw.printerId }, 'snapshot hook failed');
      }
    }
    this.last.set(snapshot.printerId, snapshot);
    this.bus.publish({ type: 'snapshot', snapshot });
  }

  /** Marks the printer offline and tries to start its driver again in 60 s (unless it is reloaded or removed first). */
  private offline(printerId: string): void {
    this.publish(offlineSnapshot(printerId));
    this.clearRetry(printerId);
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(printerId);
      void this.reload(printerId);
    }, RETRY_MS);
    timer.unref?.();
    this.retryTimers.set(printerId, timer);
  }

  private clearRetry(printerId: string): void {
    const t = this.retryTimers.get(printerId);
    if (t) clearTimeout(t);
    this.retryTimers.delete(printerId);
  }

  private async doReload(printerId: string): Promise<void> {
    this.clearRetry(printerId);
    await this.stopOne(printerId);
    if (this.stopped) return;
    const row = this.db.select().from(printers).where(eq(printers.id, printerId)).get();
    if (!row) {
      this.last.delete(printerId);
      return;
    }
    let driver: PrinterDriver | undefined;
    try {
      const config: unknown = JSON.parse(row.configJson);
      if (row.agentId) {
        // Remote printer: the agent runs the real driver; the proxy carries its decrypted secrets to it.
        if (!this.remote) throw new Error('Remote agents are not available');
        const secrets = readSecrets(this.db, this.key, printerId);
        driver = this.remote({ id: printerId, driver: row.driver, config, secrets, agentId: row.agentId });
      } else {
        const factory = this.factories[row.driver];
        if (!factory) throw new Error(`No driver registered for "${row.driver}"`);
        const secrets = readSecrets(this.db, this.key, printerId);
        driver = factory({ id: printerId, config, secrets });
      }
      if (this.hooks) {
        // Everything that reads a driver's snapshot directly gets what the hub adds too.
        const { hooks } = this;
        const raw = driver.snapshot.bind(driver);
        driver.snapshot = () => hooks.decorate(raw());
      }
      const offSnapshot = driver.onSnapshot((snapshot) => this.publish(snapshot));
      const offConsole = driver.onConsole?.((lines, reset) => this.bus.publish({ type: 'console', printerId, lines, reset }));
      const unsubscribe = (): void => {
        offSnapshot();
        offConsole?.();
      };
      this.running.set(printerId, { driver, unsubscribe });
      this.publish(driver.snapshot());
      // start() must not wait on the network, but the hub does not depend on that: it runs in the
      // background so a slow or stuck driver can never block a request or the reload queue.
      const started = driver;
      void started
        .start()
        .then(() => {
          if (this.running.get(printerId)?.driver === started) this.publish(started.snapshot());
        })
        .catch((err: unknown) => {
          if (this.running.get(printerId)?.driver !== started) return;
          this.log.error({ err, printerId }, 'driver failed to start; marking printer offline');
          void this.stopOne(printerId).then(() => {
            if (!this.running.has(printerId)) this.offline(printerId);
          });
        });
    } catch (err) {
      this.log.error({ err, printerId }, 'driver failed to start; marking printer offline');
      await this.stopOne(printerId);
      this.offline(printerId);
    }
  }
}
