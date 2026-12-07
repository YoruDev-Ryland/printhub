import { asc, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { AGENT_FEATURE_PRINT, can, isStateBlock, type PrinterSnapshot, type SlicedFileMeta } from '@printhub/shared';
import { offlineSnapshot, type PrinterDriver } from '@printhub/drivers';
import { RemotePrinter } from '../agents/remote-printer.js';
import type { AgentHub } from '../agents/hub.js';
import type { BusEvent, EventBus } from '../bus/event-bus.js';
import type { DriverManager } from '../core/driver-manager.js';
import type { Db } from '../db/client.js';
import { files, printers } from '../db/schema.js';
import { checkPrint } from '../files/compat.js';
import { activeJob, BusyError } from '../jobs/registry.js';
import { FileGoneError, type JobStarter } from '../jobs/starter.js';
import { grantFor } from '../printers/access.js';
import { markBedUsed } from '../printers/bed.js';
import { wantsTimelapse } from '../timelapse/policy.js';
import { evaluate, parseList, type Candidate, type EntryRow } from './eligibility.js';
import {
  ClaimLostError,
  claimEntry,
  pendingEntries,
  setEntryStatus,
  settleForJob,
  settleStartedEntries,
  validApproval,
} from './registry.js';
import { entryMeta } from './view.js';

const CANNOT_START = "This printer can't start prints from Printhub";
const NO_PLATE = "That plate isn't in this file";
/** The safety pass: catches anything no event announced (a confirmation written elsewhere, a missed event). */
const SWEEP_MS = 60_000;

type PrinterRow = typeof printers.$inferSelect;
type StartableDriver = PrinterDriver & { startPrint: NonNullable<PrinterDriver['startPrint']> };

/** Why Printhub can't start prints on this printer right now, or null when it can. */
export function cannotStartReason(driver: PrinterDriver | undefined, snapshot: PrinterSnapshot): string | null {
  if (driver instanceof RemotePrinter && driver.agentSupports(AGENT_FEATURE_PRINT) === false) {
    return `Update the Printhub agent on ${driver.agentName} to print from Printhub`;
  }
  if (!driver?.startPrint) return snapshot.capabilities.readOnlyReason ?? CANNOT_START;
  return null;
}

/** What a snapshot says about the printer's readiness for a queued print; a change is worth a pass. */
const readinessOf = (s: PrinterSnapshot): string => `${s.state}|${s.bedClear}|${s.state !== 'offline'}`;

/**
 * Starts queued prints when a printer becomes able to take them, and describes what each entry waits for.
 *
 * Every trigger (a printer's readiness changing, a job event, a queue change, a bed confirmation, an access change,
 * the safety interval) asks for a pass with {@link kick}. Kicks are collected and run as one pass in the next
 * macrotask; a kick that arrives during a pass, including one caused by the pass itself, runs one more pass after
 * it. Passes never overlap. The real guards against starting twice are in the database: the entry's claim only
 * succeeds while it is still queued, and a printer can only ever have one active job.
 */
export class QueueDispatcher {
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly drivers: DriverManager;
  private readonly starter: JobStarter;
  private readonly log: FastifyBaseLogger;
  private readonly now: () => number;
  private readonly sweepMs: number;
  private readonly onBedWait: ((printerId: string, entry: EntryRow) => void) | undefined;

  private unsubscribe: (() => void) | null = null;
  private sweep: ReturnType<typeof setInterval> | null = null;
  private scheduled: ReturnType<typeof setImmediate> | null = null;
  private running = false;
  /** Printers the next pass looks at; 'all' for every printer, null when no pass is wanted. */
  private wanted: Set<string> | 'all' | null = null;
  /** Something clients show changed outside a pass (readiness, access): the next pass publishes queueChanged. */
  private dirty = false;
  /** Set while this dispatcher publishes queueChanged, so its own publish is not taken for a new trigger. */
  private publishing = false;
  /** Last readiness and state seen per printer. */
  private readonly seen = new Map<string, { readiness: string; state: PrinterSnapshot['state'] }>();
  private idleWaiters: (() => void)[] = [];

  constructor(deps: {
    db: Db;
    bus: EventBus;
    drivers: DriverManager;
    agents: AgentHub;
    starter: JobStarter;
    log: FastifyBaseLogger;
    now?: () => number;
    sweepMs?: number;
    /** Called when an entry on a printer's turn waits only for someone to confirm the bed clear. */
    onBedWait?: (printerId: string, entry: EntryRow) => void;
  }) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.drivers = deps.drivers;
    this.starter = deps.starter;
    this.log = deps.log;
    this.now = deps.now ?? Date.now;
    this.sweepMs = deps.sweepMs ?? SWEEP_MS;
    this.onBedWait = deps.onBedWait;
  }

  /**
   * Settles entries whose jobs moved on while nothing was listening (the job tracker has already failed sends a
   * restart cut off), subscribes to the bus, runs a first pass and starts the safety interval.
   */
  start(): void {
    if (this.unsubscribe) return;
    try {
      if (settleStartedEntries(this.db)) this.dirty = true;
    } catch (err) {
      this.log.error({ err }, 'could not settle started queue entries');
    }
    this.unsubscribe = this.bus.subscribe((e) => this.onEvent(e));
    this.sweep = setInterval(() => this.kick(), this.sweepMs);
    this.sweep.unref?.();
    this.kick();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.sweep) clearInterval(this.sweep);
    this.sweep = null;
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = null;
    this.wanted = null;
    this.seen.clear();
    this.notifyIdle();
  }

  /** Asks for a pass over the queue: for one printer, or every printer. */
  kick(printerId?: string): void {
    if (printerId === undefined || this.wanted === 'all') this.wanted = 'all';
    else if (this.wanted === null) this.wanted = new Set([printerId]);
    else this.wanted.add(printerId);
    this.schedule();
  }

  /** Resolves when no pass is running or scheduled, including passes caused by what earlier passes did (tests). */
  async settled(): Promise<void> {
    for (;;) {
      if (this.busy()) await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      // Let the work a pass set off (a start's bookkeeping, its bus events) run before looking again.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!this.busy()) return;
    }
  }

  /**
   * The printer's current snapshot; offline when its driver isn't running. The last published snapshot is not used
   * then: while a driver reloads it still says what the old driver last saw, and nothing can start meanwhile.
   */
  snapshotOf(printerId: string): PrinterSnapshot {
    return this.drivers.get(printerId)?.snapshot() ?? offlineSnapshot(printerId);
  }

  /**
   * The printers an entry could run on, with everything `evaluate` needs: its target, or for an any-printer entry
   * every printer the requester may print on and that could print the file at all (no lasting block). `printerId`
   * narrows the result to that one printer.
   */
  candidatesFor(entry: EntryRow, printerId?: string): Candidate[] {
    if (entry.printerId !== null) {
      const rows = printerId !== undefined && printerId !== entry.printerId ? [] : this.printerRows(entry.printerId);
      // A specific entry keeps its target so it can be held when access is lost or the file no longer fits.
      return rows.map((p) => this.candidate(entry, p));
    }
    const meta = entryMeta(this.db, entry)?.meta;
    if (!meta) return [];
    const rows = printerId !== undefined ? this.printerRows(printerId) : this.db.select().from(printers).orderBy(printers.createdAt).all();
    return rows
      .filter((p) => can(grantFor(this.db, p.id, entry.userId), 'print'))
      .map((p) => this.candidate(entry, p))
      .filter((c) => !this.lastingBlock(entry, meta, c));
  }

  private onEvent(e: BusEvent): void {
    switch (e.type) {
      case 'snapshot':
        this.onSnapshot(e.snapshot);
        break;
      case 'job':
        try {
          if (settleForJob(this.db, e.job)) this.dirty = true;
        } catch (err) {
          this.log.error({ err, jobId: e.job.id }, 'could not settle a queue entry');
        }
        this.kick(e.printerId);
        break;
      case 'queueChanged':
        if (!this.publishing) this.kick();
        break;
      case 'bedConfirmed':
        this.dirty = true;
        this.kick(e.printerId);
        break;
      case 'grantsChanged':
        this.dirty = true;
        this.kick();
        break;
      case 'printerRemoved':
        this.seen.delete(e.printerId);
        this.dirty = true;
        this.kick();
        break;
    }
  }

  private onSnapshot(s: PrinterSnapshot): void {
    const prev = this.seen.get(s.printerId);
    const readiness = readinessOf(s);
    this.seen.set(s.printerId, { readiness, state: s.state });
    // The bed may hold a part again: on the change into printing or paused, and whenever the printer comes online
    // without the hub having watched it (the first snapshot since the hub started, or a reconnect). While out of
    // sight it may have printed from its own screen and been power-cycled with the part still on the plate, and a
    // fresh connection reports the bed clear all the same, so an earlier confirmation must not count.
    const busy = (s.state === 'printing' || s.state === 'paused') && prev?.state !== s.state;
    const cameOnline = s.state !== 'offline' && (prev === undefined || prev.state === 'offline');
    if (busy || cameOnline) {
      try {
        markBedUsed(this.db, s.printerId, this.now());
      } catch (err) {
        this.log.error({ err, printerId: s.printerId }, 'could not record the bed as used');
      }
    }
    if (prev?.readiness !== readiness) {
      this.dirty = true;
      this.kick(s.printerId);
    }
  }

  private busy(): boolean {
    return this.running || this.scheduled !== null;
  }

  private schedule(): void {
    if (this.scheduled || this.running || !this.unsubscribe) return;
    this.scheduled = setImmediate(() => this.run());
  }

  private run(): void {
    this.scheduled = null;
    const wanted = this.wanted;
    this.wanted = null;
    if (wanted === null) return this.notifyIdle();
    this.running = true;
    try {
      this.pass(wanted);
    } catch (err) {
      this.log.error({ err }, 'queue pass failed');
    } finally {
      this.running = false;
    }
    if (this.wanted !== null) this.schedule();
    if (!this.busy()) this.notifyIdle();
  }

  private notifyIdle(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /** One pass over the free printers, by name. Publishes queueChanged when anything clients show changed. */
  private pass(wanted: Set<string> | 'all'): void {
    let changed = this.dirty;
    this.dirty = false;
    const rows = this.db
      .select()
      .from(printers)
      .orderBy(asc(printers.name))
      .all()
      .filter((p) => wanted === 'all' || wanted.has(p.id));
    for (const p of rows) {
      try {
        if (this.turn(p)) changed = true;
      } catch (err) {
        this.log.error({ err, printerId: p.id }, 'queue pass failed for a printer');
      }
    }
    if (changed || this.dirty) {
      this.dirty = false;
      this.publishing = true;
      try {
        this.bus.publish({ type: 'queueChanged' });
      } finally {
        this.publishing = false;
      }
    }
  }

  /**
   * One printer's turn: walks its queued entries (its own and any-printer ones) in queue order and starts the first
   * that may start. Entries that wait never block those behind them; a specific entry that can't proceed is held.
   * Returns whether any entry changed.
   */
  private turn(p: PrinterRow): boolean {
    // A printer that is online but whose snapshot no event brought yet is treated as just come online.
    if (!this.seen.has(p.id)) {
      const s = this.snapshotOf(p.id);
      if (s.state !== 'offline') this.onSnapshot(s);
    }
    if (activeJob(this.db, p.id)) return false;
    let changed = false;
    // Read again for each printer: an earlier printer's turn may have started an any-printer entry.
    const entries = pendingEntries(this.db).filter((e) => e.status === 'queued' && (e.printerId === p.id || e.printerId === null));
    for (const entry of entries) {
      // One entry that fails (its file's metadata unreadable, say) must not stop the entries behind it.
      let step: { changed: boolean; done: boolean };
      try {
        step = this.consider(entry, p);
      } catch (err) {
        this.log.error({ err, entryId: entry.id }, 'could not consider a queue entry');
        continue;
      }
      changed = step.changed || changed;
      if (step.done) return changed;
    }
    return changed;
  }

  /** One entry on the printer's turn: whether it changed, and whether the turn is over (a start, or a lost race). */
  private consider(entry: EntryRow, p: PrinterRow): { changed: boolean; done: boolean } {
    const file = entryMeta(this.db, entry);
    if (!file) return { changed: false, done: false };
    const [c] = this.candidatesFor(entry, p.id);
    if (!c) return { changed: false, done: false };
    const verdict = evaluate(entry, file.meta, c);
    if (verdict.kind === 'wait') {
      if (verdict.wait.code === 'bed') this.bedWait(p.id, entry);
      return { changed: false, done: false };
    }
    if (verdict.kind === 'hold') {
      setEntryStatus(this.db, entry.id, 'held', verdict.reason);
      return { changed: true, done: false };
    }
    return { changed: this.startEntry(entry, p, verdict.mapping, file.meta), done: true };
  }

  /** Tells the hook about a bed wait; whatever it does, the pass carries on. */
  private bedWait(printerId: string, entry: EntryRow): void {
    try {
      this.onBedWait?.(printerId, entry);
    } catch (err) {
      this.log.error({ err, printerId, entryId: entry.id }, 'bed wait hook failed');
    }
  }

  /** Claims the entry and starts its job in one transaction. Returns whether the entry changed. */
  private startEntry(entry: EntryRow, p: PrinterRow, mapping: (string | null)[], meta: SlicedFileMeta): boolean {
    const driver = this.drivers.get(p.id);
    // The candidate's cannotStart already said why; evaluate never starts without a startPrint.
    if (!driver?.startPrint) return false;
    const file = this.db.select().from(files).where(eq(files.id, entry.fileId)).get();
    if (!file) return false;
    const plate = meta.plates.find((x) => x.index === entry.plate);
    if (!plate) {
      setEntryStatus(this.db, entry.id, 'held', NO_PLATE);
      return true;
    }
    try {
      this.starter.start(
        {
          printerId: p.id,
          file,
          plate,
          mapping,
          bedLeveling: entry.bedLeveling,
          timelapse: wantsTimelapse(p, driver.snapshot().capabilities, entry.timelapse),
          userId: entry.userId,
          source: 'queue',
          inTx: (tx, jobId) => claimEntry(tx, entry.id, jobId),
        },
        driver as StartableDriver,
      );
      return true;
    } catch (e) {
      // Someone else got there first: a job on the printer, the entry changed, or its file was deleted.
      if (e instanceof BusyError || e instanceof ClaimLostError || e instanceof FileGoneError) return false;
      throw e;
    }
  }

  /** Whether the printer could never print this entry as it stands (anything but "not now"). */
  private lastingBlock(entry: EntryRow, meta: SlicedFileMeta, c: Candidate): boolean {
    return checkPrint({
      meta,
      plate: entry.plate,
      printer: { driver: c.printer.driver, model: c.printer.model, snapshot: c.snapshot },
      isOwner: c.requester.role === 'owner',
      canConfirmBedClear: true,
    }).blocks.some((b) => !isStateBlock(b.code));
  }

  private printerRows(id: string): PrinterRow[] {
    const row = this.db.select().from(printers).where(eq(printers.id, id)).get();
    return row ? [row] : [];
  }

  private candidate(entry: EntryRow, p: PrinterRow): Candidate {
    const driver = this.drivers.get(p.id);
    const snapshot = this.snapshotOf(p.id);
    const approval = validApproval(this.db, entry.id, p.id);
    return {
      printer: {
        id: p.id,
        name: p.name,
        driver: p.driver,
        model: p.model ?? snapshot.info.model,
        requireApproval: p.requireApproval,
        bedConfirmedAt: p.bedConfirmedAt,
        bedUsedAt: p.bedUsedAt,
      },
      snapshot,
      hasActiveJob: activeJob(this.db, p.id) !== null,
      cannotStart: cannotStartReason(driver, snapshot),
      requester: grantFor(this.db, p.id, entry.userId),
      approval: approval && { acceptedWarnings: parseList<string[]>(approval.acceptedWarningsJson, []) },
    };
  }
}
