import type { FilamentSlot, PrinterSnapshot } from '@printhub/shared';
import {
  CommandStateError,
  PrintStartError,
  UnsupportedCommandError,
  offlineSnapshot,
  type DriverCommand,
  type DriverFactory,
  type DriverLog,
  type PrintStart,
  type PrinterDriver,
} from '../driver.js';
import { printerFileName } from '../print-name.js';
import { BAMBU_CA_PEM } from './certs.js';
import { BambuAuthError, BambuCommandRefused, BambuConnectionLost, BambuMqtt, BambuTlsError } from './client.js';
import { bambuConfigSchema, bambuSecretsSchema, type BambuConfig, type BambuSecrets } from './config.js';
import { BambuNoUsbError, uploadToUsb, type BambuTlsOptions } from './ftps.js';
import { SPEED_LEVELS, toSnapshot, type BambuView } from './mapping.js';
import { projectFileBody } from './print.js';
import {
  activeExtruder,
  extruderCount,
  firmwareFrom,
  isSigningRequired,
  mergeReport,
  modelFrom,
  supportsInternalStorage,
  type BambuModel,
  type BambuPrint,
} from './report.js';
import { TUNNEL_CERTIFICATE_REASON, TunnelUnavailableError, uploadToInternal } from './tunnel.js';

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
const BACKOFF_JITTER = 0.2;
const AUTH_RETRY_MS = 60_000;
/** No report for this long → ask for one (a quiet idle printer may simply have nothing to say). */
const SILENCE_PROBE_MS = 40_000;
/** Still no report at all for this long → the connection is dead. */
const SILENCE_TIMEOUT_MS = 60_000;
const PUSHALL_INTERVAL_MS = 5 * 60_000;
const PUSHALL_MIN_INTERVAL_MS = 3_000;
const EMIT_MIN_INTERVAL_MS = 500;
const READ_ONLY_REASON = 'Needs Bambu Developer Mode';
const TEMP_MAX = { nozzle: 350, bed: 120, chamber: 65 };
const FAN_PARTS = new Map<string, number>([
  ['part', 1],
  ['aux', 2],
  ['chamber', 3],
]);
const CAMERA_PORT = 322;
const CAMERA_PATH = '/streaming/live/1';
/** How long the printer gets to confirm a `project_file` (acks can take 80-210 s). */
const START_TIMEOUT_MS = 5 * 60_000;
/** `project_file` is only sent in these states (sending it while busy can cancel the running job on some models). */
const STARTABLE_STATES = new Set(['IDLE', 'FINISH', 'FAILED']);
/** After the upload, how long to wait for a full report when the connection dropped meanwhile (pushall answers in seconds). */
const STATE_WAIT_MS = 10_000;
const NEEDS_3MF = 'Bambu printers need a .gcode.3mf file from Bambu Studio or OrcaSlicer';
const CERTIFICATE_FAILED = "The printer's certificate could not be verified";
const INTERNAL_UNAVAILABLE = `Couldn't reach the printer's internal storage. Try again, or set "Upload to" to USB stick in the printer's settings`;

type Link = 'offline' | 'online' | 'auth' | 'tls';
type Obj = Record<string, unknown>;

const NOOP_LOG: DriverLog = { info: () => {}, warn: () => {} };
function isFullReport(print: unknown): boolean {
  if (!isObj(print) || (print.command !== undefined && print.command !== 'push_status')) return false;
  return typeof print.gcode_state === 'string' && (print.ams !== undefined || print.device !== undefined);
}
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Bambu Lab printers (H2C, P2S) over LAN MQTT. start() never waits on the network: the driver connects in the
 * background, reports `offline` until the printer has sent a report, and reconnects forever with backoff (every 60 s
 * after a rejected access code). The serial and the access code never reach a log line, an error or a snapshot.
 */
export class BambuDriver implements PrinterDriver {
  private readonly listeners = new Set<(s: PrinterSnapshot) => void>();
  private running = false;
  /** Bumped on every (re)connect and teardown; callbacks from an older connection compare and bail. */
  private gen = 0;
  private client: BambuMqtt | null = null;
  private link: Link = 'offline';
  /** A report arrived on the current connection. */
  private reporting = false;
  private attempt = 0;
  /** The failure already logged in this offline streak (logged once per streak and kind). */
  private warned: Link | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private pushallTimer: ReturnType<typeof setInterval> | null = null;
  /** A pushall deferred until 3 s after the previous one. */
  private pushallDelayTimer: ReturnType<typeof setTimeout> | null = null;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEmitAt = -Infinity;
  private lastPushallAt = -Infinity;
  private pushallSentAt: number | null = null;

  private print: BambuPrint = {};
  private model: BambuModel;
  private firmware: string | null = null;
  private productName: string | null = null;
  private lastActive = 0;
  private lastGcodeState: string | null = null;
  private bedClear = false;
  private finishAcknowledged = false;
  private latencyMs: number | null = null;
  /**
   * A command was refused for want of a signature on this connection. Cleared on reconnect and by a full report with
   * the signing bit clear (the user may have turned on Developer Mode since).
   */
  private commandRefused = false;
  /** Command names whose missing reply was already logged (once per kind, for the driver's lifetime). */
  private readonly noReplyLogged = new Set<string>();
  /** Uploads (tunnel and FTPS) run one at a time: the printer allows few sessions. */
  private uploadQueue: Promise<unknown> = Promise.resolve();
  /**
   * `auto` storage met a definitive tunnel refusal on this firmware: later uploads go straight to the USB stick until
   * the firmware changes. Transient failures are never remembered.
   */
  private tunnelRefused = false;
  /** Storage paths already logged (each once per driver instance). */
  private readonly storageLogged = new Set<'internal' | 'usb'>();
  /**
   * Starts waiting on the printer: each sees every report (after it is merged), across reconnects; stop() cancels
   * them all with 'Cancelled'.
   */
  private readonly waiters = new Set<{ onReport(msg: Obj): void; cancel(err: PrintStartError): void }>();
  /** While > 0 the silence watchdog never declares the connection lost (the printer may be parsing a file). */
  private watchdogHolds = 0;

  constructor(
    readonly printerId: string,
    private readonly config: BambuConfig,
    private readonly secrets: BambuSecrets,
    private readonly log: DriverLog = NOOP_LOG,
    private readonly opts: { port?: number; ftpsPort?: number; tunnelPort?: number; ca?: string } = {},
  ) {
    this.model = modelFrom(null, secrets.serial);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const w of [...this.waiters]) w.cancel(new PrintStartError('Cancelled'));
    this.waiters.clear();
    this.watchdogHolds = 0;
    this.teardown();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.retryTimer = this.emitTimer = null;
    this.link = 'offline';
  }

  onSnapshot(listener: (s: PrinterSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async command(cmd: DriverCommand): Promise<void> {
    if (this.link !== 'online' || !this.reporting) throw new UnsupportedCommandError('Printer is not connected');
    const snap = this.snapshot();
    const caps = snap.capabilities.commands;
    const need = (ok: boolean, what: string): void => {
      if (!ok) throw new UnsupportedCommandError(snap.capabilities.readOnlyReason ?? `${what} is not available right now`);
    };
    switch (cmd.kind) {
      case 'confirmBedClear':
        // Purely local: the interlock lives in the hub, the printer knows nothing about it.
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
      case 'pause':
        need(caps.pauseResume, 'Pause');
        if (snap.state !== 'printing') throw new CommandStateError('Not printing');
        return this.request({ print: { command: 'pause', param: '' } });
      case 'resume':
        need(caps.pauseResume, 'Resume');
        if (snap.state !== 'paused') throw new CommandStateError('Not paused');
        return this.request({ print: { command: 'resume', param: '' } });
      case 'cancel':
        need(caps.cancel, 'Cancel');
        if (snap.state !== 'printing' && snap.state !== 'paused') throw new CommandStateError('No print to cancel');
        return this.request({ print: { command: 'stop', param: '' } });
      case 'estop':
        // No safe firmware emergency stop over MQTT: the closest thing is stopping the print.
        need(caps.estop, 'Emergency stop');
        return this.request({ print: { command: 'stop', param: '' } });
      case 'setTemp': {
        need(caps.setTemps, 'Setting temperatures');
        const c = cmd.celsius;
        const within = (max: number): void => {
          if (!Number.isFinite(c) || c < 0 || c > max) throw new CommandStateError(`Temperature must be 0-${max} °C`);
        };
        if (cmd.target === 'bed') {
          within(TEMP_MAX.bed);
          return this.gcode(`M140 S${Math.round(c)}`);
        }
        if (cmd.target === 'chamber') {
          need(snap.capabilities.chamberTemp, 'Chamber temperature');
          within(TEMP_MAX.chamber);
          return this.gcode(`M141 S${Math.round(c)}`);
        }
        const tool = cmd.target.tool;
        const count = extruderCount(this.print);
        if (!Number.isInteger(tool) || tool < 0 || tool >= count) throw new CommandStateError(`No tool T${tool}`);
        within(TEMP_MAX.nozzle);
        if (count === 1) return this.gcode(`M104 S${Math.round(c)}`);
        return this.request({ print: { command: 'set_nozzle_temp', extruder_index: tool, target_temp: Math.round(c) } });
      }
      case 'setFan': {
        need(caps.setFan, 'Fan control');
        const part = FAN_PARTS.get(cmd.fan);
        if (part === undefined) throw new UnsupportedCommandError(`Fan ${cmd.fan} is not available`);
        if (!Number.isFinite(cmd.pct) || cmd.pct < 0 || cmd.pct > 100) throw new CommandStateError('Fan speed must be 0-100 %');
        return this.gcode(`M106 P${part} S${Math.round((cmd.pct * 255) / 100)}`);
      }
      case 'setSpeed': {
        need(caps.setSpeed, 'Speed control');
        if (!Number.isFinite(cmd.pct)) throw new CommandStateError('Invalid speed');
        const levels = Object.entries(SPEED_LEVELS).map(([level, pct]) => ({ level, pct }));
        const nearest = levels.reduce((best, l) => (Math.abs(l.pct - cmd.pct) < Math.abs(best.pct - cmd.pct) ? l : best));
        return this.request({ print: { command: 'print_speed', param: nearest.level } });
      }
      case 'setLight':
        need(caps.setLight && snap.capabilities.light, 'Light control');
        return this.request({
          system: {
            command: 'ledctrl',
            led_node: 'chamber_light',
            led_mode: cmd.on ? 'on' : 'off',
            led_on_time: 500,
            led_off_time: 500,
            loop_times: 0,
            interval_time: 0,
          },
        });
      default:
        throw new UnsupportedCommandError();
    }
  }

  /** The go2rtc source for the camera (a secret: it carries the access code). Null when the printer has no camera on. */
  cameraSource(cameraId: string): string | null {
    if (!this.snapshot().capabilities.cameras.some((c) => c.id === cameraId)) return null;
    const url = `bblp:${this.secrets.accessCode}@${this.config.host}:${CAMERA_PORT}${CAMERA_PATH}`;
    // go2rtc's own RTSP source understands rtspx://; ffmpeg only knows rtsps://, with the bambu input template.
    return this.config.cameraVia === 'ffmpeg' ? `ffmpeg:rtsps://${url}#input=bambu#video=copy` : `rtspx://${url}`;
  }

  /**
   * Upload the file (internal storage through the port-6000 tunnel, or the USB stick over FTPS, per `storage`) and
   * send `project_file` (QoS 0, never re-sent). Resolves when the printer confirms the start; every failure is a
   * PrintStartError.
   */
  async startPrint(req: PrintStart, signal: AbortSignal): Promise<void> {
    try {
      await this.runStart(req, signal);
    } catch (err) {
      if (err instanceof PrintStartError && err.message !== 'Cancelled') this.log.warn(this.redact(`Bambu print start failed: ${err.message}`));
      throw err;
    }
  }

  private async runStart(req: PrintStart, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new PrintStartError('Cancelled');
    if (this.link !== 'online' || !this.reporting || !this.client) throw new PrintStartError('The printer is not connected');
    const snap = this.snapshot();
    if (!snap.capabilities.commands.start) throw new PrintStartError(snap.capabilities.readOnlyReason ?? "This printer can't start prints from Printhub");
    if (req.file.kind !== 'gcode.3mf') throw new PrintStartError(NEEDS_3MF);
    if (typeof this.print.gcode_state !== 'string' || !STARTABLE_STATES.has(this.print.gcode_state)) throw new PrintStartError('The printer is busy');
    if (!this.wantsTunnel() && this.print.sdcard === false) throw new BambuNoUsbError();
    const mapping = req.mapping.map((id, i): FilamentSlot | null => {
      if (id === null) return null;
      const slot = snap.slots.find((s) => s.id === id);
      if (!slot) throw new PrintStartError(`Choose a slot for filament ${i + 1}`);
      return slot;
    });

    const remoteName = printerFileName(req.file.name, req.jobId, 'gcode.3mf');
    const url = await this.serialized(() => this.upload(req.file.path, remoteName, signal), signal);
    if (signal.aborted || !this.running) throw new PrintStartError('Cancelled');

    // The upload can take minutes: never send project_file to a printer that became busy meanwhile.
    await this.waitForReport(signal);
    if (this.link !== 'online' || !this.client) throw new PrintStartError('The printer is not connected');
    if (typeof this.print.gcode_state !== 'string' || !STARTABLE_STATES.has(this.print.gcode_state)) throw new PrintStartError('The printer is busy');

    const body = projectFileBody({
      jobId: req.jobId,
      remoteName,
      url,
      plate: req.plate,
      displayName: req.file.name,
      mapping,
      bedLeveling: req.bedLeveling,
      dualNozzle: extruderCount(this.print) >= 2,
      model: this.model,
    });
    await this.sendAndAwaitStart(body, signal, req.onSent);
  }

  /**
   * Whether this upload tries the tunnel: always for `internal`; for `auto` when the printer advertises it, unless a
   * definitive refusal was seen on this firmware. Without a USB stick a remembered refusal is ignored: USB can't work.
   */
  private wantsTunnel(): boolean {
    const storage = this.config.storage;
    if (storage === 'internal') return true;
    if (storage !== 'auto' || !supportsInternalStorage(this.print)) return false;
    return !this.tunnelRefused || this.print.sdcard === false;
  }

  /**
   * Upload through the tunnel or to the USB stick (decided when this upload's turn comes); returns the `project_file`
   * url. With `auto` storage, TunnelUnavailableError (nothing was sent yet) falls back to the USB stick, and a
   * definitive refusal is remembered for this firmware; any other tunnel error rejects as it is.
   */
  private async upload(localPath: string, remoteName: string, signal: AbortSignal): Promise<string> {
    if (this.wantsTunnel()) {
      try {
        await uploadToInternal(this.tlsOptions(this.opts.tunnelPort), this.secrets.accessCode, localPath, remoteName, signal);
        this.logStorage('internal', 'Bambu uploads go to internal storage');
        return `brtc://emmc/${remoteName}`;
      } catch (err) {
        if (!(err instanceof TunnelUnavailableError)) throw err;
        if (this.config.storage === 'internal') {
          this.log.info(this.redact(`Bambu internal storage unavailable (${err.reason})`));
          throw new PrintStartError(INTERNAL_UNAVAILABLE);
        }
        if (err.definitive) this.tunnelRefused = true;
        if (this.print.sdcard === false) {
          this.log.info(this.redact(`Bambu internal storage unavailable (${err.reason}); no USB stick to fall back to`));
          // The real problem is the certificate, not the missing stick.
          if (err.reason === TUNNEL_CERTIFICATE_REASON) throw new PrintStartError(CERTIFICATE_FAILED);
          throw new BambuNoUsbError();
        }
        this.log.info(this.redact(`Bambu internal storage unavailable (${err.reason}); trying the USB stick`));
      }
    }
    if (this.print.sdcard === false) throw new BambuNoUsbError();
    await uploadToUsb(this.tlsOptions(this.opts.ftpsPort), this.secrets.accessCode, localPath, remoteName, signal);
    this.logStorage('usb', 'Bambu uploads go to the USB stick');
    return `ftp://${remoteName}`;
  }

  private tlsOptions(port: number | undefined): BambuTlsOptions {
    return { host: this.config.host, port, serial: this.secrets.serial, ca: this.opts.ca ?? BAMBU_CA_PEM, verifyCertificate: this.config.verifyCertificate };
  }

  private logStorage(path: 'internal' | 'usb', message: string): void {
    if (this.storageLogged.has(path)) return;
    this.storageLogged.add(path);
    this.log.info(this.redact(message));
  }

  /** Run `fn` after every earlier upload has settled. An abort while queued rejects 'Cancelled' at once. */
  private serialized<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const prev = this.uploadQueue;
    const turn = new Promise<void>((resolve, reject) => {
      const onAbort = (): void => reject(new PrintStartError('Cancelled'));
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      void prev.then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
    const run = turn.then(fn);
    // The next upload waits for the previous one even if this one was cancelled before its turn.
    this.uploadQueue = Promise.allSettled([prev, run]);
    return run;
  }

  /** Wait (up to 10 s) until the current connection has merged a full report that carries `gcode_state`. */
  private waitForReport(signal: AbortSignal): Promise<void> {
    const ready = (): boolean => this.link === 'online' && this.reporting && typeof this.print.gcode_state === 'string';
    if (ready()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const done = (err?: PrintStartError): void => {
        if (!this.waiters.delete(waiter)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = (): void => done(new PrintStartError('Cancelled'));
      const waiter = { onReport: () => (ready() ? done() : undefined), cancel: done };
      this.waiters.add(waiter);
      const timer = setTimeout(() => done(), STATE_WAIT_MS);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Publish `project_file` once and wait up to 5 min for our start. The silence watchdog is held meanwhile:
   * reconnecting while the printer parses the file fails the print.
   *
   * What counts as ours: a `project_file` echo whose `subtask_id` or `sequence_id` is ours (SUCCESS resolves, FAIL
   * rejects; a FAIL echo carrying neither id is also taken as ours); a report whose `subtask_id` is ours; or a
   * report with `gcode_state` PREPARE/RUNNING and no `subtask_id` at all. A report naming another subtask is ignored.
   */
  private sendAndAwaitStart(body: Record<string, unknown>, signal: AbortSignal, onSent?: () => void): Promise<void> {
    // An abort that landed during the last checks: nothing has been sent yet.
    if (signal.aborted) return Promise.reject(new PrintStartError('Cancelled'));
    const ourId = String(body.subtask_id);
    let ourSeq: string | null = null;
    const idOf = (v: unknown): string | null => (typeof v === 'string' || typeof v === 'number' ? String(v) : null);
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (err?: PrintStartError): void => {
        if (!this.waiters.delete(waiter)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.releaseWatchdog();
        if (err) reject(err);
        else resolve();
      };
      const onAbort = (): void => finish(new PrintStartError('Cancelled'));
      const watch = (msg: Obj): void => {
        const p = msg.print;
        if (!isObj(p)) return;
        const subtask = idOf(p.subtask_id);
        if (p.command === 'project_file') {
          const seq = idOf(p.sequence_id);
          const ours = subtask === ourId || (seq !== null && seq === ourSeq);
          const result = typeof p.result === 'string' ? p.result.toUpperCase() : '';
          if ((result === 'FAIL' || result === 'FAILED') && (ours || (subtask === null && seq === null))) {
            const reason = typeof p.reason === 'string' ? this.redact(p.reason).trim().slice(0, 200) : '';
            return finish(new PrintStartError(reason ? `The printer refused to start: ${reason}` : 'The printer refused to start', { refused: true }));
          }
          if (result === 'SUCCESS' && ours) finish();
          return;
        }
        if (subtask !== null) {
          if (subtask === ourId) finish();
          return;
        }
        if (p.gcode_state === 'PREPARE' || p.gcode_state === 'RUNNING') finish();
      };
      const waiter = { onReport: watch, cancel: finish };

      this.waiters.add(waiter);
      this.holdWatchdog();
      timer = setTimeout(() => finish(new PrintStartError("The printer didn't start the print")), START_TIMEOUT_MS);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        if (!this.client) throw new Error('not connected');
        ourSeq = this.client.send({ print: body });
      } catch {
        finish(new PrintStartError('Lost the connection to the printer before the print could start'));
        return;
      }
      onSent?.();
    });
  }

  private holdWatchdog(): void {
    this.watchdogHolds++;
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  private releaseWatchdog(): void {
    this.watchdogHolds = Math.max(0, this.watchdogHolds - 1);
    if (this.watchdogHolds === 0 && this.client && this.link === 'online') this.armWatchdog(this.gen);
  }

  private gcode(line: string): Promise<void> {
    return this.request({ print: { command: 'gcode_line', param: `${line}\n` } });
  }

  /** Publish a command and wait for the printer's verdict. A silent printer counts as accepted after 5 s. */
  private async request(body: Parameters<BambuMqtt['request']>[0]): Promise<void> {
    const client = this.client;
    if (!client) throw new UnsupportedCommandError('Printer is not connected');
    try {
      const result = await client.request(body);
      if (result === 'no-reply') {
        const name = String(Object.values(body)[0]?.command ?? 'command');
        if (!this.noReplyLogged.has(name)) {
          this.noReplyLogged.add(name);
          this.log.info(`Printer did not confirm "${name}"; assuming it was accepted`);
        }
      }
    } catch (err) {
      // The printer's reason text stays out of the error: it reaches users.
      if (err instanceof BambuCommandRefused) {
        if (!err.signing) throw new CommandStateError('The printer refused the command');
        this.commandRefused = true;
        this.emitNow();
        throw new UnsupportedCommandError(READ_ONLY_REASON);
      }
      if (err instanceof BambuConnectionLost) throw new CommandStateError('The printer disconnected before answering');
      throw new UnsupportedCommandError('Printer is not connected');
    }
  }

  snapshot(): PrinterSnapshot {
    if (this.link === 'offline' || (this.link === 'online' && !this.reporting)) return offlineSnapshot(this.printerId);
    return toSnapshot(this.printerId, this.view(this.link));
  }

  // ---- connection lifecycle ----

  private async connect(): Promise<void> {
    const gen = ++this.gen;
    const client = new BambuMqtt({
      host: this.config.host,
      port: this.opts.port,
      serial: this.secrets.serial,
      accessCode: this.secrets.accessCode,
      ca: this.opts.ca ?? BAMBU_CA_PEM,
      verifyCertificate: this.config.verifyCertificate,
    });
    this.client = client;
    client.onReport((msg) => {
      if (gen === this.gen) this.onReport(gen, msg);
    });
    client.onClose(() => {
      if (gen === this.gen) this.lost('connection closed');
    });
    try {
      await client.connect();
      if (gen !== this.gen) return;
      this.link = 'online';
      this.warned = null;
      this.log.info('Bambu printer connected');
      this.armWatchdog(gen);
      this.pushall();
      client.send({ info: { command: 'get_version' } });
      this.pushallTimer = setInterval(() => {
        if (gen === this.gen) this.pushall();
      }, PUSHALL_INTERVAL_MS);
      this.pushallTimer.unref?.();
      this.scheduleEmit();
    } catch (err) {
      if (gen !== this.gen) return;
      if (err instanceof BambuAuthError) this.failed('auth', AUTH_RETRY_MS, 'Bambu printer rejected the access code; retrying every 60 s');
      else if (err instanceof BambuTlsError) this.failed('tls', this.backoffMs(), `Bambu printer: ${err.message}`);
      else this.lost(err instanceof Error ? err.message : String(err));
    }
  }

  /** Close the current connection and silence its callbacks and timers. */
  private teardown(): void {
    this.gen++;
    const client = this.client;
    this.client = null;
    client?.close();
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    if (this.pushallTimer) clearInterval(this.pushallTimer);
    if (this.pushallDelayTimer) clearTimeout(this.pushallDelayTimer);
    this.watchdogTimer = this.probeTimer = this.pushallTimer = this.pushallDelayTimer = null;
    this.reporting = false;
    // The next connection re-evaluates read-only from the printer's `fun` bit.
    this.commandRefused = false;
    // Nothing from the old connection may be shown as live: the next full report rebuilds it.
    this.print = {};
    this.latencyMs = null;
    this.pushallSentAt = null;
  }

  private lost(reason: string): void {
    if (!this.running) return;
    this.failed('offline', this.backoffMs(), `Bambu printer connection lost (${reason}); reconnecting`);
  }

  private failed(link: Exclude<Link, 'online'>, retryMs: number, message: string): void {
    if (!this.running) return;
    this.teardown();
    if (this.warned !== link) {
      this.warned = link;
      this.log.warn(this.redact(message));
    }
    this.link = link;
    this.scheduleRetry(retryMs);
    this.scheduleEmit();
  }

  /** Defence in depth: no message from below may echo the serial or the access code. */
  private redact(s: string): string {
    return s.split(this.secrets.serial).join('<serial>').split(this.secrets.accessCode).join('<access code>');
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

  /** After 40 s without a report ask for one (pushall); only after 60 s without any report is the connection lost. */
  private armWatchdog(gen: number): void {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (gen === this.gen) this.pushall();
    }, SILENCE_PROBE_MS);
    this.probeTimer.unref?.();
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
    this.watchdogTimer = null;
    if (this.watchdogHolds > 0) return;
    this.watchdogTimer = setTimeout(() => {
      if (gen === this.gen) this.lost(`no report for ${SILENCE_TIMEOUT_MS / 1000} s`);
    }, SILENCE_TIMEOUT_MS);
    this.watchdogTimer.unref?.();
  }

  /** Ask for the full state; never more often than every 3 s (also across reconnects): a request too soon is deferred. */
  private pushall(): void {
    const client = this.client;
    if (!client || this.pushallDelayTimer) return;
    const wait = this.lastPushallAt + PUSHALL_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) {
      this.pushallDelayTimer = setTimeout(() => {
        this.pushallDelayTimer = null;
        this.pushall();
      }, wait);
      this.pushallDelayTimer.unref?.();
      return;
    }
    try {
      client.send({ pushing: { command: 'pushall', version: 1, push_target: 1 } });
      this.lastPushallAt = this.pushallSentAt = Date.now();
    } catch {
      // Not connected any more: the close path reconnects.
    }
  }

  // ---- reports ----

  private onReport(gen: number, msg: Obj): void {
    this.armWatchdog(gen);
    if (this.pushallSentAt !== null) {
      this.latencyMs = Date.now() - this.pushallSentAt;
      this.pushallSentAt = null;
    }
    const print = msg.print;
    // Only status frames: command replies ({command, sequence_id, result}) are the client's business.
    if (isObj(print) && (print.command === undefined || print.command === 'push_status')) {
      this.print = mergeReport(this.print, print);
      const device = isObj(this.print.device) ? this.print.device : {};
      const extruder = isObj(device.extruder) ? device.extruder : {};
      this.lastActive = activeExtruder(extruder.state, this.lastActive);
      this.trackGcodeState();
    }
    const info = msg.info;
    if (isObj(info) && info.command === 'get_version') {
      const { productName, firmware } = firmwareFrom(msg);
      this.productName = productName;
      this.model = modelFrom(productName, this.secrets.serial);
      const name = this.model === 'other' ? productName : this.model;
      const prev = this.firmware;
      this.firmware = firmware === null ? null : name ? `${name} ${firmware}` : firmware;
      // A firmware update may have added the tunnel (null → known is the first answer, not a change).
      if (prev !== null && this.firmware !== null && this.firmware !== prev) this.tunnelRefused = false;
    }
    // Online only once a full report has merged on this connection. Heuristic: a push_status frame that carries
    // gcode_state together with the bulk sections `ams` or `device`, which deltas rarely include. Whether real
    // firmware marks full reports (e.g. `msg: 0`) is an open hardware question.
    const full = isFullReport(msg.print);
    if (!this.reporting && full) {
      this.reporting = true;
      this.attempt = 0; // a printer that accepts and then drops without reporting keeps backing off
    }
    // A full report that itself carries `fun` with the signing bit clear (Developer Mode turned on) lifts an earlier
    // refusal. A report without `fun` says nothing, even if an earlier merge left a clear value behind.
    if (full && this.commandRefused && isObj(msg.print) && typeof msg.print.fun === 'string' && /^[0-9a-fA-F]+$/.test(msg.print.fun) && !isSigningRequired(msg.print)) {
      this.commandRefused = false;
    }
    // After merging, so waiters see the state this report brings.
    for (const w of [...this.waiters]) w.onReport(msg);
    this.scheduleEmit();
  }

  /** The bed-clear interlock: a finished or failed print leaves the bed occupied until the operator confirms. */
  private trackGcodeState(): void {
    const state = typeof this.print.gcode_state === 'string' ? this.print.gcode_state : null;
    if (state === null || state === this.lastGcodeState) return;
    if (this.lastGcodeState === null) this.bedClear = state === 'IDLE';
    else if (state === 'FINISH' || state === 'FAILED') this.bedClear = false;
    this.finishAcknowledged = false;
    this.lastGcodeState = state;
  }

  // ---- snapshots ----

  private view(link: Exclude<Link, 'offline'>): BambuView {
    return {
      print: this.print,
      model: this.model,
      productName: this.productName,
      serialPrefix: this.secrets.serial.slice(0, 3),
      firmware: this.firmware,
      lastActive: this.lastActive,
      link,
      signingRequired: isSigningRequired(this.print) || this.commandRefused,
      bedClear: this.bedClear,
      finishAcknowledged: this.finishAcknowledged,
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

export const bambuDriverFactory: DriverFactory = Object.assign(
  ({ id, config, secrets, log }: Parameters<DriverFactory>[0]) =>
    new BambuDriver(id, bambuConfigSchema.parse(config), bambuSecretsSchema.parse(secrets), log),
  { configSchema: bambuConfigSchema, secretsSchema: bambuSecretsSchema },
);
