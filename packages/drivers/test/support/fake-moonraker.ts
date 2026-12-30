import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';

export interface FakeMoonrakerOptions {
  toolCount?: number; // default 4 (extruder, extruder1..3)
  /**
   * When set, clients must present it. Like Moonraker, an unauthenticated websocket is still accepted, but every
   * request on it is answered with JSON-RPC error -32602 "Unauthorized" (Moonraker maps HTTP 401 to -32602).
   */
  apiKey?: string | null;
  /** Simulate a reverse proxy that refuses an unauthenticated upgrade with a plain HTTP 401. */
  rejectUnauthorizedUpgrade?: boolean;
  /** Message of the -32602 error for unauthenticated requests (default 'Unauthorized'), to test other wordings. */
  unauthorizedMessage?: string;
  webcams?: { name: string; uid: string; service: string; stream_url: string; snapshot_url: string; enabled: boolean }[];
  /** false = Moonraker without the webcam component: server.webcams.list answers -32601 (its 404). Default true. */
  webcamComponent?: boolean;
  chamber?: 'temperature_sensor chamber' | 'heater_generic chamber' | null; // default 'temperature_sensor chamber'
  lightPin?: string | null; // default 'caselight' (an output_pin)
  port?: number; // default 0 (random)
  /** Extra Klipper objects the printer has from the start, e.g. macros, sensors or exclude_object. */
  extraStatus?: Record<string, Record<string, unknown>>;
}

type Status = Record<string, Record<string, unknown>>;
type KlippyState = 'ready' | 'startup' | 'shutdown' | 'error';

interface Client {
  ws: WebSocket;
  /** null = not subscribed; otherwise object name -> field list (null = all fields). */
  subscription: Record<string, string[] | null> | null;
  authorized: boolean;
}

interface RpcRequest {
  id?: number | string | null;
  method?: unknown;
  params?: unknown;
}

const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INVALID_PARAMS = -32602;
// Moonraker's own error mapping (common.py execute_method): ServerError 404 -> -32601, 401 -> -32602, others verbatim.
const RPC_UNAUTHORIZED = -32602;
const KLIPPY_NOT_CONNECTED = 503; // klippy_connection.py: ServerError("Klippy Host not connected", 503)
const KLIPPY_REQUEST_ERROR = 400; // a Klipper-side error is relayed as ServerError(<message>, 400)

const eventtime = (): number => performance.now() / 1000;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A scriptable stand-in for Moonraker on Kalico: the JSON-RPC websocket subset the Printhub driver uses.
 * Listens on 127.0.0.1. Tests and developers script it through setStatus/setKlippy/setFileMetadata.
 */
export class FakeMoonraker {
  readonly calls: { method: string; params: unknown }[] = [];
  readonly port: number;

  private readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<Client>();
  private readonly status: Status;
  /** Files received through POST /server/files/upload, keyed by gcodes-relative path. */
  readonly files = new Map<string, Buffer>();
  /** Headers of every upload request received (including refused ones). */
  readonly uploadHeaders: IncomingMessage['headers'][] = [];
  private readonly metadata = new Map<string, Record<string, unknown>>();
  private readonly opts: FakeMoonrakerOptions;
  private readonly toolCount: number;
  private klippyState: KlippyState = 'ready';
  private klippyMessage = 'Printer is ready';
  private unresponsive = false;
  private uploadDelayMs = 0;
  private replyDelayMs = 0;
  private readonly failures = new Map<string, { code: number; message: string }>();

  static async start(opts: FakeMoonrakerOptions = {}): Promise<FakeMoonraker> {
    let self: FakeMoonraker | undefined;
    const http = createServer((req, res) => {
      if (self && req.method === 'POST' && req.url === '/server/files/upload') void self.onUpload(req, res);
      else if (self?.monitor && req.method === 'GET' && req.url === '/server/files/camera/monitor.jpg') self.onMonitor(req, res);
      else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
    });
    self = new FakeMoonraker(http, (http.address() as AddressInfo).port, opts);
    return self;
  }

  private constructor(http: Server, port: number, opts: FakeMoonrakerOptions) {
    this.http = http;
    this.port = port;
    this.opts = opts;
    this.toolCount = Math.max(1, opts.toolCount ?? 4);
    this.status = { ...this.initialStatus(), ...clone(opts.extraStatus ?? {}) };
    this.wss = new WebSocketServer({ noServer: true });
    http.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
  }

  /** Merge a patch into the status and push the changed fields to subscribers as notify_status_update. */
  setStatus(patch: Status): void {
    const changed: Status = {};
    for (const [obj, fields] of Object.entries(patch)) {
      const cur = (this.status[obj] ??= {});
      for (const [k, v] of Object.entries(fields)) {
        if (same(cur[k], v)) continue;
        cur[k] = clone(v);
        (changed[obj] ??= {})[k] = clone(v);
      }
    }
    if (Object.keys(changed).length === 0) return;
    const t = eventtime();
    for (const c of this.clients) {
      if (!c.subscription) continue;
      const filtered = this.filter(changed, c.subscription);
      if (Object.keys(filtered).length > 0) this.send(c.ws, { jsonrpc: '2.0', method: 'notify_status_update', params: [filtered, t] });
    }
  }

  setKlippy(state: KlippyState, message?: string): void {
    this.klippyState = state;
    this.klippyMessage =
      message ?? { ready: 'Printer is ready', startup: 'Printer is starting up', shutdown: 'Printer is shutdown', error: 'Klippy host disconnected' }[state];
    this.setStatus({ webhooks: { state, state_message: this.klippyMessage } });
    const method = { ready: 'notify_klippy_ready', startup: 'notify_klippy_disconnected', shutdown: 'notify_klippy_shutdown', error: 'notify_klippy_disconnected' }[state];
    for (const c of this.clients) this.send(c.ws, { jsonrpc: '2.0', method });
  }

  /** What `server.gcode_store` answers: Moonraker's stored console. */
  gcodeStore: { message: string; time: number; type: 'command' | 'response' }[] = [];

  /** Push a console answer from Klipper to every client. */
  gcodeResponse(text: string): void {
    for (const c of this.clients) this.send(c.ws, { jsonrpc: '2.0', method: 'notify_gcode_response', params: [text] });
  }

  /** The still picture of a Snapmaker's own camera, or null for a printer without one. */
  monitor: { jpeg: Buffer; writtenAt: number } | null = null;
  /** Called when a client asks for the camera to wake (`camera.start_monitor`). */
  onWake: () => void = () => {};
  /** Headers of every request for the still picture. */
  readonly monitorHeaders: IncomingMessage['headers'][] = [];

  private onMonitor(req: IncomingMessage, res: ServerResponse): void {
    this.monitorHeaders.push(req.headers);
    const { jpeg, writtenAt } = this.monitor!;
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpeg.length, 'last-modified': new Date(writtenAt).toUTCString() });
    res.end(jpeg);
  }

  /** Push a bare notification (no params) to every client, e.g. notify_webcams_changed. */
  notify(method: string): void {
    for (const c of this.clients) this.send(c.ws, { jsonrpc: '2.0', method });
  }

  setFileMetadata(filename: string, meta: Record<string, unknown>): void {
    this.metadata.set(filename, { filename, ...clone(meta) });
  }

  /** Number of open websockets. */
  get connectionCount(): number {
    return this.clients.size;
  }

  /** Terminates every websocket without a close handshake, as a network drop would. */
  dropConnections(): void {
    for (const c of this.clients) c.ws.terminate();
    this.clients.clear();
  }

  /** Answer every request this many ms late (uses setTimeout, so fake timers control it). 0 = immediately. */
  setReplyDelay(ms: number): void {
    this.replyDelayMs = Math.max(0, ms);
  }

  /** Hold every upload this many ms (real timers) before reading it, to test cancellation mid-upload. */
  setUploadDelay(ms: number): void {
    this.uploadDelayMs = Math.max(0, ms);
  }

  /** Answer the next request for this method with an error (once). */
  failNext(method: string, code: number, message: string): void {
    this.failures.set(method, { code, message });
  }

  /** While on, requests are recorded but never answered (heartbeat and timeout tests). */
  setUnresponsive(on: boolean): void {
    this.unresponsive = on;
  }

  async stop(): Promise<void> {
    this.dropConnections();
    this.wss.close();
    await new Promise<void>((resolve) => {
      this.http.close(() => resolve());
      this.http.closeAllConnections();
    });
  }

  // ---- HTTP upload ----

  /** Moonraker's POST /server/files/upload: multipart `file`, `root`, `path`, optional SHA-256 `checksum` (mismatch -> 422). */
  private async onUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.uploadHeaders.push(req.headers);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (this.uploadDelayMs > 0) await new Promise<void>((r) => setTimeout(r, this.uploadDelayMs));
    const end = (status: number, body: unknown = {}): void => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    };
    if (this.opts.apiKey && req.headers['x-api-key'] !== this.opts.apiKey) return end(401, { error: { code: 401, message: 'Unauthorized' } });
    let form: FormData;
    try {
      form = await new Request('http://fake/upload', { method: 'POST', headers: { 'content-type': String(req.headers['content-type']) }, body: Buffer.concat(chunks) }).formData();
    } catch {
      return end(400, { error: { code: 400, message: 'Bad multipart' } });
    }
    const file = form.get('file');
    if (!(file instanceof File)) return end(400, { error: { code: 400, message: 'No file' } });
    const data = Buffer.from(await file.arrayBuffer());
    const checksum = form.get('checksum');
    if (typeof checksum === 'string' && checksum !== createHash('sha256').update(data).digest('hex')) {
      return end(422, { error: { code: 422, message: 'SHA256 checksum mismatch' } });
    }
    const dir = String(form.get('path') ?? '').replace(/^\/+|\/+$/g, '');
    const path = dir ? `${dir}/${file.name}` : file.name;
    this.files.set(path, data);
    end(201, { item: { path, root: String(form.get('root') ?? 'gcodes'), size: data.length }, print_started: false, print_queued: false, action: 'create_file' });
  }

  // ---- upgrade / transport ----

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Moonraker authenticates the upgrade request (X-Api-Key header, or a oneshot `token` query) but does not refuse
    // it on failure: the socket opens unauthenticated and its requests fail with "Unauthorized" (websockets.py prepare()).
    let authorized = true;
    if (this.opts.apiKey) {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const given = req.headers['x-api-key'] ?? url.searchParams.get('token');
      authorized = given === this.opts.apiKey;
      if (!authorized && this.opts.rejectUnauthorizedUpgrade) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const client: Client = { ws, subscription: null, authorized };
      this.clients.add(client);
      ws.on('close', () => this.clients.delete(client));
      ws.on('error', () => this.clients.delete(client));
      ws.on('message', (data) => this.onMessage(client, data.toString()));
    });
  }

  private send(ws: WebSocket, msg: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private onMessage(client: Client, raw: string): void {
    let req: RpcRequest;
    try {
      req = JSON.parse(raw) as RpcRequest;
    } catch {
      return;
    }
    if (!isRecord(req) || typeof req.method !== 'string') return;
    this.calls.push({ method: req.method, params: req.params });
    if (this.unresponsive || req.id === undefined) return;
    const reply = (result: unknown): void => this.send(client.ws, { jsonrpc: '2.0', id: req.id, result });
    const fail = (code: number, message: string): void => this.send(client.ws, { jsonrpc: '2.0', id: req.id, error: { code, message } });
    const method = req.method;
    const run = (): void => {
      if (!client.authorized) return fail(RPC_UNAUTHORIZED, this.opts.unauthorizedMessage ?? 'Unauthorized');
      this.dispatch(client, method, isRecord(req.params) ? req.params : {}, reply, fail);
    };
    if (this.replyDelayMs > 0) setTimeout(run, this.replyDelayMs);
    else run();
  }

  // ---- methods ----

  private dispatch(
    client: Client,
    method: string,
    params: Record<string, unknown>,
    reply: (r: unknown) => void,
    fail: (code: number, message: string) => void,
  ): void {
    // Requests Moonraker forwards to Klippy fail while Klippy is not connected. In shutdown Klipper's API server keeps
    // answering status queries but refuses print/gcode commands with the shutdown reason.
    const toKlippy = method.startsWith('printer.objects.') || method.startsWith('printer.print.') || method === 'printer.gcode.script' || method === 'printer.emergency_stop';
    if (toKlippy && !this.klippyConnected) return fail(KLIPPY_NOT_CONNECTED, 'Klippy Host not connected');
    if (this.klippyState === 'shutdown' && (method.startsWith('printer.print.') || method === 'printer.gcode.script')) {
      return fail(KLIPPY_REQUEST_ERROR, this.klippyMessage);
    }
    const injected = this.failures.get(method);
    if (injected) {
      this.failures.delete(method);
      return fail(injected.code, injected.message);
    }
    // Klipper refuses to pause/resume/cancel a print that is not in the matching state (relayed as a 400).
    const printState = String(this.status.print_stats?.state);
    if (method === 'printer.print.pause' && printState !== 'printing') return fail(KLIPPY_REQUEST_ERROR, 'No active print to pause');
    if (method === 'printer.print.resume' && printState !== 'paused') return fail(KLIPPY_REQUEST_ERROR, 'Print is not paused');
    if (method === 'printer.print.cancel' && printState !== 'printing' && printState !== 'paused') return fail(KLIPPY_REQUEST_ERROR, 'No active print to cancel');
    switch (method) {
      case 'server.info':
        return reply({
          klippy_connected: this.klippyConnected,
          klippy_state: this.klippyState,
          components: ['database', 'file_manager', 'klippy_apis', 'machine', 'webcam'],
          failed_components: [],
          registered_directories: ['config', 'gcodes', 'logs'],
          warnings: [],
          websocket_count: this.clients.size,
          moonraker_version: 'v0.9.3-fake',
          api_version: [1, 5, 0],
          api_version_string: '1.5.0',
        });
      case 'printer.info':
        return reply({
          state: this.klippyState,
          state_message: this.klippyMessage,
          hostname: 'fake-moonraker',
          klipper_path: '/home/pi/klipper',
          python_path: '/home/pi/klippy-env/bin/python',
          log_file: '/home/pi/printer_data/logs/klippy.log',
          config_file: '/home/pi/printer_data/config/printer.cfg',
          software_version: 'v2025.01-fake-kalico',
          cpu_info: 'fake',
        });
      case 'printer.objects.list':
        return reply({ objects: Object.keys(this.status) });
      case 'printer.objects.query':
      case 'printer.objects.subscribe': {
        const objects = params.objects;
        if (!isRecord(objects)) return fail(RPC_INVALID_PARAMS, 'Invalid argument type for "objects"');
        const sel: Record<string, string[] | null> = {};
        for (const [name, fields] of Object.entries(objects)) sel[name] = Array.isArray(fields) ? fields.map(String) : null;
        if (method === 'printer.objects.subscribe') client.subscription = Object.keys(sel).length > 0 ? sel : null;
        return reply({ eventtime: eventtime(), status: this.filter(this.status, sel) });
      }
      case 'server.files.metadata': {
        const filename = String(params.filename ?? '');
        const meta = this.metadata.get(filename);
        return meta ? reply(clone(meta)) : fail(RPC_METHOD_NOT_FOUND, `Metadata not available for <${filename}>`); // 404 -> -32601
      }
      case 'server.gcode_store':
        return reply({ gcode_store: clone(this.gcodeStore) });
      case 'server.webcams.list':
        if (this.opts.webcamComponent === false) return fail(RPC_METHOD_NOT_FOUND, 'Method not found: server.webcams.list');
        return reply({ webcams: clone(this.opts.webcams ?? []) });
      case 'camera.start_monitor':
        if (!this.monitor) return fail(RPC_METHOD_NOT_FOUND, 'Method not found: camera.start_monitor');
        reply({ state: 'success' });
        return this.onWake();
      case 'printer.print.start': {
        const filename = String(params.filename ?? '');
        if (!this.files.has(filename)) return fail(KLIPPY_REQUEST_ERROR, 'Unable to open file');
        const st = String(this.status.print_stats?.state);
        if (st === 'printing' || st === 'paused') return fail(KLIPPY_REQUEST_ERROR, 'SD busy');
        this.setStatus({ print_stats: { state: 'printing', filename } });
        return reply('ok');
      }
      case 'printer.print.pause':
        this.setStatus({ print_stats: { state: 'paused' } });
        return reply('ok');
      case 'printer.print.resume':
        this.setStatus({ print_stats: { state: 'printing' } });
        return reply('ok');
      case 'printer.print.cancel':
        this.setStatus({ print_stats: { state: 'cancelled' } });
        return reply('ok');
      case 'printer.emergency_stop':
        this.setKlippy('shutdown', 'Emergency stop requested');
        return reply('ok');
      case 'printer.gcode.script':
        if (typeof params.script !== 'string') return fail(RPC_INVALID_PARAMS, 'Invalid argument type for "script"');
        for (const line of params.script.split('\n')) this.applyGcode(line.trim());
        return reply('ok');
      default:
        return fail(RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  /** The fake models `startup` and `error` as Moonraker having no Klippy connection (it sends notify_klippy_disconnected). */
  private get klippyConnected(): boolean {
    return this.klippyState === 'ready' || this.klippyState === 'shutdown';
  }

  private applyGcode(line: string): void {
    const [cmd = '', ...rest] = line.split(/\s+/);
    const word = cmd.toUpperCase();
    const kv: Record<string, string> = {};
    for (const a of rest) {
      const i = a.indexOf('=');
      if (i > 0) kv[a.slice(0, i).toUpperCase()] = a.slice(i + 1);
    }
    const letter = (l: string): number | null => {
      const a = rest.find((x) => x.toUpperCase().startsWith(l) && !x.includes('='));
      const n = a === undefined ? NaN : Number(a.slice(1));
      return Number.isFinite(n) ? n : null;
    };
    const num = (s: string | undefined): number | null => (s === undefined || s === '' || !Number.isFinite(Number(s)) ? null : Number(s));

    if (word === 'SET_HEATER_TEMPERATURE') {
      const name = kv.HEATER;
      const target = num(kv.TARGET) ?? 0;
      const obj = name && (name in this.status ? name : `heater_generic ${name}` in this.status ? `heater_generic ${name}` : null);
      if (obj) this.setStatus({ [obj]: { target } });
    } else if (word === 'M104') {
      const t = letter('T');
      const obj = t === null || t === 0 ? 'extruder' : `extruder${t}`;
      const s = letter('S');
      if (s !== null && obj in this.status) this.setStatus({ [obj]: { target: s } });
    } else if (word === 'M140') {
      const s = letter('S');
      if (s !== null) this.setStatus({ heater_bed: { target: s } });
    } else if (word === 'M106') {
      const s = letter('S');
      this.setStatus({ fan: { speed: Math.min(1, Math.max(0, (s ?? 255) / 255)) } });
    } else if (word === 'M107') {
      this.setStatus({ fan: { speed: 0 } });
    } else if (word === 'SET_FAN_SPEED') {
      const speed = num(kv.SPEED);
      const name = kv.FAN;
      if (speed !== null && name) {
        const obj = name === 'fan' ? 'fan' : `fan_generic ${name}`;
        this.setStatus({ [obj]: { speed: Math.min(1, Math.max(0, speed)) } });
      }
    } else if (word === 'M220') {
      const s = letter('S');
      if (s !== null) this.setStatus({ gcode_move: { speed_factor: s / 100 } });
    } else if (word === 'SET_LED') {
      const channel = (c: string): number => num(kv[c]) ?? 0;
      const led = `led ${kv.LED}`;
      if (led in this.status) this.setStatus({ [led]: { color_data: [['RED', 'GREEN', 'BLUE', 'WHITE'].map(channel)] } });
    } else if (word === 'SET_PIN') {
      const value = num(kv.VALUE);
      const pin = kv.PIN;
      if (value !== null && pin && `output_pin ${pin}` in this.status) this.setStatus({ [`output_pin ${pin}`]: { value } });
    }
  }

  // ---- model ----

  private filter(source: Status, sel: Record<string, string[] | null>): Status {
    const out: Status = {};
    for (const [name, fields] of Object.entries(sel)) {
      const obj = source[name];
      if (!obj) continue;
      if (fields === null) out[name] = clone(obj);
      else {
        const picked: Record<string, unknown> = {};
        for (const f of fields) if (f in obj) picked[f] = clone(obj[f]);
        if (Object.keys(picked).length > 0 || source === this.status) out[name] = picked;
      }
    }
    return out;
  }

  private initialStatus(): Status {
    const heater = (): Record<string, unknown> => ({ temperature: 24.5, target: 0, power: 0 });
    const names = Array.from({ length: this.toolCount }, (_, i) => (i === 0 ? 'extruder' : `extruder${i}`));
    const s: Status = {
      webhooks: { state: 'ready', state_message: 'Printer is ready' },
      print_stats: {
        filename: '',
        total_duration: 0,
        print_duration: 0,
        filament_used: 0,
        state: 'standby',
        message: '',
        info: { total_layer: null, current_layer: null },
      },
      virtual_sdcard: { file_path: null, progress: 0, is_active: false, file_position: 0, file_size: 0 },
      display_status: { progress: 0, message: null },
      idle_timeout: { state: 'Idle', printing_time: 0 },
      toolhead: { extruder: 'extruder', position: [0, 0, 0, 0], homed_axes: '', status: 'Ready' },
      gcode_move: { speed_factor: 1, extrude_factor: 1, speed: 1500, absolute_coordinates: true },
      heater_bed: heater(),
      fan: { speed: 0, rpm: null },
      heaters: { available_heaters: ['heater_bed', ...names], available_sensors: ['heater_bed', ...names] },
    };
    for (const n of names) s[n] = heater();
    const chamber = this.opts.chamber === undefined ? 'temperature_sensor chamber' : this.opts.chamber;
    if (chamber) s[chamber] = chamber.startsWith('heater_generic') ? { temperature: 24, target: 0, power: 0 } : { temperature: 24, measured_min_temp: 24, measured_max_temp: 24 };
    const pin = this.opts.lightPin === undefined ? 'caselight' : this.opts.lightPin;
    if (pin) s[`output_pin ${pin}`] = { value: 0 };
    const settings: Record<string, unknown> = {};
    for (const n of names) settings[n] = { nozzle_diameter: 0.4, filament_diameter: 1.75 };
    s.configfile = { config: {}, settings, save_config_pending: false, warnings: [] };
    return s;
  }
}
