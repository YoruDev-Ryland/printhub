import type { WebSocket } from 'ws';
import { CONSOLE_MAX_LINES, type AgentPrinter, type ConsoleLine, type PrinterSnapshot, type PrintStartParams } from '@printhub/shared';
import { PrintStartError, offlineSnapshot, type DriverCommand, type PrinterDriver, type PrintStart } from '@printhub/drivers';
import type { Transfers } from './transfers.js';

/** What a RemotePrinter needs from the AgentHub. */
export interface AgentLink {
  isConnected(agentId: string): boolean;
  attach(printer: RemotePrinter): void;
  detach(printer: RemotePrinter): void;
  command(agentId: string, printerId: string, cmd: DriverCommand): Promise<void>;
  requestFrame(agentId: string, printerId: string, cameraId: string): Promise<Buffer>;
  openStream(agentId: string, printerId: string, cameraId: string): Promise<WebSocket>;
  /** Announced features of the connected agent; null when it is not connected. */
  features(agentId: string): string[] | null;
  readonly transfers: Pick<Transfers, 'create' | 'drop'>;
  print(agentId: string, printerId: string, transferId: string, start: PrintStartParams, signal: AbortSignal, onSent?: () => void): Promise<void>;
}

/**
 * Hub-side proxy for a printer that an agent runs. The DriverManager treats it like any
 * driver: permissions, live updates and commands work the same for local and remote printers.
 * It carries the printer's assignment (config + decrypted secrets), which only its own agent receives.
 */
export class RemotePrinter implements PrinterDriver {
  readonly printerId: string;
  private last: PrinterSnapshot | null = null;
  private readonly listeners = new Set<(s: PrinterSnapshot) => void>();
  private console: ConsoleLine[] = [];
  private readonly consoleListeners = new Set<(lines: ConsoleLine[], reset: boolean) => void>();

  constructor(
    private readonly hub: AgentLink,
    readonly agentId: string,
    readonly assignment: AgentPrinter,
    /** The agent's display name, for user-facing copy. */
    readonly agentName: string,
  ) {
    this.printerId = assignment.id;
  }

  /** Never waits on the network: registers with the hub, which sends `assign` if the agent is connected. */
  async start(): Promise<void> {
    this.hub.attach(this);
  }

  /** Unregisters; the hub sends `unassign` if the agent is connected. */
  async stop(): Promise<void> {
    this.hub.detach(this);
    this.listeners.clear();
    this.consoleListeners.clear();
  }

  snapshot(): PrinterSnapshot {
    if (!this.hub.isConnected(this.agentId)) return this.agentOffline();
    return this.last ?? offlineSnapshot(this.printerId);
  }

  command(cmd: DriverCommand): Promise<void> {
    return this.hub.command(this.agentId, this.printerId, cmd);
  }

  /**
   * Starts a print through the agent: a one-time transfer for the file, then `print`, waiting up to 20 min for the
   * agent's result. The transfer dies with the start (done, failed, cancelled), so a late download is a 404.
   */
  async startPrint(req: PrintStart, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new PrintStartError('Cancelled');
    const transferId = this.hub.transfers.create(this.agentId, req.file.path, req.file.sizeBytes);
    try {
      await this.hub.print(this.agentId, this.printerId, transferId, toParams(req), signal, req.onSent);
    } finally {
      this.hub.transfers.drop(transferId);
    }
  }

  /** Whether the agent announced `feature` in its hello; null while it is not connected. */
  agentSupports(feature: string): boolean | null {
    return this.hub.features(this.agentId)?.includes(feature) ?? null;
  }

  /** One JPEG from this printer's camera, fetched by the agent (8 s timeout). The source never leaves the agent. */
  cameraFrame(cameraId: string): Promise<Buffer> {
    return this.hub.requestFrame(this.agentId, this.printerId, cameraId);
  }

  /** A socket the agent pipes to its go2rtc's /api/ws for this camera (10 s to open). */
  openCameraStream(cameraId: string): Promise<WebSocket> {
    return this.hub.openStream(this.agentId, this.printerId, cameraId);
  }

  isAgentConnected(): boolean {
    return this.hub.isConnected(this.agentId);
  }

  onSnapshot(listener: (s: PrinterSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  consoleLines(): ConsoleLine[] {
    return [...this.console];
  }

  onConsole(listener: (lines: ConsoleLine[], reset: boolean) => void): () => void {
    this.consoleListeners.add(listener);
    return () => {
      this.consoleListeners.delete(listener);
    };
  }

  // Called by the AgentHub.

  /** Console lines from this printer's agent. What the agent last sent stays readable while it is away. */
  receiveConsole(lines: ConsoleLine[], reset: boolean): void {
    this.console = (reset ? lines : [...this.console, ...lines]).slice(-CONSOLE_MAX_LINES);
    for (const fn of [...this.consoleListeners]) fn(reset ? this.consoleLines() : lines, reset);
  }

  /** A snapshot from this printer's agent (already validated and matched to this agent). */
  receive(snapshot: PrinterSnapshot): void {
    this.last = { ...snapshot, printerId: this.printerId };
    this.emit(this.last);
  }

  agentConnected(): void {
    this.last = null;
    this.emit(this.snapshot());
  }

  agentDisconnected(): void {
    this.last = null;
    this.emit(this.agentOffline());
  }

  private agentOffline(): PrinterSnapshot {
    return {
      ...offlineSnapshot(this.printerId),
      error: {
        code: 'AGENT_OFFLINE',
        message: `${this.agentName} agent is not connected`,
        action: 'Check that the Printhub agent is running on that PC',
      },
    };
  }

  private emit(s: PrinterSnapshot): void {
    for (const fn of [...this.listeners]) fn(s);
  }
}

/** The wire form of a start: everything but the hub's file path. */
function toParams(req: PrintStart): PrintStartParams {
  const { path: _path, ...file } = req.file;
  return { jobId: req.jobId, plate: req.plate, mapping: req.mapping, bedLeveling: req.bedLeveling, file };
}
