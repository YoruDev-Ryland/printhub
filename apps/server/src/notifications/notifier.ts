import { and, eq, lt, sql } from 'drizzle-orm';
import { AUTH_ERROR_CODE, type JobView, type PrinterSnapshot } from '@printhub/shared';
import type { BusEvent, EventBus } from '../bus/event-bus.js';
import type { Db } from '../db/client.js';
import { files, notificationMarks, printers, users } from '../db/schema.js';
import { activeJob, isActive, latestJob } from '../jobs/registry.js';
import { forgetOrphanTaskMarks, MAINT_MARK_PREFIX } from '../maintenance/marks.js';
import type { QueueDispatcher } from '../queue/dispatcher.js';
import type { EntryRow } from '../queue/eligibility.js';
import { pendingEntries } from '../queue/registry.js';
import { awaitingApproval } from '../queue/view.js';
import { approvalEvent, bedEvent, errorEvent, failedEvent, finishedEvent, pausedEvent, type NotifyEvent } from './format.js';
import type { Logger, Outbox } from './outbox.js';
import { targetsFor } from './recipients.js';
import type { FetchFn } from './senders.js';

/** Marks older than this are forgotten at start. */
const MARK_TTL_MS = 30 * 24 * 60 * 60_000;
/** A Printhub pause this recent explains the printer pausing. */
const PAUSE_ACTOR_MS = 60_000;

type State = PrinterSnapshot['state'];

/**
 * Turns what happens on the bus (job outcomes, printers pausing or failing) and in the queue (bed and approval
 * waits) into notification events, and hands their deliveries to the outbox.
 *
 * Bus handlers only read the database and build events: they never wait, and nothing they throw reaches the
 * publisher. Bed, approval and maintenance notifications are recorded as marks so a restart does not send them again.
 */
export class Notifier {
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly key: Buffer;
  private readonly outbox: Outbox;
  private readonly fetchFn: FetchFn;
  private readonly publicUrl: string | null;
  private readonly log: Logger;
  private readonly queue: Pick<QueueDispatcher, 'candidatesFor'>;
  private readonly now: () => number;

  private unsubscribe: (() => void) | null = null;
  private scan: ReturnType<typeof setImmediate> | null = null;
  /** Last state seen per printer, and when that snapshot arrived. */
  private readonly prev = new Map<string, { state: State; at: number }>();
  /** The last Printhub pause per printer. */
  private readonly pauses = new Map<string, { userId: string; at: number }>();
  /** The bed mark last recorded per printer, so a wait seen on every pass costs no write. */
  private readonly bedKeys = new Map<string, string>();

  constructor(deps: {
    db: Db;
    bus: EventBus;
    key: Buffer;
    outbox: Outbox;
    fetchFn: FetchFn;
    publicUrl: string | null;
    log: Logger;
    /** Where queue entries could run, for the approval scan. */
    queue: Pick<QueueDispatcher, 'candidatesFor'>;
    now?: () => number;
  }) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.key = deps.key;
    this.outbox = deps.outbox;
    this.fetchFn = deps.fetchFn;
    this.publicUrl = deps.publicUrl;
    this.log = deps.log;
    this.queue = deps.queue;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Forgets marks older than 30 days, except maintenance reminders (kept for the task's whole cycle, however
   * long; only those of tasks that no longer exist go), and subscribes to the bus.
   */
  start(): void {
    if (this.unsubscribe) return;
    try {
      const maint = MAINT_MARK_PREFIX;
      this.db
        .delete(notificationMarks)
        .where(
          and(
            lt(notificationMarks.at, this.now() - MARK_TTL_MS),
            sql`substr(${notificationMarks.key}, 1, ${maint.length}) <> ${maint}`,
          ),
        )
        .run();
      forgetOrphanTaskMarks(this.db);
    } catch (err) {
      this.log.error({ err }, 'could not prune notification marks');
    }
    this.unsubscribe = this.bus.subscribe((e) => this.onEvent(e));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.scan) clearImmediate(this.scan);
    this.scan = null;
    this.prev.clear();
    this.pauses.clear();
    this.bedKeys.clear();
  }

  /**
   * Dispatcher hook: the queue's next entry on this printer waits only for its bed. Notifies once per bed
   * confirmation: until someone confirms the bed, later waits (another print, a restart, a reconnect) are the
   * same request.
   */
  bedWait(printerId: string, entry: EntryRow): void {
    try {
      const p = this.db
        .select({ name: printers.name, bedConfirmedAt: printers.bedConfirmedAt })
        .from(printers)
        .where(eq(printers.id, printerId))
        .get();
      if (!p) return;
      const key = `bed:${printerId}:${p.bedConfirmedAt ?? 0}`;
      if (this.bedKeys.get(printerId) === key) return;
      const fresh = this.mark(key);
      this.bedKeys.set(printerId, key);
      if (!fresh) return;
      // What the dispatcher considers on this printer's turn: its own entries and any-printer ones.
      const waiting = pendingEntries(this.db).filter(
        (e) => e.status === 'queued' && (e.printerId === printerId || e.printerId === null),
      );
      if (!waiting.some((e) => e.id === entry.id)) waiting.push(entry);
      this.fanOut(
        bedEvent({
          printer: { id: printerId, name: p.name },
          count: waiting.length,
          userIds: [...new Set(waiting.map((e) => e.userId))],
          publicUrl: this.publicUrl,
          at: this.now(),
        }),
      );
    } catch (err) {
      this.log.error({ err }, 'notification handling failed');
    }
  }

  /** Maintenance checker hook: sends a reminder unless `markKey` was already sent, in this run or an earlier one. */
  maintenance(event: NotifyEvent, markKey: string): void {
    try {
      if (!this.mark(markKey)) return;
      this.fanOut(event);
    } catch (err) {
      this.log.error({ err }, 'notification handling failed');
    }
  }

  private onEvent(e: BusEvent): void {
    try {
      switch (e.type) {
        case 'job':
          this.onJob(e.printerId, e.job);
          break;
        case 'snapshot':
          this.onSnapshot(e.snapshot);
          break;
        case 'commandSent':
          if (e.kind === 'pause') this.pauses.set(e.printerId, { userId: e.userId, at: this.now() });
          else if (e.kind === 'resume' || e.kind === 'cancel') this.pauses.delete(e.printerId);
          break;
        case 'queueChanged':
          this.scheduleApprovalScan();
          break;
        case 'printerRemoved':
          this.prev.delete(e.printerId);
          this.pauses.delete(e.printerId);
          this.bedKeys.delete(e.printerId);
          break;
      }
    } catch (err) {
      this.log.error({ err }, 'notification handling failed');
    }
  }

  private onJob(printerId: string, job: JobView): void {
    if (job.status !== 'finished' && job.status !== 'failed' && job.status !== 'start_failed') return;
    const printer = this.printerRef(printerId);
    if (!printer) return;
    const a = { printer, job, publicUrl: this.publicUrl, at: this.now() };
    this.fanOut(job.status === 'finished' ? finishedEvent(a) : failedEvent(a));
  }

  private onSnapshot(s: PrinterSnapshot): void {
    const id = s.printerId;
    const prev = this.prev.get(id);
    const at = this.now();
    this.prev.set(id, { state: s.state, at });
    // A first sight or a reconnect says where the printer is, not what just happened to it.
    if (!prev || prev.state === 'offline' || prev.state === s.state) return;

    if (prev.state === 'printing' && s.state === 'paused') {
      const printer = this.printerRef(id);
      if (!printer) return;
      const job = activeJob(this.db, id);
      const pause = this.pauses.get(id);
      const actor = pause && at - pause.at <= PAUSE_ACTOR_MS ? this.userRef(pause.userId) : null;
      // One pause command explains one pause.
      this.pauses.delete(id);
      this.fanOut(
        pausedEvent({
          printer,
          fileName: job?.fileName ?? s.job?.fileName ?? null,
          actor,
          userIds: job?.userId ? [job.userId] : [],
          publicUrl: this.publicUrl,
          at,
        }),
      );
      return;
    }

    if (s.state === 'error') {
      // A Printhub job's failure notification covers it, whether the job tracker has ended the job yet or not.
      // A job that finished has nothing to say about an error that follows it. A rejected login ends no job, so
      // nothing covers it.
      const job = s.error?.code === AUTH_ERROR_CODE ? null : latestJob(this.db, id);
      if (job && (isActive(job.status) || (job.status !== 'finished' && job.endedAt !== null && job.endedAt >= prev.at))) return;
      const printer = this.printerRef(id);
      if (!printer) return;
      this.fanOut(errorEvent({ printer, message: s.error?.message ?? null, userIds: [], publicUrl: this.publicUrl, at }));
    }
  }

  /** At most one scan per macrotask, however many queue changes arrive. */
  private scheduleApprovalScan(): void {
    if (this.scan || !this.unsubscribe) return;
    this.scan = setImmediate(() => {
      this.scan = null;
      try {
        this.scanApprovals();
      } catch (err) {
        this.log.error({ err }, 'notification handling failed');
      }
    });
  }

  /** Tells approvers about each queued entry, once for each printer it waits for approval on. */
  private scanApprovals(): void {
    for (const entry of pendingEntries(this.db)) {
      if (entry.status !== 'queued') continue;
      try {
        const waiting = awaitingApproval(this.db, entry, this.queue.candidatesFor(entry));
        if (waiting.length === 0) continue;
        const requester = this.userRef(entry.userId);
        const fileName = this.db.select({ name: files.name }).from(files).where(eq(files.id, entry.fileId)).get()?.name;
        if (!requester || fileName === undefined) continue;
        for (const c of waiting) {
          if (!this.mark(`approval:${entry.id}:${c.printer.id}`)) continue;
          this.fanOut(
            approvalEvent({
              printer: { id: c.printer.id, name: c.printer.name },
              requester,
              fileName,
              publicUrl: this.publicUrl,
              at: this.now(),
            }),
          );
        }
      } catch (err) {
        this.log.error({ err, entryId: entry.id }, 'notification handling failed');
      }
    }
  }

  /** Records the mark; false when it was already there. */
  private mark(key: string): boolean {
    return this.db.insert(notificationMarks).values({ key, at: this.now() }).onConflictDoNothing().run().changes > 0;
  }

  private fanOut(event: NotifyEvent): void {
    for (const t of targetsFor(this.db, this.key, event, this.log)) {
      this.outbox.push({
        channel: t.channel,
        target: t.target,
        printerId: t.printerId,
        userId: t.userId,
        send: () => t.send(this.fetchFn),
      });
    }
  }

  private printerRef(id: string): { id: string; name: string } | null {
    return this.db.select({ id: printers.id, name: printers.name }).from(printers).where(eq(printers.id, id)).get() ?? null;
  }

  private userRef(id: string): { id: string; username: string } | null {
    return this.db.select({ id: users.id, username: users.username }).from(users).where(eq(users.id, id)).get() ?? null;
  }
}
