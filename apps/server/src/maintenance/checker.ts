import { eq } from 'drizzle-orm';
import type { BusEvent, EventBus } from '../bus/event-bus.js';
import type { Db } from '../db/client.js';
import { printers } from '../db/schema.js';
import { maintenanceEvent, type NotifyEvent } from '../notifications/format.js';
import type { Logger } from '../notifications/outbox.js';
import { hasMark, taskMarkKey } from './marks.js';
import { printerTaskStates } from './query.js';

const HOUR_MS = 3_600_000;

/** Job outcomes that add print hours or prints. */
const WORN = new Set(['finished', 'failed', 'cancelled']);

/**
 * Finds maintenance tasks that are due or overdue and asks for a reminder for each. Checks a printer when one
 * of its prints ends or its tasks change, and every printer on start and every hour (day-based tasks fall due
 * with time alone).
 *
 * The mark key names the task, the cycle (`lastDoneAt`) and the state, so each cycle reminds once on becoming
 * due and once on becoming overdue, and marking a task done starts a fresh cycle.
 */
export class MaintenanceChecker {
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly notify: (event: NotifyEvent, markKey: string) => void;
  private readonly publicUrl: string | null;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly sweepMs: number;

  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: {
    db: Db;
    bus: EventBus;
    notify: (event: NotifyEvent, markKey: string) => void;
    publicUrl: string | null;
    log: Logger;
    now?: () => number;
    sweepMs?: number;
  }) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.notify = opts.notify;
    this.publicUrl = opts.publicUrl;
    this.log = opts.log;
    this.now = opts.now ?? (() => Date.now());
    this.sweepMs = opts.sweepMs ?? HOUR_MS;
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.bus.subscribe((e) => this.onEvent(e));
    this.timer = setInterval(() => this.sweep(), this.sweepMs);
    this.timer.unref();
    this.sweep();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Checks every printer; one that fails is logged and skipped. */
  sweep(): void {
    let ids: string[];
    try {
      ids = this.db.select({ id: printers.id }).from(printers).all().map((p) => p.id);
    } catch (err) {
      this.log.error({ err }, 'maintenance check failed');
      return;
    }
    for (const id of ids) this.check(id);
  }

  private onEvent(e: BusEvent): void {
    if (e.type === 'job' && WORN.has(e.job.status)) this.check(e.printerId);
    else if (e.type === 'maintenanceChanged') this.check(e.printerId);
  }

  private check(printerId: string): void {
    try {
      const printer = this.db.select({ id: printers.id, name: printers.name }).from(printers).where(eq(printers.id, printerId)).get();
      if (!printer) return;
      const at = this.now();
      for (const t of printerTaskStates(this.db, printerId, at)) {
        if (t.state !== 'due' && t.state !== 'overdue') continue;
        // A cycle that already reached overdue (and then had its interval raised) doesn't step back to due.
        if (t.state === 'due' && hasMark(this.db, taskMarkKey(t.id, t.lastDoneAt, 'overdue'))) continue;
        const event = maintenanceEvent({
          printer,
          task: { name: t.name, unit: t.unit, every: t.every, used: t.used, state: t.state },
          publicUrl: this.publicUrl,
          at,
        });
        this.notify(event, taskMarkKey(t.id, t.lastDoneAt, t.state));
      }
    } catch (err) {
      this.log.error({ err, printerId }, 'maintenance check failed');
    }
  }
}
