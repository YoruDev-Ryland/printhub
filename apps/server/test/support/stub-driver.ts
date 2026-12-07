import type { PrinterSnapshot } from '@printhub/shared';
import { simDriverFactory, type DriverCommand, type DriverFactory, type PrinterDriver, type PrintStart } from '@printhub/drivers';

/**
 * A controllable driver for hub tests: a sim profile's snapshot that only changes when the test says so,
 * recorded commands and starts, and a replaceable `startPrint`.
 */
export class StubDriver implements PrinterDriver {
  snap: PrinterSnapshot;
  /** Every command and start, in order. */
  readonly calls: (DriverCommand | { kind: 'startPrint'; req: PrintStart })[] = [];
  /** What startPrint does; default resolves at once. */
  startImpl: (req: PrintStart, signal: AbortSignal) => Promise<void> = async () => {};
  startPrint?: (req: PrintStart, signal: AbortSignal) => Promise<void>;
  /** Runs inside command(), before it returns. */
  onCommand: (cmd: DriverCommand) => void = () => {};
  private readonly listeners = new Set<(s: PrinterSnapshot) => void>();

  constructor(
    readonly printerId: string,
    profile: 'p2s' | 'h2c' | 'creator5pro',
    canStart: boolean,
  ) {
    this.snap = simDriverFactory({ id: printerId, config: { profile }, secrets: {} }).snapshot();
    if (canStart) {
      this.startPrint = (req, signal) => {
        this.calls.push({ kind: 'startPrint', req });
        return this.startImpl(req, signal);
      };
    }
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  snapshot(): PrinterSnapshot {
    return this.snap;
  }

  async command(cmd: DriverCommand): Promise<void> {
    this.calls.push(cmd);
    this.onCommand(cmd);
    if (cmd.kind === 'confirmBedClear') this.set({ bedClear: true });
  }

  onSnapshot(listener: (s: PrinterSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Changes the snapshot and emits it. */
  set(patch: Partial<PrinterSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const l of [...this.listeners]) l(this.snap);
  }
}

/** A `sim` factory that builds StubDrivers (config.profile, config.noStart) and keeps them by printer id. */
export function stubFactory(): { factory: DriverFactory; drivers: Map<string, StubDriver> } {
  const drivers = new Map<string, StubDriver>();
  const factory: DriverFactory = ({ id, config }) => {
    const c = config as { profile?: 'p2s' | 'h2c' | 'creator5pro'; noStart?: boolean };
    const d = new StubDriver(id, c.profile ?? 'p2s', !c.noStart);
    drivers.set(id, d);
    return d;
  };
  return { factory, drivers };
}
