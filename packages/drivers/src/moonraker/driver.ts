import { AUTH_ERROR_CODE, CONSOLE_MAX_LINES, JOG_MAX_MM, MAX_MACROS, type ConsoleLine, type PrinterError, type PrinterSnapshot } from '@printhub/shared';
import {
  CommandStateError,
  PrintStartError,
  UnsupportedCommandError,
  type PrintStart,
  offlineSnapshot,
  type DriverCommand,
  type DriverFactory,
  type DriverLog,
  type PrinterDriver,
} from '../driver.js';
import { printerFileName } from '../print-name.js';
import { uploadGcode } from './upload.js';
import { moonrakerConfigSchema, type MoonrakerConfig, type MoonrakerSecrets } from './config.js';
import { num, SNAPMAKER_FILAMENT_OBJECT, toSnapshot, type KlipperView } from './mapping.js';
import { MoonrakerAuthError, MoonrakerRpc, MoonrakerRpcError } from './rpc.js';
import { StillCamera } from './still-camera.js';

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
const BACKOFF_JITTER = 0.2;
const AUTH_RETRY_MS = 60_000;
const HEARTBEAT_MS = 10_000;
/** Nothing at all received from Moonraker for this long → the connection is dead. */
const HEARTBEAT_TIMEOUT_MS = 15_000;
const EMIT_MIN_INTERVAL_MS = 500;

const AUTH_ERROR: PrinterError = {
  code: AUTH_ERROR_CODE,
  message: 'Moonraker rejected the API key',
  action: 'Update the Moonraker API key in the printer settings',
};

type Status = Record<string, Record<string, unknown>>;
type Link = 'offline' | 'auth' | 'online';
interface ServerInfo {
  klippy_connected?: boolean;
  klippy_state?: string;
}
interface PrinterInfo {
  state?: string;
  state_message?: string;
  software_version?: string;
}

interface Webcam {
  name?: unknown;
  uid?: unknown;
  service?: unknown;
  stream_url?: unknown;
  snapshot_url?: unknown;
  enabled?: unknown;
}
/** Moonraker webcam services whose stream_url is an HTTP MJPEG stream (go2rtc's http source ingests those directly). */
const MJPEG_SERVICES = new Set(['mjpegstreamer', 'mjpegstreamer-adaptive', 'uv4l-mjpeg']);
/**
 * Services of camera-streamer, whose own stream_url is a web page or WebRTC. It also serves plain MJPEG, as
 * `stream.mjpg` next to the `snapshot.jpg` it is listed with.
 */
const CAMERA_STREAMER_SERVICES = new Set(['webrtc-camerastreamer', 'iframe', 'mjpegstreamer-adaptive']);
const CAMERA_STREAMER_SNAPSHOT = /\/snapshot\.jpg$/;
/** The light and the chamber sensor of a Snapmaker U1. */
const SNAPMAKER_LIGHT = 'led cavity_led';
const SNAPMAKER_CHAMBER = 'temperature_sensor cavity';
const STOCK_CAMERA = { id: 'snapmaker', label: 'Chamber' };
const STOCK_CAMERA_PATH = '/server/files/camera/monitor.jpg';
const STOCK_CAMERA_HINT = "Connect this printer through an agent to see its camera";
const TEMP_MAX_SANE_C = 1000;
/** How long a console command may take to be refused before it counts as accepted: it may run for minutes. */
const SCRIPT_REFUSAL_MS = 1_500;
const AXES = ['x', 'y', 'z'] as const;
/** Jog feed rates in mm/min: brisk across the bed, slow towards it. */
const JOG_FEED_XY = 6000;
const JOG_FEED_Z = 600;
/** Temperature reports ("ok B:60.0 /60.0 T0:210.1 /210.0"): polled by other screens, noise in a console. */
const TEMP_REPORT = /^(?:ok\s+)?(?:[BCT]\d*:\s*-?\d|T\d*:)/;
/** Commands the timelapse add-on sends itself for every frame: hundreds per print, none typed by a person. */
const MACHINE_CHATTER = /^SET_GCODE_VARIABLE MACRO=TIMELAPSE_/;
const CONSOLE_TEXT_MAX = 2000;
/** Asked of Moonraker's store (it keeps 1000): more than is kept, since much of it is filtered out. */
const STORE_FETCH = 1000;

const NOOP_LOG: DriverLog = { info: () => {}, warn: () => {} };
const extruderIndex = (name: string): number => (name === 'extruder' ? 0 : Number(name.slice('extruder'.length)));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Klipper/Kalico through Moonraker's websocket JSON-RPC. start() never waits on the network: the driver connects in
 * the background, reports `offline` until it has a full picture, and reconnects forever with backoff.
 */
export class MoonrakerDriver implements PrinterDriver {
  private readonly listeners = new Set<(s: PrinterSnapshot) => void>();
  private readonly consoleListeners = new Set<(lines: ConsoleLine[], reset: boolean) => void>();
  private console: ConsoleLine[] = [];
  private macros: string[] = [];
  private running = false;
  /** Bumped on every (re)connect and teardown; callbacks from an older connection compare and bail. */
  private gen = 0;
  /** Bumped on every Klippy refresh; a newer refresh supersedes an older one still in flight. */
  private klippySeq = 0;
  private rpc: MoonrakerRpc | null = null;
  private link: Link = 'offline';
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEmitAt = -Infinity;

  private klippy: KlipperView['klippy'] = { state: 'disconnected', message: null };
  private status: Status = {};
  private extruders: string[] = [];
  private nozzleDiameters: (number | null)[] = [];
  private chamberObject: string | null = null;
  private lightObject: string | null = null;
  private snapmaker = false;
  /** Relays the camera of a Snapmaker whose own firmware runs it; null where go2rtc could not reach the relay. */
  private readonly stockCamera: StillCamera | null;
  private fileMeta: KlipperView['fileMeta'] = null;
  private metaFor = '';
  private bedClear = false;
  private finishAcknowledged = false;
  private cameras: { id: string; label: string; url: string }[] = [];
  private readonly warnedServices = new Set<string>();
  private lastPrintState: string | null = null;
  private firmware: string | null = null;
  private latencyMs: number | null = null;
  private cameraReq = 0;

  constructor(
    readonly printerId: string,
    private readonly config: MoonrakerConfig,
    private readonly secrets: MoonrakerSecrets,
    private readonly log: DriverLog = NOOP_LOG,
    opts: { loopbackCameras?: boolean } = {},
  ) {
    this.stockCamera = opts.loopbackCameras
      ? new StillCamera({
          url: `${config.tls ? 'https' : 'http'}://${config.host}:${config.port}${STOCK_CAMERA_PATH}`,
          headers: secrets.apiKey ? { 'X-Api-Key': secrets.apiKey } : {},
          wake: () => this.wakeStockCamera(),
        })
      : null;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.teardown();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.retryTimer = this.emitTimer = null;
    this.link = 'offline';
    this.stockCamera?.stop();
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

  async command(cmd: DriverCommand): Promise<void> {
    const rpc = this.rpc;
    if (this.link !== 'online' || !rpc) throw new UnsupportedCommandError('Printer is not connected');
    const snap = this.snapshot();
    const caps = snap.capabilities.commands;
    const need = (ok: boolean, what: string): void => {
      if (!ok) throw new UnsupportedCommandError(`${what} is not available right now`);
    };
    const gcode = (script: string): Promise<void> => this.send(rpc, 'printer.gcode.script', { script });

    switch (cmd.kind) {
      case 'pause':
        need(caps.pauseResume, 'Pause');
        if (snap.state !== 'printing') throw new CommandStateError('Not printing');
        return this.send(rpc, 'printer.print.pause');
      case 'resume':
        need(caps.pauseResume, 'Resume');
        if (snap.state !== 'paused') throw new CommandStateError('Not paused');
        return this.send(rpc, 'printer.print.resume');
      case 'cancel':
        need(caps.cancel, 'Cancel');
        if (snap.state !== 'printing' && snap.state !== 'paused') throw new CommandStateError('No print to cancel');
        return this.send(rpc, 'printer.print.cancel');
      case 'estop':
        need(caps.estop, 'Emergency stop');
        return this.send(rpc, 'printer.emergency_stop');
      case 'setTemp': {
        need(caps.setTemps, 'Setting temperatures');
        if (!Number.isFinite(cmd.celsius) || cmd.celsius < 0 || cmd.celsius > TEMP_MAX_SANE_C) throw new CommandStateError('Invalid temperature');
        let heater: string;
        if (cmd.target === 'bed') {
          if (!this.status.heater_bed) throw new UnsupportedCommandError('This printer has no heated bed');
          heater = 'heater_bed';
        } else if (cmd.target === 'chamber') {
          if (!this.chamberObject?.startsWith('heater_generic ')) throw new UnsupportedCommandError('The chamber has no heater');
          heater = this.chamberObject.slice('heater_generic '.length);
        } else {
          const i = cmd.target.tool;
          if (!Number.isInteger(i) || i < 0 || i >= this.extruders.length) throw new CommandStateError(`No tool T${i}`);
          heater = this.extruders[i]!;
        }
        return gcode(`SET_HEATER_TEMPERATURE HEATER=${heater} TARGET=${cmd.celsius}`);
      }
      case 'setFan': {
        if (!Number.isFinite(cmd.pct) || cmd.pct < 0 || cmd.pct > 100) throw new CommandStateError('Fan speed must be 0-100 %');
        if (cmd.fan === 'part') {
          need(caps.setFan, 'Part fan control');
          return gcode(`M106 S${Math.round((cmd.pct * 255) / 100)}`);
        }
        need(this.klippy.state === 'ready' && /^[\w.-]+$/.test(cmd.fan) && snap.fans.some((f) => f.id === cmd.fan), `Fan ${cmd.fan}`);
        return gcode(`SET_FAN_SPEED FAN=${cmd.fan} SPEED=${cmd.pct / 100}`);
      }
      case 'setSpeed':
        need(caps.setSpeed, 'Speed control');
        if (!Number.isFinite(cmd.pct) || cmd.pct < 10 || cmd.pct > 300) throw new CommandStateError('Speed must be 10-300 %');
        return gcode(`M220 S${Math.round(cmd.pct)}`);
      case 'setLight':
        need(caps.setLight && this.lightObject !== null, 'Light control');
        if (this.lightObject!.startsWith('led ')) {
          const v = cmd.on ? 1 : 0;
          return gcode(`SET_LED LED=${this.lightObject!.slice('led '.length)} RED=${v} GREEN=${v} BLUE=${v} WHITE=${v}`);
        }
        return gcode(`SET_PIN PIN=${this.lightObject!.slice('output_pin '.length)} VALUE=${cmd.on ? 1 : 0}`);
      case 'gcode': {
        need(caps.gcode === true, 'The console');
        const script = cmd.script.trim();
        if (!script) throw new CommandStateError('Nothing to send');
        return this.sendScript(rpc, script);
      }
      case 'macro': {
        need(caps.gcode === true, 'Running macros');
        const name = this.macros.find((m) => m.toLowerCase() === cmd.name.toLowerCase());
        if (!name) throw new CommandStateError(`This printer has no macro ${cmd.name}`);
        return this.sendScript(rpc, name);
      }
      case 'excludeObject': {
        need(caps.excludeObject === true, 'Leaving parts out');
        const object = snap.objects?.find((o) => o.name === cmd.name);
        if (!object || !/^[\w.-]+$/.test(object.name)) throw new CommandStateError('That part is not in this print');
        if (object.excluded) throw new CommandStateError('That part is already left out');
        return this.sendScript(rpc, `EXCLUDE_OBJECT NAME=${object.name}`);
      }
      case 'home': {
        need(caps.jog === true, 'Homing');
        const axes = [...new Set(cmd.axes)];
        return this.sendScript(rpc, axes.length === 0 || axes.length === 3 ? 'G28' : `G28 ${axes.map((a) => a.toUpperCase()).join(' ')}`);
      }
      case 'jog': {
        need(caps.jog === true, 'Moving the axes');
        const i = AXES.indexOf(cmd.axis);
        const name = cmd.axis.toUpperCase();
        if (!Number.isFinite(cmd.mm) || cmd.mm === 0 || Math.abs(cmd.mm) > JOG_MAX_MM) throw new CommandStateError(`A move is at most ${JOG_MAX_MM} mm`);
        const m = snap.motion;
        if (!m?.homed[cmd.axis]) throw new CommandStateError(`Home ${name} first`);
        const to = m.position ? m.position[i]! + cmd.mm : null;
        if (to !== null && ((m.min && to < m.min[i]! - 0.01) || (m.max && to > m.max[i]! + 0.01))) {
          throw new CommandStateError(`That would move ${name} past the end of its travel`);
        }
        // Relative move inside a saved state, so the printer's own positioning mode is left as it was.
        const feed = cmd.axis === 'z' ? JOG_FEED_Z : JOG_FEED_XY;
        return this.sendScript(rpc, `SAVE_GCODE_STATE NAME=_printhub_jog\nG91\nG1 ${name}${Number(cmd.mm.toFixed(2))} F${feed}\nRESTORE_GCODE_STATE NAME=_printhub_jog`);
      }
      case 'motorsOff':
        need(caps.jog === true, 'Releasing the motors');
        return this.sendScript(rpc, 'M84');
      case 'confirmBedClear': {
        // Purely local: the interlock lives in the hub, Moonraker knows nothing about it.
        if (snap.state === 'finished') {
          this.finishAcknowledged = true;
          this.bedClear = true;
        } else if (snap.state === 'idle' && !this.bedClear) {
          this.bedClear = true;
        } else {
          throw new CommandStateError('The bed is not waiting to be cleared');
        }
        this.emitNow();
        return;
      }
    }
  }

  async startPrint(req: PrintStart, signal: AbortSignal): Promise<void> {
    const rpc = this.rpc;
    if (this.link !== 'online' || !rpc) throw new PrintStartError('The printer is not connected');
    if (!this.snapshot().capabilities.commands.start) throw new PrintStartError('The printer is not ready to print');
    const remoteName = printerFileName(req.file.name, req.jobId, 'gcode');
    const { host, port, tls } = this.config;
    await uploadGcode(new URL(`${tls ? 'https' : 'http'}://${host}:${port}`), this.secrets.apiKey, req.file, remoteName, signal);
    if (signal.aborted) throw new PrintStartError('Cancelled');
    try {
      await Promise.race([
        rpc.request('printer.print.start', { filename: `printhub/${remoteName}` }, { onSent: req.onSent }),
        new Promise<never>((_, reject) => {
          const onAbort = (): void => reject(new PrintStartError('Cancelled'));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (err) {
      if (err instanceof PrintStartError) throw err;
      // An error reply is the printer's definite no; anything else (abort, lost connection) leaves it open.
      if (err instanceof MoonrakerAuthError) throw new PrintStartError('The printer refused the request (check the API key)', { refused: true });
      if (err instanceof MoonrakerRpcError) throw new PrintStartError(`The printer refused to start: ${err.message.trim().slice(0, 200)}`, { refused: true });
      throw new PrintStartError('Lost the connection to the printer while starting the print');
    }
  }

  /** Send a command RPC. Klipper/Moonraker refusals become CommandStateError; transport errors propagate. */
  private async send(rpc: MoonrakerRpc, method: string, params: Record<string, unknown> = {}): Promise<void> {
    try {
      await rpc.request(method, params);
    } catch (err) {
      if (err instanceof MoonrakerRpcError && !(err instanceof MoonrakerAuthError)) throw new CommandStateError(err.message);
      throw err;
    }
  }

  /**
   * Sends console G-code. Klipper answers only when the script has finished, which can take minutes (homing, a
   * long macro), so this waits just long enough to catch a refusal; later errors arrive as console lines.
   */
  private async sendScript(rpc: MoonrakerRpc, script: string): Promise<void> {
    this.addConsole([{ t: Date.now(), kind: 'command', text: script.slice(0, CONSOLE_TEXT_MAX) }]);
    const done = rpc.request('printer.gcode.script', { script }, { timeoutMs: 24 * 3600_000 }).then(
      () => null,
      (err: unknown) => err,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const err = await Promise.race([done, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), SCRIPT_REFUSAL_MS)))]);
    clearTimeout(timer);
    if (err instanceof MoonrakerRpcError && !(err instanceof MoonrakerAuthError)) throw new CommandStateError(err.message.trim().slice(0, 300));
    if (err) throw err;
  }

  private addConsole(lines: ConsoleLine[]): void {
    if (lines.length === 0) return;
    this.console = [...this.console, ...lines].slice(-CONSOLE_MAX_LINES);
    for (const l of [...this.consoleListeners]) l(lines, false);
  }

  /** Moonraker's stored console becomes ours. Never throws for a Moonraker-side error: the console just starts empty. */
  private async loadConsole(gen: number): Promise<void> {
    let stored: unknown[] = [];
    try {
      const res = await this.rpc!.request<{ gcode_store?: unknown[] }>('server.gcode_store', { count: STORE_FETCH });
      if (Array.isArray(res.gcode_store)) stored = res.gcode_store;
    } catch (err) {
      if (!(err instanceof MoonrakerRpcError) || err instanceof MoonrakerAuthError) throw err;
    }
    if (gen !== this.gen) return;
    const lines: ConsoleLine[] = [];
    for (const entry of stored) {
      if (!isRecord(entry) || typeof entry.message !== 'string') continue;
      const kind = entry.type === 'command' ? 'command' : 'response';
      if (kind === 'response' ? TEMP_REPORT.test(entry.message) : MACHINE_CHATTER.test(entry.message)) continue;
      const seconds = num(entry.time);
      lines.push({ t: seconds === null ? Date.now() : Math.round(seconds * 1000), kind, text: entry.message.slice(0, CONSOLE_TEXT_MAX) });
    }
    this.console = lines.slice(-CONSOLE_MAX_LINES);
    for (const l of [...this.consoleListeners]) l(this.consoleLines(), true);
  }

  cameraSource(cameraId: string): string | null {
    if (cameraId === STOCK_CAMERA.id && this.usesStockCamera()) return this.stockCamera?.source ?? null;
    return this.cameras.find((c) => c.id === cameraId)?.url ?? null;
  }

  snapshot(): PrinterSnapshot {
    if (this.link === 'auth') return { ...offlineSnapshot(this.printerId), state: 'error', error: AUTH_ERROR };
    if (this.link === 'offline') return offlineSnapshot(this.printerId);
    const stock = this.usesStockCamera();
    const cameras = stock && this.stockCamera?.source ? [STOCK_CAMERA] : this.cameras.map(({ id, label }) => ({ id, label }));
    const snap = toSnapshot(this.printerId, this.view(), cameras);
    if (stock && !this.stockCamera) snap.capabilities.cameraHint = STOCK_CAMERA_HINT;
    return snap;
  }

  /** A Snapmaker that lists no camera we can show runs its own firmware's: stills it writes once asked to. */
  private usesStockCamera(): boolean {
    return this.snapmaker && this.cameras.length === 0;
  }

  /** What Snapmaker's own app sends. The camera then writes a few pictures a second for some minutes. */
  private async wakeStockCamera(): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || this.link !== 'online') return;
    await rpc.request('camera.start_monitor', { domain: 'lan', interval: 0, req_id: ++this.cameraReq }, { timeoutMs: 15_000 });
  }

  private async startStockCamera(): Promise<void> {
    try {
      await this.stockCamera!.start();
      if (!this.running) this.stockCamera!.stop();
      else this.scheduleEmit();
    } catch (err) {
      this.log.warn(`The camera relay could not start (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
      this.stockCamera!.stop();
    }
  }

  // ---- connection lifecycle ----

  private url(): string {
    const { host, port, tls } = this.config;
    return `${tls ? 'wss' : 'ws'}://${host}:${port}/websocket`;
  }

  private async connect(): Promise<void> {
    const gen = ++this.gen;
    // Moonraker authenticates the upgrade request itself from the X-Api-Key header (authorization.py
    // authenticate_request), so no oneshot token is needed for a non-browser client.
    const headers: Record<string, string> = this.secrets.apiKey ? { 'X-Api-Key': this.secrets.apiKey } : {};
    const rpc = new MoonrakerRpc(this.url(), headers);
    this.rpc = rpc;
    rpc.onNotification((method, params) => {
      if (gen === this.gen) this.onNotification(gen, method, params);
    });
    // Any inbound message proves Moonraker is alive: a busy host may answer server.info late, but Klipper's status
    // stream keeps flowing. The watchdog trips only after 15 s of total silence.
    rpc.onActivity(() => {
      if (gen === this.gen && this.watchdogTimer) this.armWatchdog(gen);
    });
    rpc.onClose(() => {
      if (gen === this.gen) this.lost('connection closed');
    });
    try {
      await rpc.connect();
      if (gen !== this.gen) return;
      await this.refreshKlippy(gen);
      if (gen !== this.gen) return;
      await this.loadWebcams(gen);
      if (gen !== this.gen) return;
      await this.loadConsole(gen);
      if (gen !== this.gen) return;
      const wasOnline = this.link === 'online';
      this.link = 'online';
      this.attempt = 0;
      if (!wasOnline) this.log.info('Moonraker connected');
      this.startHeartbeat(gen);
      this.scheduleEmit();
    } catch (err) {
      if (gen !== this.gen) return;
      if (err instanceof MoonrakerAuthError) this.authFailed();
      else this.lost(err instanceof Error ? err.message : String(err));
    }
  }

  /** Close the current connection and silence its callbacks and timers. */
  private teardown(): void {
    this.gen++;
    const rpc = this.rpc;
    this.rpc = null;
    rpc?.close();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
    this.heartbeatTimer = this.watchdogTimer = null;
    this.klippy = { state: 'disconnected', message: null };
    this.latencyMs = null;
  }

  private lost(reason: string): void {
    if (!this.running) return;
    const wasOnline = this.link === 'online';
    this.teardown();
    if (wasOnline) this.log.warn(`Moonraker connection lost (${reason}); reconnecting`);
    this.link = 'offline';
    this.scheduleRetry(this.backoffMs());
    this.scheduleEmit();
  }

  private authFailed(): void {
    if (!this.running) return;
    this.teardown();
    if (this.link !== 'auth') this.log.warn('Moonraker rejected the API key; retrying every 60 s');
    this.link = 'auth';
    this.scheduleRetry(AUTH_RETRY_MS);
    this.scheduleEmit();
  }

  private backoffMs(): number {
    const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** this.attempt);
    this.attempt++;
    return base * (1 - BACKOFF_JITTER + Math.random() * 2 * BACKOFF_JITTER);
  }

  private scheduleRetry(ms: number): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.running) void this.connect();
    }, ms);
    this.retryTimer.unref?.();
  }

  private startHeartbeat(gen: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.armWatchdog(gen);
    this.heartbeatTimer = setInterval(() => void this.heartbeat(gen), HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  private armWatchdog(gen: number): void {
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
    this.watchdogTimer = setTimeout(() => {
      if (gen === this.gen) this.lost(`nothing received for ${HEARTBEAT_TIMEOUT_MS / 1000} s`);
    }, HEARTBEAT_TIMEOUT_MS);
    this.watchdogTimer.unref?.();
  }

  private async heartbeat(gen: number): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || gen !== this.gen) return;
    const t0 = Date.now();
    try {
      const info = await rpc.request<ServerInfo>('server.info', {}, { timeoutMs: HEARTBEAT_TIMEOUT_MS });
      if (gen !== this.gen) return;
      this.latencyMs = Date.now() - t0;
      this.armWatchdog(gen);
      // Catch Klippy state changes Moonraker sends no notification for (e.g. ending up in `error` after a restart).
      if (info.klippy_state !== undefined && info.klippy_state !== this.klippy.state) void this.onKlippyChanged(gen);
      this.scheduleEmit();
    } catch (err) {
      if (gen !== this.gen) return;
      if (err instanceof MoonrakerAuthError) this.authFailed();
      // Anything else: the watchdog decides when the connection is dead.
    }
  }

  // ---- Klippy state and discovery ----

  /** server.info + printer.info; then, if Klippy is ready, discovery and subscription. Throws on transport errors. */
  private async refreshKlippy(gen: number): Promise<void> {
    const seq = ++this.klippySeq;
    const rpc = this.rpc!;
    const t0 = Date.now();
    const si = await rpc.request<ServerInfo>('server.info');
    const latency = Date.now() - t0;
    let klippy: KlipperView['klippy'];
    let firmware = this.firmware;
    try {
      const pi = await rpc.request<PrinterInfo>('printer.info');
      klippy = { state: pi.state ?? 'disconnected', message: pi.state_message ?? null };
      firmware = pi.software_version ?? firmware;
    } catch (err) {
      if (!(err instanceof MoonrakerRpcError)) throw err;
      klippy = { state: si.klippy_connected === false ? 'disconnected' : (si.klippy_state ?? 'disconnected'), message: null };
    }
    if (gen !== this.gen || seq !== this.klippySeq) return;
    this.latencyMs = latency;
    this.firmware = firmware;
    if (klippy.state === 'ready') {
      try {
        await this.discover(gen, seq);
      } catch (err) {
        // Klippy went away between printer.info and discovery: report it as disconnected; the next notification or
        // heartbeat refreshes it.
        if (!(err instanceof MoonrakerRpcError)) throw err;
        if (gen === this.gen && seq === this.klippySeq) this.klippy = { state: 'disconnected', message: null };
        return;
      }
      if (gen !== this.gen || seq !== this.klippySeq) return;
    }
    this.klippy = klippy;
  }

  private async onKlippyChanged(gen: number): Promise<void> {
    try {
      await this.refreshKlippy(gen);
      if (gen === this.gen) this.scheduleEmit();
    } catch (err) {
      if (gen !== this.gen) return;
      if (err instanceof MoonrakerAuthError) this.authFailed();
      // Timeouts and closes are handled by the watchdog and onClose.
    }
  }

  private async discover(gen: number, seq: number): Promise<void> {
    const rpc = this.rpc!;
    const { objects } = await rpc.request<{ objects: string[] }>('printer.objects.list');
    const has = new Set(objects);
    const extruders = objects.filter((o) => /^extruder\d*$/.test(o)).sort((a, b) => extruderIndex(a) - extruderIndex(b));
    // Prefer a heated chamber (it has a target) over a bare sensor.
    const chamberObject = ['heater_generic chamber', 'temperature_sensor chamber', SNAPMAKER_CHAMBER].find((o) => has.has(o)) ?? null;
    const pins = objects.filter((o) => o.startsWith('output_pin ')).map((o) => o.slice('output_pin '.length));
    const configured = this.config.lightPin?.replace(/^output_pin\s+/, '');
    const lightPin = configured !== undefined ? (pins.includes(configured) ? configured : null) : (pins.find((p) => /light|led/i.test(p)) ?? null);
    const lightObject = configured === undefined && has.has(SNAPMAKER_LIGHT) ? SNAPMAKER_LIGHT : lightPin === null ? null : `output_pin ${lightPin}`;

    const cfg = await rpc.request<{ status?: Status }>('printer.objects.query', { objects: { configfile: ['settings'] } });
    const settings = isRecord(cfg.status?.configfile?.settings) ? (cfg.status.configfile.settings as Record<string, unknown>) : {};
    const nozzleDiameters = extruders.map((e) => {
      const section = settings[e];
      return isRecord(section) ? num(section.nozzle_diameter) : null;
    });

    const sub: Record<string, string[] | null> = {};
    const want = (name: string, fields: string[] | null): void => {
      if (has.has(name)) sub[name] = fields;
    };
    want('print_stats', ['state', 'filename', 'print_duration', 'filament_used', 'message', 'info']);
    want('exclude_object', ['objects', 'excluded_objects', 'current_object']);
    for (const o of objects) {
      if (o.startsWith('temperature_sensor ') || o.startsWith('temperature_fan ')) want(o, ['temperature']);
      else if (o.startsWith('AFC_lane ')) want(o, ['material', 'color', 'map']);
    }
    // Macros starting with an underscore are the printer's own helpers, hidden by its other screens too.
    const macros = objects
      .filter((o) => o.startsWith('gcode_macro ') && !o.startsWith('gcode_macro _'))
      .map((o) => o.slice('gcode_macro '.length).trim())
      .filter((m) => /^[\w.-]{1,64}$/.test(m))
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_MACROS);
    want('virtual_sdcard', ['progress']);
    want('toolhead', ['extruder', 'position', 'homed_axes', 'axis_minimum', 'axis_maximum']);
    want('bed_mesh', ['profile_name', 'mesh_min', 'mesh_max', 'probed_matrix']);
    want('gcode_move', ['speed_factor', 'gcode_position']);
    want('heater_bed', ['temperature', 'target']);
    for (const e of extruders) want(e, ['temperature', 'target']);
    want('fan', ['speed']);
    for (const o of objects) if (o.startsWith('fan_generic ')) want(o, ['speed']);
    if (chamberObject) want(chamberObject, ['temperature', 'target']);
    if (lightObject) want(lightObject, lightObject.startsWith('led ') ? ['color_data'] : ['value']);
    want(SNAPMAKER_FILAMENT_OBJECT, ['filament_type', 'filament_vendor', 'filament_color_rgba', 'filament_exist']);
    const res = await rpc.request<{ status?: Status }>('printer.objects.subscribe', { objects: sub });
    if (gen !== this.gen || seq !== this.klippySeq) return;

    this.status = isRecord(res.status) ? res.status : {};
    this.extruders = extruders;
    this.nozzleDiameters = nozzleDiameters;
    this.chamberObject = chamberObject;
    this.lightObject = lightObject;
    this.snapmaker = has.has(SNAPMAKER_FILAMENT_OBJECT);
    if (this.snapmaker && this.stockCamera && !this.stockCamera.source) void this.startStockCamera();
    this.macros = macros;
    this.statusChanged(gen);
  }

  // ---- webcams ----

  /** Moonraker's webcam list → MJPEG cameras. Never throws for a Moonraker-side error; never logs a URL. */
  private async loadWebcams(gen: number): Promise<void> {
    let list: Webcam[];
    try {
      const res = await this.rpc!.request<{ webcams?: Webcam[] }>('server.webcams.list');
      list = Array.isArray(res.webcams) ? res.webcams : [];
    } catch (err) {
      // No webcam component (or an unauthorised reply the next request will report): the printer just has no cameras.
      if (err instanceof MoonrakerRpcError && !(err instanceof MoonrakerAuthError)) list = [];
      else throw err;
    }
    if (gen !== this.gen) return;
    const base = this.config.webcamBaseUrl ?? `${this.config.tls ? 'https' : 'http'}://${this.config.host}`;
    const cameras: { id: string; label: string; url: string }[] = [];
    for (const w of list) {
      if (!isRecord(w) || w.enabled === false) continue;
      const name = typeof w.name === 'string' ? w.name : '';
      const service = typeof w.service === 'string' ? w.service : '';
      const snapshot = typeof w.snapshot_url === 'string' ? w.snapshot_url : '';
      const streamer = CAMERA_STREAMER_SERVICES.has(service) && CAMERA_STREAMER_SNAPSHOT.test(snapshot);
      if (!streamer && !MJPEG_SERVICES.has(service)) {
        if (!this.warnedServices.has(service)) {
          this.warnedServices.add(service);
          this.log.warn(`Skipping a webcam: service "${service}" is not an MJPEG stream`);
        }
        continue;
      }
      let url: string;
      try {
        const u = new URL(streamer ? snapshot.replace(CAMERA_STREAMER_SNAPSHOT, '/stream.mjpg') : String(w.stream_url ?? ''), base);
        // The URL becomes a go2rtc source, which also understands exec:, file:, rtsp: and more. The printer's config is
        // a weaker trust boundary than the hub, so only plain HTTP(S) MJPEG gets through.
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          if (!this.warnedServices.has(`scheme:${service}`)) {
            this.warnedServices.add(`scheme:${service}`);
            this.log.warn(`Skipping a "${service}" webcam: its stream URL is not http or https`);
          }
          continue;
        }
        url = u.href;
      } catch {
        continue; // unusable stream_url: skip without echoing it
      }
      const id = typeof w.uid === 'string' && w.uid ? w.uid : name;
      if (id) cameras.push({ id, label: name || id, url });
    }
    this.cameras = cameras;
  }

  // ---- notifications ----

  private onNotification(gen: number, method: string, params: unknown[]): void {
    switch (method) {
      case 'notify_status_update': {
        const diff = params[0];
        if (!isRecord(diff)) return;
        for (const [name, fields] of Object.entries(diff)) {
          if (isRecord(fields)) this.status[name] = { ...this.status[name], ...fields };
        }
        this.statusChanged(gen);
        return;
      }
      case 'notify_gcode_response': {
        const text = params[0];
        if (typeof text !== 'string' || !text || TEMP_REPORT.test(text)) return;
        this.addConsole([{ t: Date.now(), kind: 'response', text: text.slice(0, CONSOLE_TEXT_MAX) }]);
        return;
      }
      case 'notify_klippy_disconnected':
        this.klippy = { state: 'disconnected', message: null };
        this.scheduleEmit();
        void this.onKlippyChanged(gen);
        return;
      case 'notify_webcams_changed':
        // A failed request here means the connection is going away; the close/watchdog paths reconnect.
        this.loadWebcams(gen).then(
          () => gen === this.gen && this.scheduleEmit(),
          () => {},
        );
        return;
      case 'notify_klippy_ready':
      case 'notify_klippy_shutdown':
        void this.onKlippyChanged(gen);
        return;
    }
  }

  /** Track print-state transitions (bed-clear interlock) and filename changes (file metadata), then emit. */
  private statusChanged(gen: number): void {
    const ps = this.status.print_stats;
    const state = typeof ps?.state === 'string' ? ps.state : null;
    if (state !== null && state !== this.lastPrintState) {
      if (this.lastPrintState === null) this.bedClear = state === 'standby';
      else if (state === 'complete' || state === 'cancelled' || state === 'error') this.bedClear = false;
      this.finishAcknowledged = false;
      this.lastPrintState = state;
    }
    const filename = typeof ps?.filename === 'string' ? ps.filename : '';
    if (filename !== this.metaFor) {
      this.metaFor = filename;
      this.fileMeta = null;
      if (filename) void this.fetchMetadata(gen, filename);
    }
    this.scheduleEmit();
  }

  private async fetchMetadata(gen: number, filename: string): Promise<void> {
    try {
      const meta = await this.rpc!.request<Record<string, unknown>>('server.files.metadata', { filename });
      if (gen !== this.gen || filename !== this.metaFor) return;
      const layers = num(meta.layer_count);
      // The slicer's own weight for its own length: exact for this file's filament, whatever its density.
      const mm = num(meta.filament_total);
      const grams = num(meta.filament_weight_total);
      this.fileMeta = {
        estimatedTimeS: num(meta.estimated_time),
        layerCount: layers === null ? null : Math.round(layers),
        gramsPerMm: mm !== null && grams !== null && mm > 0 && grams > 0 ? grams / mm : null,
      };
      this.scheduleEmit();
    } catch (err) {
      // Moonraker has no metadata for it: the job just lacks estimates. A transport failure is retried after the
      // reconnect's discovery (forgetting the filename makes statusChanged fetch again).
      if (!(err instanceof MoonrakerRpcError) && filename === this.metaFor) this.metaFor = '';
    }
  }

  // ---- snapshots ----

  private view(): KlipperView {
    return {
      klippy: this.klippy,
      status: this.status,
      extruders: this.extruders,
      nozzleDiameters: this.nozzleDiameters,
      fileMeta: this.fileMeta,
      chamberObject: this.chamberObject,
      lightObject: this.lightObject,
      macros: this.macros,
      bedClear: this.bedClear,
      finishAcknowledged: this.finishAcknowledged,
      firmware: this.firmware,
      latencyMs: this.latencyMs,
    };
  }

  /** Emit now if the last emit was ≥ 500 ms ago, otherwise once when the window ends. */
  private scheduleEmit(): void {
    if (!this.running || this.emitTimer) return;
    const wait = this.lastEmitAt + EMIT_MIN_INTERVAL_MS - Date.now();
    if (wait <= 0) return this.emit();
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emit();
    }, wait);
    this.emitTimer.unref?.();
  }

  /** Emit immediately (a local state change the UI should see at once), cancelling any pending throttled emit. */
  private emitNow(): void {
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.emitTimer = null;
    this.emit();
  }

  private emit(): void {
    if (!this.running) return;
    this.lastEmitAt = Date.now();
    const s = this.snapshot();
    for (const l of [...this.listeners]) l(s);
  }
}

export const moonrakerDriverFactory: DriverFactory = Object.assign(
  ({ id, config, secrets, log, loopbackCameras }: Parameters<DriverFactory>[0]) =>
    new MoonrakerDriver(id, moonrakerConfigSchema.parse(config), { apiKey: secrets.apiKey || undefined }, log, { loopbackCameras }),
  { configSchema: moonrakerConfigSchema },
);
