// Agent-ready boundary: nothing in src/drivers may import from core/, printers/, auth/, db/, live/, http/ or Fastify.
// Only the hub's core/ (DriverManager, seeding) wires drivers to the database and the event bus.
import type { ConsoleLine, PrinterSnapshot } from '@printhub/shared';

export type DriverCommand =
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'cancel' }
  | { kind: 'estop' }
  | { kind: 'setTemp'; target: 'bed' | 'chamber' | { tool: number }; celsius: number }
  | { kind: 'confirmBedClear' }
  | { kind: 'setFan'; fan: string; pct: number }
  | { kind: 'setSpeed'; pct: number }
  | { kind: 'setLight'; on: boolean }
  | { kind: 'gcode'; script: string }
  | { kind: 'macro'; name: string }
  | { kind: 'excludeObject'; name: string }
  | { kind: 'home'; axes: ('x' | 'y' | 'z')[] }
  | { kind: 'jog'; axis: 'x' | 'y' | 'z'; mm: number }
  | { kind: 'motorsOff' };

export interface PrintStart {
  jobId: string;
  file: { path: string; name: string; kind: 'gcode' | 'gcode.3mf'; sizeBytes: number; sha256: string };
  plate: number;
  /** Index i = project filament id i+1. Slot ids from the snapshot, or null. */
  mapping: (string | null)[];
  bedLeveling: boolean;
  /**
   * Called exactly once, right after the start command has left for the printer (before waiting for its
   * confirmation). From then on the printer may start the print whatever happens to this call: an abort or a
   * failure no longer means "nothing reached the printer", unless the error says the printer refused.
   */
  onSent?: () => void;
}

export interface PrinterDriver {
  readonly printerId: string;
  /** Connect. Must not throw for an unreachable printer; emit an 'offline' snapshot instead. */
  start(): Promise<void>;
  stop(): Promise<void>;
  snapshot(): PrinterSnapshot;
  /** Rejects with UnsupportedCommandError if the printer's capabilities do not allow it. */
  command(cmd: DriverCommand): Promise<void>;
  onSnapshot(listener: (s: PrinterSnapshot) => void): () => void;
  /** The go2rtc source string for a camera, or null if unknown. A secret: never put it in a snapshot. */
  cameraSource?(cameraId: string): string | null;
  /** The console lines held for this printer, oldest first. Only on printers that have a console. */
  consoleLines?(): ConsoleLine[];
  /** New console lines as they come. With `reset` they are the whole console and replace what came before. */
  onConsole?(listener: (lines: ConsoleLine[], reset: boolean) => void): () => void;
  /** Copies the file to the printer and starts it. Resolves when the printer has accepted the start. */
  startPrint?(req: PrintStart, signal: AbortSignal): Promise<void>;
}

/** Optional operator log. Drivers never pass secrets, credentialed URLs or camera sources to it. */
export interface DriverLog {
  info(msg: string): void;
  warn(msg: string): void;
}

export type DriverFactory = ((printer: {
  id: string;
  config: unknown;
  secrets: Record<string, string>;
  log?: DriverLog;
  /** go2rtc runs on this machine, so a camera source may be a loopback address (agents; the hub's runs elsewhere). */
  loopbackCameras?: boolean;
}) => PrinterDriver) & {
  /** Optional config validator (e.g. a zod schema) used to reject bad configs at creation time. */
  configSchema?: { safeParse(input: unknown): { success: true } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } };
  /** Optional secrets validator, same shape as `configSchema`. */
  secretsSchema?: { safeParse(input: unknown): { success: true } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } };
};

/**
 * A print could not be started. The message is user-facing and never holds secrets.
 *
 * `refused` is set when the printer answered the start command with a definite no (a Bambu FAIL echo, a Moonraker
 * error reply): the print will not begin. Any other error after `PrintStart.onSent` (abort, timeout, lost
 * connection) leaves it open whether the printer starts.
 */
export class PrintStartError extends Error {
  readonly refused: boolean;

  constructor(message: string, opts: { refused?: boolean } = {}) {
    super(message);
    this.name = 'PrintStartError';
    this.refused = opts.refused ?? false;
  }
}

export class UnsupportedCommandError extends Error {
  constructor(message = 'Command not supported by this printer') {
    super(message);
    this.name = 'UnsupportedCommandError';
  }
}

/** The command is valid for the printer but not in its current state (e.g. pause while idle). */
export class CommandStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandStateError';
  }
}

export function offlineSnapshot(printerId: string, readOnlyReason: string | null = null): PrinterSnapshot {
  return {
    printerId,
    state: 'offline',
    bedClear: false,
    tools: [],
    slots: [],
    filamentUnits: [],
    hotends: [],
    bed: null,
    chamber: null,
    job: null,
    error: null,
    fans: [],
    speedFactorPct: null,
    light: null,
    info: { firmware: null, latencyMs: null, model: null },
    capabilities: {
      cameras: [],
      cameraHint: null,
      chamberTemp: false,
      light: false,
      speedProfiles: false,
      commands: { pauseResume: false, cancel: false, estop: false, setTemps: false, upload: false, start: false, setFan: false, setSpeed: false, setLight: false },
      readOnlyReason,
    },
    updatedAt: new Date().toISOString(),
  };
}
