import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import type { Socket } from 'node:net';
import { Aedes, type AuthenticateError } from 'aedes';
import { mergeReport, type BambuPrint } from '../../src/bambu/report.js';

export interface FakeBambuOptions {
  model: 'H2C' | 'P2S'; // picks the fixture
  serial?: string; // default the fixture's fake serial
  accessCode?: string; // default '12345678'
  port?: number; // 0 = random
  signingRequired?: boolean; // sets print.fun bit 0x20000000; then every command but ledctrl gets result "failed"
  answerPushall?: boolean; // default true
  replyToCommands?: 'result' | 'silent' | 'drop'; // 'silent' = firmware that never replies; 'drop' = closes the connection on a command
  /** How `print.project_file` is answered: echo SUCCESS then PREPARE → RUNNING (default), echo FAIL, or nothing. */
  projectFile?: 'success' | 'fail' | 'silent';
  /** The `reason` of a FAIL echo. */
  projectFileReason?: string;
  /** Override the fixture's `print.fun` / `print.fun2` support flags (hex strings); null removes the field. */
  fun?: string | null;
  fun2?: string | null;
}

type Obj = Record<string, unknown>;
const FIXTURES = new URL('../fixtures/bambu/', import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, FIXTURES), 'utf8');
const SIGNING_BIT = 0x20000000n;
const DEFAULT_SERIAL = { H2C: '31B00000000001', P2S: '22E00000000001' } as const;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const pack = (target: number, current: number): number => ((target << 16) | (current & 0xffff)) >>> 0;
const unpack = (v: unknown): { target: number; current: number } => {
  const n = typeof v === 'number' ? v : 0;
  return { target: n >>> 16, current: n & 0xffff };
};

/** A TLS MQTT stand-in for a Bambu Lab printer (H2C or P2S) in LAN/Developer Mode. Test and dev use only. */
export class FakeBambu {
  readonly received: { topic: string; payload: Record<string, unknown> }[] = [];
  connections = 0;
  readonly caPem: string;

  private print: BambuPrint;
  private readonly version: Obj;
  private silenced = false;
  private readonly sockets = new Set<Socket>();
  private timer: NodeJS.Timeout | undefined;

  private constructor(
    private readonly opts: FakeBambuOptions,
    private readonly serial: string,
    private readonly broker: Aedes,
    private readonly server: tls.Server,
  ) {
    const m = opts.model.toLowerCase();
    this.caPem = read('tls/ca.pem');
    this.print = (JSON.parse(read(`${m}-pushall.json`)) as { print: BambuPrint }).print;
    for (const key of ['fun', 'fun2'] as const) {
      const v = opts[key];
      if (v === null) delete this.print[key];
      else if (v !== undefined) this.print = { ...this.print, [key]: v };
    }
    this.version = JSON.parse(read(`${m}-get-version.json`)) as Obj;
    this.applySigning(opts.signingRequired === true);
  }

  static async start(opts: FakeBambuOptions): Promise<FakeBambu> {
    const m = opts.model.toLowerCase();
    const serial = opts.serial ?? DEFAULT_SERIAL[opts.model];
    const accessCode = opts.accessCode ?? '12345678';
    const broker = await Aedes.createBroker();
    broker.authenticate = (_client, username, password, done) => {
      if (username === 'bblp' && password?.toString() === accessCode) return done(null, true);
      const err = new Error('bad credentials') as AuthenticateError;
      err.returnCode = 5;
      done(err, false);
    };
    // The certificate follows the model, not the serial override: tests use the mismatch to check CN verification.
    const server = tls.createServer(
      { key: read(`tls/server-${m}.key`), cert: read(`tls/server-${m}.pem`), maxVersion: 'TLSv1.2' },
      (socket) => broker.handle(socket),
    );
    server.on('tlsClientError', () => undefined);
    const fake = new FakeBambu(opts, serial, broker, server);
    server.on('secureConnection', (s) => {
      fake.sockets.add(s);
      s.on('error', () => undefined);
      s.once('close', () => fake.sockets.delete(s));
    });
    broker.on('client', () => {
      fake.connections += 1;
    });
    broker.on('publish', (packet, client) => {
      if (client && packet.topic === fake.requestTopic) fake.onRequest(packet.payload);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
    });
    fake.timer = setInterval(() => fake.tick(), 1000);
    return fake;
  }

  get port(): number {
    return (this.server.address() as { port: number }).port;
  }

  private get requestTopic(): string {
    return `device/${this.serial}/request`;
  }
  private get reportTopic(): string {
    return `device/${this.serial}/report`;
  }

  get gcodeState(): unknown {
    return this.print.gcode_state;
  }

  pushDelta(delta: Record<string, unknown>): void {
    this.publish({ print: delta });
  }

  setState(patch: Record<string, unknown>): void {
    this.print = mergeReport(this.print, patch);
    this.pushDelta(patch);
  }

  setSigningRequired(v: boolean): void {
    this.applySigning(v);
    this.pushDelta({ fun: this.print.fun });
  }

  /** The `ota` module's `sw_ver` in later get_version answers (a firmware update; reconnect to make the driver ask). */
  setFirmware(swVer: string): void {
    const info = this.version.info as Obj;
    const modules = (Array.isArray(info.module) ? info.module : []) as Obj[];
    info.module = modules.map((m) => (m.name === 'ota' ? { ...m, sw_ver: swVer } : m));
  }

  silence(): void {
    this.silenced = true;
  }

  dropClients(): void {
    for (const s of this.sockets) s.destroy();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.dropClients();
    await new Promise<void>((r) => this.server.close(() => r()));
    await new Promise<void>((r) => this.broker.close(() => r()));
  }

  private applySigning(on: boolean): void {
    if (this.print.fun === undefined && !on) return;
    const fun = typeof this.print.fun === 'string' && /^[0-9a-fA-F]+$/.test(this.print.fun) ? this.print.fun : '0';
    const v = on ? BigInt('0x' + fun) | SIGNING_BIT : BigInt('0x' + fun) & ~SIGNING_BIT;
    this.print = { ...this.print, fun: v.toString(16).toUpperCase().padStart(fun.length, '0') };
  }

  private get signing(): boolean {
    return typeof this.print.fun === 'string' && (BigInt('0x' + this.print.fun) & SIGNING_BIT) !== 0n;
  }

  private publish(body: Obj): void {
    if (this.silenced) return;
    this.broker.publish(
      { cmd: 'publish', topic: this.reportTopic, payload: Buffer.from(JSON.stringify(body)), qos: 0, retain: false, dup: false },
      () => undefined,
    );
  }

  private tick(): void {
    if (this.print.gcode_state !== 'RUNNING') return;
    const pct = Math.min(100, (Number(this.print.mc_percent) || 0) + 1);
    const remaining = Math.max(0, (Number(this.print.mc_remaining_time) || 0) - 1);
    const device = isObj(this.print.device) ? this.print.device : {};
    const ex = isObj(device.extruder) ? device.extruder : {};
    const info = (Array.isArray(ex.info) ? ex.info : []).filter(isObj).map((e) => {
      const { target, current } = unpack(e.temp);
      return { id: e.id, temp: pack(target, target > 0 ? target : current) };
    });
    this.setState({ mc_percent: pct, mc_remaining_time: remaining, device: { extruder: { info } } });
  }

  private onRequest(raw: Buffer | string): void {
    let body: unknown;
    try {
      body = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!isObj(body)) return;
    this.received.push({ topic: this.requestTopic, payload: body });
    const [kind, req] = Object.entries(body)[0] ?? [];
    if (!kind || !isObj(req)) return;
    const command = String(req.command ?? '');
    const sequence_id = req.sequence_id;

    if (kind === 'pushing') {
      if (command === 'pushall' && this.opts.answerPushall !== false) this.publish({ print: this.print });
      return;
    }
    if (kind === 'info') {
      if (command === 'get_version') this.publish({ info: { ...(this.version.info as Obj), command, sequence_id } });
      return;
    }
    if (command === 'project_file') return this.projectFile(req);
    if (this.opts.replyToCommands === 'drop') {
      this.dropClients();
      return;
    }
    if (this.opts.replyToCommands === 'silent') {
      if (!(this.signing && command !== 'ledctrl')) this.apply(command, req);
      return;
    }
    if (this.signing && command !== 'ledctrl') {
      this.publish({ [kind]: { command, sequence_id, result: 'failed', reason: 'mqtt message verify failed' } });
      return;
    }
    this.apply(command, req);
    this.publish({ [kind]: { command, sequence_id, result: 'success' } });
  }

  /** The echo comes on the report topic with an upper-case result, then the print starts. */
  private projectFile(req: Obj): void {
    const mode = this.opts.projectFile ?? 'success';
    if (mode === 'silent') return;
    const echo = { command: 'project_file', sequence_id: req.sequence_id, subtask_id: req.subtask_id, url: req.url };
    if (mode === 'fail') {
      this.publish({ print: { ...echo, result: 'FAIL', reason: this.opts.projectFileReason ?? 'file not found' } });
      return;
    }
    this.publish({ print: { ...echo, result: 'SUCCESS', reason: '' } });
    this.setState({ gcode_state: 'PREPARE', subtask_name: req.subtask_name, subtask_id: req.subtask_id, mc_percent: 0 });
    setImmediate(() => this.setState({ gcode_state: 'RUNNING' }));
  }

  private apply(command: string, req: Obj): void {
    switch (command) {
      case 'pause':
        return this.setState({ gcode_state: 'PAUSE' });
      case 'resume':
        return this.setState({ gcode_state: 'RUNNING' });
      case 'stop':
        return this.setState({ gcode_state: 'IDLE' });
      case 'print_speed':
        return this.setState({ spd_lvl: Number(req.param) });
      case 'set_bed_temp':
        return this.setState({ bed_target_temper: Number(req.temp) });
      case 'set_nozzle_temp':
        return this.setExtruderTarget(Number(req.extruder_index), Number(req.target_temp));
      case 'gcode_line':
        for (const line of String(req.param ?? '').split('\n')) this.gcode(line.trim());
        return;
      case 'ledctrl': {
        const node = String(req.led_node);
        const mode = String(req.led_mode);
        const prev = Array.isArray(this.print.lights_report) ? (this.print.lights_report as Obj[]) : [];
        const lights = prev.some((l) => l.node === node)
          ? prev.map((l) => (l.node === node ? { ...l, mode } : l))
          : [...prev, { node, mode }];
        // lights_report has no id, so it is replaced wholesale; push the full list.
        this.print = { ...this.print, lights_report: lights };
        return this.pushDelta({ lights_report: lights });
      }
      default:
    }
  }

  private setExtruderTarget(index: number, target: number): void {
    const device = isObj(this.print.device) ? this.print.device : {};
    const ex = isObj(device.extruder) ? device.extruder : {};
    const info = (Array.isArray(ex.info) ? ex.info : []).filter(isObj);
    const cur = info.find((e) => e.id === index);
    if (!cur) return;
    this.setState({ device: { extruder: { info: [{ id: index, temp: pack(target, unpack(cur.temp).current) }] } } });
  }

  private gcode(line: string): void {
    const m = /^(M\d+)\b(.*)$/i.exec(line);
    if (!m) return;
    const arg = (letter: string): number | undefined => {
      const a = new RegExp(`\\b${letter}(-?\\d+(?:\\.\\d+)?)`, 'i').exec(m[2]!);
      return a ? Number(a[1]) : undefined;
    };
    const s = arg('S');
    switch (m[1]!.toUpperCase()) {
      case 'M140':
        if (s !== undefined) this.setState({ bed_target_temper: s });
        return;
      case 'M104': {
        if (s === undefined) return;
        // Without T the active nozzle is meant; the fake treats extruder 0 as active.
        const t = arg('T') ?? 0;
        if (t === 0) this.setState({ nozzle_target_temper: s });
        this.setExtruderTarget(t, s);
        return;
      }
      case 'M141': {
        if (s === undefined) return;
        const device = isObj(this.print.device) ? this.print.device : {};
        const info = isObj(device.ctc) && isObj(device.ctc.info) ? device.ctc.info : {};
        this.setState({ device: { ctc: { info: { temp: pack(s, unpack(info.temp).current) } } } });
        return;
      }
      case 'M106': {
        if (s === undefined) return;
        const key = { 1: 'cooling_fan_speed', 2: 'big_fan1_speed', 3: 'big_fan2_speed' }[arg('P') ?? 1];
        if (key) this.setState({ [key]: String(Math.round((s / 255) * 15)) });
        return;
      }
      default:
    }
  }
}
