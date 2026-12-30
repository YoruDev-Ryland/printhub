import { AGENT_FEATURE_CONSOLE, AGENT_FEATURE_MISSED, type AgentPrinter, type ConsoleLine, type AgentToHub, type HubToAgent, type PrinterSnapshot, type ResultErrorKind } from '@printhub/shared';
import {
  CommandStateError,
  PrintStartError,
  UnsupportedCommandError,
  offlineSnapshot,
  type DriverCommand,
  type DriverFactory,
  type PrinterDriver,
} from '@printhub/drivers';
import { prefixed, type Logger } from './log.js';
import { MissedSnapshots } from './missed.js';
import { runPrint, type PrintMessage } from './print.js';

/** Where `print` downloads from and to. Without it the runtime ignores `print` (and must not announce the feature). */
export interface PrintOptions {
  hubUrl: string;
  key: string;
  dataDir: string;
}

const CANNOT_START = "This printer can't start prints from Printhub";
const NOT_HERE = 'This printer is not running on this agent';

/** The part of HubConnection the runtime uses (a mock in unit tests). */
export interface HubLink {
  /** false when the hub link is down and the message was dropped. */
  send(msg: AgentToHub): boolean;
  on<T extends HubToAgent['type']>(type: T, cb: (msg: Extract<HubToAgent, { type: T }>) => void): () => void;
}

/** A printer whose driver factory threw is created again after this long, with unchanged settings. */
const RETRY_MS = 60_000;

interface Entry {
  printer: AgentPrinter;
  /** Canonical {driver, config, secrets}: an assign with the same fingerprint changes nothing. Never logged. */
  fingerprint: string;
  /** null when this agent cannot run the printer (unknown driver, bad config); `unavailable` says why. */
  driver: PrinterDriver | null;
  unavailable: PrinterSnapshot | null;
  off: () => void;
}

/**
 * Runs the printers the hub assigns to this agent and keeps them in line with the hub:
 * - `welcome` reconciles: starts what is new, stops what is gone, restarts only printers whose
 *   {driver, config, secrets} changed, then sends the latest snapshot of every printer.
 * - `assign` is an idempotent upsert; `unassign` stops the printer.
 * - Driver snapshots are forwarded as `snapshot`; `command` runs on the driver and is answered with `result`.
 * - `print` downloads the file and starts it on the driver (see print.ts), answered with `result`; `printCancel`
 *   aborts it.
 *
 * Printers keep running while the hub is unreachable. Their changes in that time are kept (see missed.ts) and sent
 * as `missed` on the next welcome of a hub that takes them, before any newer snapshot of the printer.
 * Secrets live only in memory and are never logged.
 */
export class AgentRuntime {
  private readonly entries = new Map<string, Entry>();
  private readonly offs: (() => void)[] = [];
  /** Prints in flight by reqId, so `printCancel` and stop() can abort them. */
  private readonly prints = new Map<string, AbortController>();
  /** Printer changes the hub could not be told about. */
  private readonly missed = new MissedSnapshots();
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;
  /** Whether the hub that last welcomed this agent takes `console`. */
  private hubTakesConsole = false;

  constructor(
    private readonly conn: HubLink,
    private readonly factories: Record<string, DriverFactory>,
    private readonly log: Logger,
    private readonly printOpts?: PrintOptions,
  ) {
    this.offs.push(
      conn.on('welcome', (m) => {
        // Right away, not queued: a snapshot sent before the missed changes would overtake them at the hub.
        this.sendMissed(m.printers, m.features?.includes(AGENT_FEATURE_MISSED) === true);
        this.hubTakesConsole = m.features?.includes(AGENT_FEATURE_CONSOLE) === true;
        this.enqueue(() => this.reconcile(m.printers));
      }),
      conn.on('assign', (m) => this.enqueue(() => this.upsert(m.printer))),
      conn.on('unassign', (m) => this.enqueue(() => this.remove(m.printerId))),
      conn.on('command', (m) => void this.command(m.reqId, m.printerId, m.cmd)),
      // frameRequest and openStream are handled by AgentCameras, which looks drivers up through driver().
    );
    if (printOpts) {
      this.offs.push(
        conn.on('print', (m) => void this.print(printOpts, m)),
        conn.on('printCancel', (m) => this.cancelPrint(m.reqId)),
      );
    }
  }

  /** The running driver of a printer, if this agent runs it (null-driver "unavailable" printers have none). */
  driver(printerId: string): PrinterDriver | undefined {
    return this.entries.get(printerId)?.driver ?? undefined;
  }

  /** Ids of the printers this agent currently holds. */
  printerIds(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Aborts every print in flight: the hub link dropped. Before the start command left, this stops the download or
   * upload and the hub fails the job. After it (`printSent`), the printer is left alone: the hub keeps the job and
   * follows the printer's snapshots once the agent is back.
   */
  abortPrints(): void {
    for (const c of this.prints.values()) c.abort();
  }

  /** How many prints are being downloaded or sent to a printer right now. */
  printsInFlight(): number {
    return this.prints.size;
  }

  /** Resolves once every queued welcome/assign/unassign has been applied. */
  idle(): Promise<void> {
    return this.chain;
  }

  /** Stops every printer (agent shutdown). The runtime ignores the hub afterwards. */
  async stop(): Promise<void> {
    if (this.stopped) return this.chain;
    this.stopped = true;
    for (const off of this.offs.splice(0)) off();
    this.abortPrints();
    this.chain = this.chain.then(async () => {
      await Promise.all([...this.entries.keys()].map((id) => this.remove(id)));
    });
    return this.chain;
  }

  private enqueue(op: () => Promise<void>): void {
    if (this.stopped) return;
    this.chain = this.chain.then(op).catch((err: unknown) => this.log.error(`internal error: ${errorText(err)}`));
  }

  private async reconcile(printers: AgentPrinter[]): Promise<void> {
    const wanted = new Set(printers.map((p) => p.id));
    const gone = [...this.entries.keys()].filter((id) => !wanted.has(id));
    this.log.info(`connected to hub; ${printers.length} printer(s) assigned`);
    await Promise.all(gone.map((id) => this.remove(id)));
    for (const p of printers) await this.upsert(p);
    // The hub has nothing for these printers yet (it may just have restarted): send the latest of each.
    for (const e of this.entries.values()) {
      this.sendSnapshot(e);
      const lines = e.driver?.consoleLines?.();
      if (lines) this.sendConsole(e.printer.id, lines, true);
    }
  }

  /** Console lines go to the hub as they come and are not kept while it is away: on the next welcome it gets them all. */
  private sendConsole(printerId: string, lines: ConsoleLine[], reset: boolean): void {
    if (this.hubTakesConsole) this.conn.send({ type: 'console', printerId, reset, lines });
  }

  private async upsert(printer: AgentPrinter): Promise<void> {
    const fingerprint = canonical({ driver: printer.driver, config: printer.config, secrets: printer.secrets });
    const existing = this.entries.get(printer.id);
    if (existing?.fingerprint === fingerprint) return;
    if (existing) {
      this.log.info(`printer ${printer.id}: settings changed; restarting it`);
      await this.remove(printer.id);
    }
    const entry = this.create(printer, fingerprint);
    this.entries.set(printer.id, entry);
    if (entry.driver) {
      try {
        await entry.driver.start();
        this.log.info(`printer ${printer.id} (${printer.driver}) started`);
      } catch (err) {
        // start() should never throw; if it does, the driver still reports its own state.
        this.log.error(`printer ${printer.id} (${printer.driver}) failed to start: ${errorText(err)}`);
      }
    }
    this.sendSnapshot(entry);
  }

  private create(printer: AgentPrinter, fingerprint: string): Entry {
    const unavailable = (message: string, action: string, retry = false): Entry => {
      this.log.warn(`printer ${printer.id}: ${message}`);
      const s = offlineSnapshot(printer.id);
      const entry: Entry = {
        printer,
        fingerprint,
        driver: null,
        unavailable: { ...s, error: { code: 'AGENT_DRIVER_UNAVAILABLE', message, action } },
        off: () => {},
      };
      if (retry) {
        const timer = setTimeout(() => this.enqueue(() => this.retry(entry)), RETRY_MS);
        timer.unref?.();
        entry.off = () => clearTimeout(timer);
      }
      return entry;
    };
    const factory = Object.hasOwn(this.factories, printer.driver) ? this.factories[printer.driver] : undefined;
    if (!factory) return unavailable(`This agent cannot run the "${printer.driver}" driver`, 'Update the Printhub agent on that PC');
    const check = factory.configSchema?.safeParse(printer.config);
    if (check && !check.success) {
      const fields = [...new Set(check.error.issues.map((i) => i.path.map(String).join('.') || '(config)'))].join(', ');
      return unavailable(`Invalid ${printer.driver} settings (${fields})`, "Check the printer's settings in Printhub");
    }
    let driver: PrinterDriver;
    try {
      driver = factory({ id: printer.id, config: printer.config, secrets: printer.secrets, log: prefixed(this.log, `printer ${printer.id}`), loopbackCameras: true });
    } catch (err) {
      this.log.error(`printer ${printer.id}: ${errorText(err)}`);
      return unavailable(`The ${printer.driver} driver could not be created`, "Check the printer's settings in Printhub", true);
    }
    const offSnapshot = driver.onSnapshot((snapshot) => this.forward(snapshot));
    const offConsole = driver.onConsole?.((lines, reset) => this.sendConsole(printer.id, lines, reset));
    const off = (): void => {
      offSnapshot();
      offConsole?.();
    };
    return { printer, fingerprint, driver, unavailable: null, off };
  }

  /** Creates the driver again for an entry whose factory threw, unless the printer changed or went away since. */
  private async retry(entry: Entry): Promise<void> {
    if (this.entries.get(entry.printer.id) !== entry) return;
    this.log.info(`printer ${entry.printer.id}: retrying the ${entry.printer.driver} driver`);
    await this.remove(entry.printer.id);
    await this.upsert(entry.printer);
  }

  private async remove(printerId: string): Promise<void> {
    const entry = this.entries.get(printerId);
    if (!entry) return;
    this.entries.delete(printerId);
    this.missed.forget(printerId);
    entry.off(); // a stopping driver's last snapshots are not sent: the hub decides what it shows
    if (!entry.driver) return;
    try {
      await entry.driver.stop();
      this.log.info(`printer ${printerId} stopped`);
    } catch (err) {
      this.log.warn(`printer ${printerId} did not stop cleanly: ${errorText(err)}`);
    }
  }

  private sendSnapshot(entry: Entry): void {
    const snapshot = entry.driver ? entry.driver.snapshot() : { ...entry.unavailable!, updatedAt: new Date().toISOString() };
    this.forward(snapshot);
  }

  /**
   * Sends a snapshot, or keeps it as a missed change when the hub link is down. While the printer still has missed
   * changes (the link is back, the welcome that sends them has not come yet) it is kept too, so it cannot reach the
   * hub before them.
   */
  private forward(snapshot: PrinterSnapshot): void {
    if (!this.missed.has(snapshot.printerId) && this.conn.send({ type: 'snapshot', snapshot })) this.missed.delivered(snapshot);
    else this.missed.record(snapshot);
  }

  /**
   * On welcome: sends each listed printer's missed changes, if the hub takes them. The rest are dropped: a hub
   * without the feature, or printers no longer assigned here.
   */
  private sendMissed(printers: AgentPrinter[], hubTakesThem: boolean): void {
    const listed = new Set(printers.map((p) => p.id));
    for (const printerId of this.missed.printerIds()) {
      const snapshots = this.missed.take(printerId);
      if (!hubTakesThem || !listed.has(printerId)) continue;
      if (this.conn.send({ type: 'missed', printerId, sentAt: new Date().toISOString(), snapshots })) {
        this.missed.delivered(snapshots.at(-1)!);
      } else {
        for (const s of snapshots) this.missed.record(s); // the link dropped again: keep them for the next welcome
      }
    }
  }

  private async command(reqId: string, printerId: string, cmd: DriverCommand): Promise<void> {
    const reply = (kind: ResultErrorKind, message: string): void => {
      this.conn.send({ type: 'result', reqId, ok: false, error: { kind, message: message.slice(0, 1000) } });
    };
    const entry = this.entries.get(printerId);
    if (!entry) return reply('other', 'This printer is not running on this agent');
    if (!entry.driver) return reply('other', entry.unavailable?.error?.message ?? 'This printer cannot run on this agent');
    try {
      await entry.driver.command(cmd);
      this.conn.send({ type: 'result', reqId, ok: true });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      const message = errorText(err);
      if (err instanceof UnsupportedCommandError || name === 'UnsupportedCommandError') reply('unsupported', message);
      else if (err instanceof CommandStateError || name === 'CommandStateError') reply('state', message);
      else reply('other', message);
    }
  }

  /**
   * `printCancel`: aborts the print in flight (its download, upload or wait for the printer). A print whose start
   * command already left is cancelled on the printer by the hub, which follows the job; the agent sends nothing.
   */
  private cancelPrint(reqId: string): void {
    this.prints.get(reqId)?.abort();
  }

  private async print(opts: PrintOptions, msg: PrintMessage): Promise<void> {
    const { reqId, printerId } = msg;
    const reply = (kind: ResultErrorKind, message: string, refused = false): void => {
      this.conn.send({ type: 'result', reqId, ok: false, error: { kind, message: message.slice(0, 1000), ...(refused ? { refused } : {}) } });
    };
    const entry = this.entries.get(printerId);
    if (!entry) return reply('other', NOT_HERE);
    if (!entry.driver) return reply('state', CANNOT_START);
    const { driver } = entry;
    if (this.prints.has(reqId)) return; // a repeated request: the first one answers
    const controller = new AbortController();
    this.prints.set(reqId, controller);
    this.log.info(`printer ${printerId}: starting a print`);
    let sent = false;
    const onSent = (): void => {
      if (sent) return;
      sent = true;
      this.conn.send({ type: 'printSent', reqId });
    };
    try {
      await runPrint({ ...opts, driver, msg, signal: controller.signal, onSent });
      this.log.info(`printer ${printerId}: print started`);
      this.conn.send({ type: 'result', reqId, ok: true });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (err instanceof PrintStartError || err instanceof CommandStateError || name === 'PrintStartError' || name === 'CommandStateError') {
        this.log.warn(`printer ${printerId}: print not started: ${errorText(err)}`);
        reply('state', errorText(err), (err as { refused?: unknown }).refused === true);
      } else {
        // Not written for users and may hold a path or the hub's address: the hub gets a fixed text.
        this.log.error(`printer ${printerId}: print failed: ${errorText(err)}`);
        reply('other', 'The agent could not start the print');
      }
    } finally {
      this.prints.delete(reqId);
    }
  }
}

/** JSON with object keys sorted, so equal settings compare equal whatever the key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
