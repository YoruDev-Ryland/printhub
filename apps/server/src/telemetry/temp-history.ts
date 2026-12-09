import { and, eq, gte, lt } from 'drizzle-orm';
import { TEMP_RANGE_MS, type PrinterSnapshot, type TempRange, type TempSample } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';
import type { Db } from '../db/client.js';
import { tempSamples } from '../db/schema.js';

export type { TempSample };

const MIN_INTERVAL_MS = 5_000;
const MAX_SAMPLES = 360; // 30 min at one sample per 5 s
/** One reading per printer is saved this often, in one write for all printers. */
const SAVE_EVERY_MS = 60_000;
const KEEP_MS = TEMP_RANGE_MS['7d'].window;
const PRUNE_EVERY_MS = 60 * 60_000;

interface Logger {
  warn(obj: object, msg: string): void;
}

const sampleOf = (s: PrinterSnapshot, t: number): TempSample => ({
  t,
  bed: s.bed?.current ?? null,
  chamber: s.chamber?.current ?? null,
  tools: s.tools.map((x) => x.temp.current),
  bedTarget: s.bed?.target ?? null,
  chamberTarget: s.chamber?.target ?? null,
  toolTargets: s.tools.map((x) => x.temp.target),
});

const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const numList = (v: unknown): (number | null)[] => (Array.isArray(v) ? v.map(numOrNull) : []);

function fromRow(t: number, json: string): TempSample | null {
  try {
    const d = JSON.parse(json) as Record<string, unknown>;
    return {
      t,
      bed: numOrNull(d.bed),
      chamber: numOrNull(d.chamber),
      tools: numList(d.tools),
      bedTarget: numOrNull(d.bedTarget),
      chamberTarget: numOrNull(d.chamberTarget),
      toolTargets: numList(d.toolTargets),
    };
  } catch {
    return null;
  }
}

/**
 * Temperature history per printer, fed from the event bus. The last 30 minutes are kept in memory at one
 * sample per 5 s. With a database, one reading per printer per minute is also saved and kept for a week, so
 * the history survives a restart and reaches further back.
 * Drivers publish only on change, so a printer holding steady would leave holes: every 5 s the latest
 * known snapshot of each printer that isn't offline is sampled again (same 5 s / 360-sample rules).
 */
export class TempHistory {
  private readonly byPrinter = new Map<string, TempSample[]>();
  private readonly latest = new Map<string, PrinterSnapshot>();
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly saveTimer: ReturnType<typeof setInterval> | null = null;
  private lastPrune = 0;

  constructor(
    bus: EventBus,
    private readonly now: () => number = Date.now,
    private readonly db: Db | null = null,
    private readonly log: Logger | null = null,
  ) {
    this.unsubscribe = bus.subscribe((e) => {
      if (e.type === 'snapshot') {
        this.latest.set(e.snapshot.printerId, e.snapshot);
        this.record(e.snapshot);
      } else if (e.type === 'printerRemoved') {
        this.byPrinter.delete(e.printerId);
        this.latest.delete(e.printerId);
      }
    });
    this.timer = setInterval(() => {
      for (const s of this.latest.values()) if (s.state !== 'offline') this.record(s);
    }, MIN_INTERVAL_MS);
    this.timer.unref?.();
    if (db) {
      this.saveTimer = setInterval(() => this.save(), SAVE_EVERY_MS);
      this.saveTimer.unref?.();
    }
  }

  /**
   * The samples of one range, oldest first. `30m` is the 5 s samples in memory, led by saved minutes from
   * before they start (after a restart); the longer ranges are the saved minutes, `7d` thinned to one per 10 minutes.
   */
  samples(printerId: string, range: TempRange = '30m'): TempSample[] {
    const recent = this.byPrinter.get(printerId) ?? [];
    const { window, step } = TEMP_RANGE_MS[range];
    const since = this.now() - window;
    if (range === '30m') {
      const before = recent[0]?.t ?? Infinity;
      return [...this.saved(printerId, since, before), ...recent];
    }
    const saved = this.saved(printerId, since, Infinity);
    if (step <= SAVE_EVERY_MS) return saved;
    const thinned: TempSample[] = [];
    let bucket = -1;
    for (const s of saved) {
      const b = Math.floor(s.t / step);
      if (b !== bucket) thinned.push(s);
      bucket = b;
    }
    return thinned;
  }

  /** Saves one reading per printer that isn't offline; also run by the timer every minute. */
  save(): void {
    if (!this.db) return;
    const t = this.now();
    const rows = [...this.latest.values()]
      .filter((s) => s.state !== 'offline')
      .map((s) => {
        const { t: _t, ...data } = sampleOf(s, t);
        return { printerId: s.printerId, t, dataJson: JSON.stringify(data) };
      });
    try {
      if (rows.length > 0) this.db.insert(tempSamples).values(rows).onConflictDoNothing().run();
      if (t - this.lastPrune >= PRUNE_EVERY_MS) {
        this.lastPrune = t;
        this.db.delete(tempSamples).where(lt(tempSamples.t, t - KEEP_MS)).run();
      }
    } catch (e) {
      // a printer removed between the snapshot and the write, or a busy database: the next minute tries again
      this.log?.warn({ error: (e as Error)?.name }, 'temperature history not saved');
    }
  }

  close(): void {
    clearInterval(this.timer);
    if (this.saveTimer) clearInterval(this.saveTimer);
    this.unsubscribe();
  }

  private saved(printerId: string, since: number, before: number): TempSample[] {
    if (!this.db) return [];
    const where = [eq(tempSamples.printerId, printerId), gte(tempSamples.t, since)];
    if (Number.isFinite(before)) where.push(lt(tempSamples.t, before));
    return this.db
      .select({ t: tempSamples.t, dataJson: tempSamples.dataJson })
      .from(tempSamples)
      .where(and(...where))
      .orderBy(tempSamples.t)
      .all()
      .map((r) => fromRow(r.t, r.dataJson))
      .filter((s): s is TempSample => s !== null);
  }

  private record(s: PrinterSnapshot): void {
    const t = this.now();
    let list = this.byPrinter.get(s.printerId);
    const last = list?.at(-1);
    if (last && t - last.t < MIN_INTERVAL_MS) return;
    if (!list) this.byPrinter.set(s.printerId, (list = []));
    list.push(sampleOf(s, t));
    if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES);
  }
}
