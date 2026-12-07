import type { PrinterSnapshot, TempSample } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';

export type { TempSample };

const MIN_INTERVAL_MS = 5_000;
const MAX_SAMPLES = 360; // 30 min at one sample per 5 s

/**
 * In-memory temperature history per printer, fed from the event bus. Lost on restart by design.
 * Drivers publish only on change, so a printer holding steady would leave holes: every 5 s the latest
 * known snapshot of each printer that isn't offline is sampled again (same 5 s / 360-sample rules).
 */
export class TempHistory {
  private readonly byPrinter = new Map<string, TempSample[]>();
  private readonly latest = new Map<string, PrinterSnapshot>();
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    bus: EventBus,
    private readonly now: () => number = Date.now,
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
  }

  samples(printerId: string): TempSample[] {
    return [...(this.byPrinter.get(printerId) ?? [])];
  }

  close(): void {
    clearInterval(this.timer);
    this.unsubscribe();
  }

  private record(s: PrinterSnapshot): void {
    const t = this.now();
    let list = this.byPrinter.get(s.printerId);
    const last = list?.at(-1);
    if (last && t - last.t < MIN_INTERVAL_MS) return;
    if (!list) this.byPrinter.set(s.printerId, (list = []));
    list.push({
      t,
      bed: s.bed?.current ?? null,
      chamber: s.chamber?.current ?? null,
      tools: s.tools.map((x) => x.temp.current),
      bedTarget: s.bed?.target ?? null,
      chamberTarget: s.chamber?.target ?? null,
      toolTargets: s.tools.map((x) => x.temp.target),
    });
    if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES);
  }
}
