// `printhub-agent probe-bambu`: connects to one Bambu Lab printer the way the driver does and prints what it
// supports, so the owner knows what the printer and its firmware allow. The access code is read from
// stdin (never argv: it would end up in the shell history) and never printed.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  BAMBU_CA_PEM,
  BambuAuthError,
  BambuCommandRefused,
  BambuMqtt,
  BambuNoUsbError,
  BambuTlsError,
  deleteFromUsb,
  extruderCount,
  firmwareFrom,
  isSigningRequired,
  mergeReport,
  modelFrom,
  supportsInternalStorage,
  TunnelUnavailableError,
  uploadToInternal,
  uploadToUsb,
  type BambuPrint,
  type BambuTlsOptions,
} from '@printhub/drivers';
import { UsageError } from './cli-args.js';

export const EXIT_AUTH = 2;
export const EXIT_TLS = 3;
export const EXIT_UNREACHABLE = 4;
/** --try-storage refused: the printer is not idle, or its state is unknown. */
export const EXIT_BUSY = 5;

/** The file --try-storage uploads: 16 bytes, so it is one tunnel chunk and harmless anywhere. */
export const PROBE_FILE = 'printhub-probe.txt';
const PROBE_CONTENT = 'Printhub probe.\n';
/** States in which the printer is not printing, so an upload can't disturb anything. */
const IDLE_STATES = new Set(['IDLE', 'FINISH', 'FAILED']);

export interface ProbeArgs {
  host: string;
  serial: string;
  out?: string;
  verify: boolean;
  tryLight: boolean;
  tryStorage: boolean;
}

/** Everything the command touches, injectable for tests. The CLI uses the defaults. */
export interface ProbeDeps {
  stdin: Readable & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  /** Default 8883. */
  port?: number;
  /** Default 990 and 6000; tests only. */
  ftpsPort?: number;
  tunnelPort?: number;
  /** Default: the vendored Bambu CA bundle. */
  ca?: string;
  /** How long to record deltas for --out. Default 30 s. */
  observeMs: number;
  /** How long to wait for the connection, and for each reply. */
  connectTimeoutMs: number;
  replyWaitMs: number;
  /** --try-storage: how long to wait, from the pushall request, for the printer's state. Default 10 s. */
  stateWaitMs: number;
}

const VALUE_FLAGS = ['host', 'serial', 'out'];
const SWITCHES = ['no-verify', 'try-light', 'try-storage'];

/** `--host --serial [--out] [--no-verify] [--try-light] [--try-storage]`; anything else (notably --access-code) is an unknown flag. */
export function parseProbeArgs(args: string[]): ProbeArgs {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const name = a.startsWith('--') ? a.slice(2) : null;
    if (name === null) throw new UsageError(`unexpected argument "${a}"`);
    if (SWITCHES.includes(name)) switches.add(name);
    else if (VALUE_FLAGS.includes(name)) {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`--${name} needs a value`);
      values.set(name, v);
    } else if (name === 'access-code') {
      throw new UsageError('unknown flag --access-code: the access code is read from stdin (never from the command line)');
    } else throw new UsageError(`unknown flag --${name}`);
  }
  const host = values.get('host');
  const serial = values.get('serial');
  if (!host) throw new UsageError('--host <ip> is required');
  if (!serial) throw new UsageError('--serial <serial> is required');
  return {
    host,
    serial,
    ...(values.has('out') ? { out: values.get('out')! } : {}),
    verify: !switches.has('no-verify'),
    tryLight: switches.has('try-light'),
    tryStorage: switches.has('try-storage'),
  };
}

/**
 * The access code: prompted on stderr without echo when stdin is a terminal, else the first line of the piped
 * input. An empty answer is a usage error.
 */
export async function readAccessCode(stdin: ProbeDeps['stdin'], stderr: (s: string) => void): Promise<string> {
  let code: string;
  if (stdin.isTTY && stdin.setRawMode) {
    stderr('Printer access code (input is hidden): ');
    stdin.setRawMode(true);
    try {
      code = await new Promise<string>((resolve, reject) => {
        let typed = '';
        const onData = (chunk: Buffer | string): void => {
          for (const ch of String(chunk)) {
            if (ch === '\r' || ch === '\n') return done(() => resolve(typed));
            if (ch === '\u0003') return done(() => reject(new UsageError('cancelled')));
            if (ch === '\u007f' || ch === '\b') typed = typed.slice(0, -1);
            else if (ch >= ' ') typed += ch;
          }
        };
        const done = (finish: () => void): void => {
          stdin.off('data', onData);
          finish();
        };
        stdin.on('data', onData);
        stdin.resume();
      });
    } finally {
      stdin.setRawMode(false);
      stdin.pause();
      stderr('\n');
    }
  } else {
    code = await new Promise<string>((resolve) => {
      let buf = '';
      const finish = (): void => {
        stdin.off('data', onData);
        stdin.off('end', finish);
        stdin.pause();
        resolve(buf.split(/\r?\n/)[0] ?? '');
      };
      const onData = (chunk: Buffer | string): void => {
        buf += String(chunk);
        if (/\n/.test(buf)) finish();
      };
      stdin.on('data', onData);
      stdin.on('end', finish);
      stdin.resume();
    });
  }
  code = code.trim();
  if (!code) throw new UsageError('no access code given (pipe it on stdin, or run in a terminal to be prompted)');
  return code;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const REDACTED = 'REDACTED';
const SECRET_KEYS = new Set(['sn', 'tag_uid', 'tray_uuid', 'dev_id', 'device_id']);
/** Version strings ("01.01.00.00") look like dotted quads but are not addresses. */
const VERSION_KEY = /(^|_)ver$/;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;

/**
 * A copy of `value` safe to commit as a replay fixture: serial numbers, tag_uid, tray_uuid, the serial and the
 * access code wherever they occur in a string, IPv4 literals, `net.info[].ip` (an integer: set to 0) and the host
 * of `ipcam.rtsp_url`.
 */
export function redactRecording(value: unknown, secrets: { serial: string; accessCode: string }): unknown {
  const str = (s: string): string => s.split(secrets.serial).join(REDACTED).split(secrets.accessCode).join(REDACTED).replace(IPV4, '0.0.0.0');
  const walk = (v: unknown, key: string | null, parentKey: string | null): unknown => {
    if (typeof v === 'string') {
      if (key && SECRET_KEYS.has(key)) return REDACTED;
      if (key === 'rtsp_url') return v.replace(/^([a-z]+:\/\/)(?:[^@/]*@)?[^/:]+/i, `$1${REDACTED}`);
      return key && VERSION_KEY.test(key) ? v.split(secrets.serial).join(REDACTED).split(secrets.accessCode).join(REDACTED) : str(v);
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, null, key));
    if (isObj(v)) {
      const out: Obj = {};
      for (const [k, x] of Object.entries(v)) {
        if (k === 'ip' && typeof x === 'number' && parentKey === 'info') out[k] = 0;
        else out[str(k)] = walk(x, k, parentKey === null && key === null ? k : key);
      }
      return out;
    }
    return v;
  };
  return walk(value, null, null);
}

const AMS_TYPES: Record<number, string> = { 1: 'AMS', 2: 'AMS Lite', 3: 'AMS 2 Pro', 4: 'AMS HT', 5: 'AMS Lite (mixed)', 6: 'rack AMS', 7: 'rack AMS' };
const feeds = (e: number): string =>
  e === 0 ? '0 (right/main)' : e === 1 ? '1 (left/deputy)' : e === 0xe ? '14 (via filament track switch or rack)' : String(e);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A full push_status: gcode_state with the bulk `ams` or `device` sections (the driver's heuristic). */
function isFull(print: unknown): print is Obj {
  if (!isObj(print) || (print.command !== undefined && print.command !== 'push_status')) return false;
  return typeof print.gcode_state === 'string' && (print.ams !== undefined || print.device !== undefined);
}

/**
 * --try-storage: upload PROBE_FILE through the tunnel (internal storage) and over FTPS (USB stick), one after the
 * other, and print one line for each. Never sends an MQTT command. FTPS deletes its copy; the tunnel can't delete,
 * so the internal copy stays (it is 16 bytes).
 */
async function tryStorage(tls: Omit<BambuTlsOptions, 'port'>, ports: { ftps?: number; tunnel?: number }, accessCode: string, say: (line: string) => void): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'printhub-probe-'));
  const signal = new AbortController().signal;
  try {
    const local = join(dir, PROBE_FILE);
    await writeFile(local, PROBE_CONTENT, { mode: 0o600 });
    let internalOk = false;
    try {
      await uploadToInternal({ ...tls, port: ports.tunnel }, accessCode, local, PROBE_FILE, signal);
      internalOk = true;
      say('internal: ok');
    } catch (err) {
      say(`internal: unavailable (${err instanceof TunnelUnavailableError ? err.reason : errorText(err)})`);
    }
    let usbOk = false;
    try {
      await uploadToUsb({ ...tls, port: ports.ftps }, accessCode, local, PROBE_FILE, signal);
      usbOk = true;
      say('usb: ok');
    } catch (err) {
      say(`usb: ${err instanceof BambuNoUsbError ? 'no stick' : errorText(err)}`);
    }
    if (usbOk) {
      try {
        await deleteFromUsb({ ...tls, port: ports.ftps }, accessCode, PROBE_FILE, signal);
        say(`${PROBE_FILE} was deleted from the USB stick.`);
      } catch (err) {
        say(`${PROBE_FILE} could not be deleted from the USB stick (${errorText(err)}): delete it in the printer's file list.`);
      }
    }
    if (internalOk) {
      say(`${PROBE_FILE} stays on internal storage (Printhub can't delete files there). It is harmless; to remove it, delete it in the printer's file list on its screen, or in Bambu Studio's Device tab.`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The drivers' upload errors are written for users and hold no secret, host or path. */
const errorText = (err: unknown): string => (err instanceof Error ? err.message : 'failed');

/** Runs the probe. Resolves with the exit code: 0 connected, 2 access code rejected, 3 TLS, 4 unreachable, 5 not idle (--try-storage). */
export async function probeBambuCommand(args: string[], partial: Partial<ProbeDeps> = {}): Promise<number> {
  const d: ProbeDeps = {
    stdin: process.stdin,
    stdout: (s) => void process.stdout.write(s),
    stderr: (s) => void process.stderr.write(s),
    observeMs: 30_000,
    connectTimeoutMs: 10_000,
    replyWaitMs: 8_000,
    stateWaitMs: 10_000,
    ...partial,
  };
  const a = parseProbeArgs(args);
  const accessCode = await readAccessCode(d.stdin, d.stderr);
  const say = (line: string): void => d.stdout(`${line}\n`);

  const mqtt = new BambuMqtt({
    host: a.host,
    ...(d.port !== undefined ? { port: d.port } : {}),
    serial: a.serial,
    accessCode,
    ca: d.ca ?? BAMBU_CA_PEM,
    verifyCertificate: a.verify,
    replyTimeoutMs: d.replyWaitMs,
  });
  const timeout = setTimeout(() => mqtt.close(), d.connectTimeoutMs);
  try {
    await mqtt.connect();
  } catch (err) {
    if (err instanceof BambuAuthError) {
      d.stderr('The printer rejected the access code (check it on the printer: Settings > LAN Only).\n');
      return EXIT_AUTH;
    }
    if (err instanceof BambuTlsError) {
      d.stderr(`${err.message}. Check the serial; --no-verify skips the certificate chain check (the serial is still checked).\n`);
      return EXIT_TLS;
    }
    d.stderr(`${err instanceof Error ? err.message : String(err)}. Is ${a.host} the printer's LAN address, and is LAN Only mode on?\n`);
    return EXIT_UNREACHABLE;
  } finally {
    clearTimeout(timeout);
  }

  try {
    let print: BambuPrint = {};
    let full: Obj | null = null;
    let version: Obj | null = null;
    const startedAt = Date.now();
    const deltas: { t: number; msg: Obj }[] = [];
    const waiters: (() => void)[] = [];
    mqtt.onReport((msg) => {
      const p = msg.print;
      if (isObj(p) && (p.command === undefined || p.command === 'push_status')) {
        print = mergeReport(print, p);
        if (full === null && isFull(p)) full = structuredClone(p);
        else if (full !== null) deltas.push({ t: Date.now() - startedAt, msg: structuredClone(msg) });
      }
      if (isObj(msg.info) && msg.info.command === 'get_version') version = structuredClone(msg);
      waiters.splice(0).forEach((w) => w());
    });
    const until = async (cond: () => boolean, ms: number): Promise<boolean> => {
      const deadline = Date.now() + ms;
      while (!cond()) {
        const left = deadline - Date.now();
        if (left <= 0) return false;
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, left).unref?.();
        });
      }
      return true;
    };

    mqtt.send({ info: { command: 'get_version' } });
    mqtt.send({ pushing: { command: 'pushall', version: 1, push_target: 1 } });
    const pushallSentAt = Date.now();
    const answered = await until(() => full !== null, d.replyWaitMs);
    await until(() => version !== null, answered ? 1000 : d.replyWaitMs);

    const { productName, firmware } = firmwareFrom(version);
    const model = modelFrom(productName, a.serial);
    say(`TLS verified: ${a.verify ? 'yes' : 'no (--no-verify)'}`);
    say(`Model: ${model === 'other' ? (productName ?? 'unknown') : model}`);
    say(`Firmware: ${firmware ?? 'unknown (no get_version reply)'}`);
    say(`pushall answered: ${answered ? 'yes' : 'no (no full report arrived)'}`);
    // From the full report itself: a delta merged into `print` may carry its own `msg`. (The cast undoes TS narrowing
    // `full` to null: it is assigned in the report callback.)
    const fullReport = full as Obj | null;
    say(`Full report marker (msg): ${fullReport !== null && 'msg' in fullReport ? JSON.stringify(fullReport.msg) : 'absent'}`);
    if (answered) {
      say(`Signing required: ${isSigningRequired(print) ? 'yes (Developer Mode is off; only the light works)' : 'no (Developer Mode is on)'}`);
      say(`Extruders: ${extruderCount(print)}`);
      const ams = isObj(print.ams) && Array.isArray(print.ams.ams) ? print.ams.ams.filter(isObj) : [];
      say(`AMS units: ${ams.length}`);
      for (const u of ams) {
        const info = typeof u.info === 'string' && /^[0-9a-fA-F]+$/.test(u.info) ? parseInt(u.info, 16) : null;
        if (info === null) say(`  AMS ${String(u.id)}: no info bits`);
        else say(`  AMS ${String(u.id)}: info ${String(u.info)}, type ${info & 0xf} (${AMS_TYPES[info & 0xf] ?? 'unknown'}), feeds extruder ${feeds((info >> 8) & 0xf)}`);
      }
      const rtsp = isObj(print.ipcam) ? print.ipcam.rtsp_url : undefined;
      say(`ipcam.rtsp_url enabled: ${typeof rtsp === 'string' && rtsp !== '' && rtsp !== 'disable' ? 'yes' : 'no (turn on LAN Only Liveview on the printer)'}`);
    }

    if (a.tryLight) {
      const lights = Array.isArray(print.lights_report) ? print.lights_report.filter(isObj) : [];
      const was = lights.find((l) => l.node === 'chamber_light')?.mode === 'on' ? 'on' : 'off';
      const led = (mode: string) =>
        mqtt.request({ system: { command: 'ledctrl', led_node: 'chamber_light', led_mode: mode, led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0 } });
      try {
        const r = await led('on');
        say(`ledctrl: ${r === 'success' ? 'succeeded' : 'sent, but the printer sent no reply'}`);
      } catch (err) {
        say(`ledctrl: ${err instanceof BambuCommandRefused ? 'refused by the printer' : 'failed'}`);
      }
      await led(was).catch(() => undefined); // back to how it was
    }

    if (a.tryStorage) {
      // Only an idle printer: read gcode_state (waiting for the pushall answer), and refuse anything else.
      await until(() => typeof print.gcode_state === 'string', d.stateWaitMs - (Date.now() - pushallSentAt));
      const state = print.gcode_state;
      if (typeof state !== 'string') {
        d.stderr("--try-storage: not trying, the printer didn't report its state. Nothing was uploaded.\n");
        return EXIT_BUSY;
      }
      if (!IDLE_STATES.has(state)) {
        d.stderr(`--try-storage: not trying, the printer is ${state}. Run it again when the printer is idle or finished. Nothing was uploaded.\n`);
        return EXIT_BUSY;
      }
      say(`Internal storage advertised (fun bit 31 and fun2 bit 0): ${supportsInternalStorage(print) ? 'yes' : 'no'}`);
      say(`USB stick reported (sdcard): ${print.sdcard === true ? 'yes' : print.sdcard === false ? 'no' : 'unknown'}`);
      await tryStorage({ host: a.host, serial: a.serial, ca: d.ca ?? BAMBU_CA_PEM, verifyCertificate: a.verify }, { ftps: d.ftpsPort, tunnel: d.tunnelPort }, accessCode, say);
    }

    if (a.out && full !== null) {
      if (d.observeMs > 0) await sleep(d.observeMs);
      const recording = redactRecording({ version, full, deltas }, { serial: a.serial, accessCode });
      await writeFile(a.out, `${JSON.stringify(recording, null, 2)}\n`, { mode: 0o600 });
      say(`Wrote ${a.out} (${deltas.length} deltas; serial, tag_uid, tray_uuid, sn and IPs redacted: check it before sharing)`);
    } else if (a.out) {
      say('--out: nothing written (no full report arrived)');
    }
    return 0;
  } finally {
    mqtt.close();
  }
}
