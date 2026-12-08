import { and, asc, count, desc, eq, isNotNull, min, sql } from 'drizzle-orm';
import { HOTEND_HISTORY_POINTS, type Hotend, type HotendView, type PrinterSnapshot } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';
import type { Db } from '../db/client.js';
import { hotendSamples } from '../db/schema.js';

/** A new row once the runtime has moved on this far (6 minutes of printing). */
const RUNTIME_STEP_S = 360;
/** How often an unchanged hotend's "last seen" is written. */
const SEEN_EVERY_MS = 60 * 60 * 1000;
/** Rows kept per hotend: its first one and the newest. */
const MAX_ROWS_PER_HOTEND = 5000;
/** Serial numbers a printer may accumulate; further new ones are ignored. */
const MAX_HOTENDS_PER_PRINTER = 64;
const PRUNE_EVERY = 100;

type Row = typeof hotendSamples.$inferSelect;
type Last = Pick<Row, 'id' | 'seenAt' | 'runtimeS' | 'mountedOn' | 'typeCode' | 'diameterMm' | 'filamentId' | 'colorHex'>;

/**
 * Records the hotends printers report (by serial number) so each one's runtime survives being moved, the printer
 * going offline and restarts. Fed from snapshot events, which can arrive several times a second: the latest row
 * per hotend and each printer's set of serials are kept in memory, so an unchanged report costs no query.
 */
export class HotendLog {
  private readonly last = new Map<string, Last>();
  private readonly serials = new Map<string, Set<string>>();
  private readonly inserts = new Map<string, number>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly db: Db,
    bus: EventBus,
    private readonly now: () => number = Date.now,
  ) {
    this.unsubscribe = bus.subscribe((e) => {
      if (e.type === 'snapshot') this.record(e.snapshot);
      else if (e.type === 'printerRemoved') this.forget(e.printerId);
    });
  }

  close(): void {
    this.unsubscribe();
  }

  /** Every hotend this printer has reported, most used first. */
  views(printerId: string): HotendView[] {
    const latest = this.db
      .select()
      .from(hotendSamples)
      .where(
        and(
          eq(hotendSamples.printerId, printerId),
          sql`${hotendSamples.id} IN (SELECT MAX(id) FROM hotend_samples WHERE printer_id = ${printerId} GROUP BY serial)`,
        ),
      )
      .all();
    const firstSeen = new Map(
      this.db
        .select({ serial: hotendSamples.serial, at: min(hotendSamples.at) })
        .from(hotendSamples)
        .where(eq(hotendSamples.printerId, printerId))
        .groupBy(hotendSamples.serial)
        .all()
        .map((r) => [r.serial, r.at ?? 0]),
    );
    return latest
      .map((r): HotendView => ({
        serial: r.serial,
        mountedOn: r.mountedOn,
        typeCode: r.typeCode,
        diameterMm: r.diameterMm,
        runtimeS: r.runtimeS,
        filamentId: r.filamentId,
        colorHex: r.colorHex,
        raw: parseRaw(r.rawJson),
        firstSeenAt: firstSeen.get(r.serial) ?? r.at,
        lastSeenAt: r.seenAt,
        history: this.history(printerId, r.serial),
      }))
      .sort((a, b) => (b.runtimeS ?? -1) - (a.runtimeS ?? -1) || a.serial.localeCompare(b.serial));
  }

  private history(printerId: string, serial: string): HotendView['history'] {
    return this.db
      .select({ at: hotendSamples.at, runtimeS: hotendSamples.runtimeS })
      .from(hotendSamples)
      .where(and(eq(hotendSamples.printerId, printerId), eq(hotendSamples.serial, serial), isNotNull(hotendSamples.runtimeS)))
      .orderBy(desc(hotendSamples.id))
      .limit(HOTEND_HISTORY_POINTS)
      .all()
      .reverse()
      .map((r) => ({ at: r.at, runtimeS: r.runtimeS! }));
  }

  private record(s: PrinterSnapshot): void {
    if (s.state === 'offline' || s.hotends.length === 0) return;
    const t = this.now();
    const known = this.serialsOf(s.printerId);
    const done = new Set<string>();
    for (const h of s.hotends) {
      if (done.has(h.serial)) continue;
      done.add(h.serial);
      const key = `${s.printerId}\0${h.serial}`;
      let prev: Last | null = null;
      if (known.has(h.serial)) {
        prev = this.last.get(key) ?? this.load(s.printerId, h.serial);
        if (prev) this.last.set(key, prev);
      } else if (known.size >= MAX_HOTENDS_PER_PRINTER) {
        continue;
      }
      if (prev !== null && !changed(prev, h)) {
        if (t - prev.seenAt >= SEEN_EVERY_MS) {
          this.db.update(hotendSamples).set({ seenAt: t }).where(eq(hotendSamples.id, prev.id)).run();
          prev.seenAt = t;
        }
        continue;
      }
      const values = {
        printerId: s.printerId,
        serial: h.serial,
        at: t,
        seenAt: t,
        runtimeS: h.runtimeS,
        mountedOn: h.mountedOn,
        typeCode: h.typeCode,
        diameterMm: h.diameterMm,
        filamentId: h.filamentId,
        colorHex: h.colorHex,
        rawJson: JSON.stringify(h.raw),
      };
      const { id } = this.db.insert(hotendSamples).values(values).returning({ id: hotendSamples.id }).get();
      known.add(h.serial);
      this.last.set(key, { ...values, id });
      const n = (this.inserts.get(key) ?? 0) + 1;
      this.inserts.set(key, n % PRUNE_EVERY);
      if (n >= PRUNE_EVERY) this.prune(s.printerId, h.serial);
    }
  }

  private serialsOf(printerId: string): Set<string> {
    let set = this.serials.get(printerId);
    if (!set) {
      const rows = this.db.selectDistinct({ serial: hotendSamples.serial }).from(hotendSamples).where(eq(hotendSamples.printerId, printerId)).all();
      this.serials.set(printerId, (set = new Set(rows.map((r) => r.serial))));
    }
    return set;
  }

  private forget(printerId: string): void {
    this.serials.delete(printerId);
    for (const map of [this.last, this.inserts]) {
      for (const key of [...map.keys()]) if (key.startsWith(`${printerId}\0`)) map.delete(key);
    }
  }

  private load(printerId: string, serial: string): Last | null {
    return (
      this.db
        .select()
        .from(hotendSamples)
        .where(and(eq(hotendSamples.printerId, printerId), eq(hotendSamples.serial, serial)))
        .orderBy(desc(hotendSamples.id))
        .limit(1)
        .get() ?? null
    );
  }

  /** Drops the oldest rows past the limit, keeping the very first so "first seen" stays put. */
  private prune(printerId: string, serial: string): void {
    const where = and(eq(hotendSamples.printerId, printerId), eq(hotendSamples.serial, serial));
    const total = this.db.select({ n: count() }).from(hotendSamples).where(where).get()?.n ?? 0;
    if (total <= MAX_ROWS_PER_HOTEND) return;
    const ids = (offset: number) =>
      this.db.select({ id: hotendSamples.id }).from(hotendSamples).where(where).orderBy(asc(hotendSamples.id)).limit(1).offset(offset).get()?.id;
    const first = ids(0);
    const cutoff = ids(total - MAX_ROWS_PER_HOTEND);
    if (first === undefined || cutoff === undefined) return;
    this.db
      .delete(hotendSamples)
      .where(and(where, sql`${hotendSamples.id} > ${first}`, sql`${hotendSamples.id} <= ${cutoff}`))
      .run();
  }
}

function changed(prev: Last, h: Hotend): boolean {
  if (
    prev.mountedOn !== h.mountedOn ||
    prev.typeCode !== h.typeCode ||
    prev.diameterMm !== h.diameterMm ||
    prev.filamentId !== h.filamentId ||
    prev.colorHex !== h.colorHex
  ) {
    return true;
  }
  if (h.runtimeS === null) return false;
  return prev.runtimeS === null || h.runtimeS < prev.runtimeS || h.runtimeS - prev.runtimeS >= RUNTIME_STEP_S;
}

function parseRaw(json: string): Hotend['raw'] {
  try {
    const v = JSON.parse(json) as Record<string, unknown>;
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
    return { tm: num(v.tm), wear: num(v.wear), stat: num(v.stat) };
  } catch {
    return { tm: null, wear: null, stat: null };
  }
}
