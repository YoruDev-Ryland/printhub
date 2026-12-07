import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { FakeBambu, FakeBambuFtps, FakeBambuTunnel } from '@printhub/drivers/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { UsageError } from '../src/cli-args.js';
import { EXIT_BUSY, parseProbeArgs, probeBambuCommand, readAccessCode, redactRecording } from '../src/probe-bambu.js';

const CODE = '12345678';
const SERIAL = '31B00000000001';
let fake: FakeBambu | undefined;
let ftps: FakeBambuFtps | undefined;
let tunnel: FakeBambuTunnel | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await fake?.stop();
  await ftps?.stop();
  await tunnel?.stop();
  fake = undefined;
  ftps = undefined;
  tunnel = undefined;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function piped(text: string): PassThrough {
  const s = new PassThrough();
  s.end(text);
  return s;
}

/** Runs the command against `fake` with the code on stdin; returns its exit code and output. */
async function probe(extra: string[], over: { code?: string; observeMs?: number; serial?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await probeBambuCommand(['--host', '127.0.0.1', '--serial', over.serial ?? SERIAL, ...extra], {
    stdin: piped(`${over.code ?? CODE}\n`),
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    port: fake!.port,
    ca: fake!.caPem,
    observeMs: over.observeMs ?? 100,
    replyWaitMs: 3000,
  });
  return { code, out: out.join(''), err: err.join('') };
}

describe('probe-bambu', () => {
  it('reports model, signing and AMS layout', async () => {
    fake = await FakeBambu.start({ model: 'H2C', signingRequired: true });
    const r = await probe([]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/TLS verified: yes/);
    expect(r.out).toMatch(/Model: H2C/);
    expect(r.out).toMatch(/Firmware: .*01\.01\.00\.00/);
    expect(r.out).toMatch(/pushall answered: yes/);
    expect(r.out).toMatch(/Signing required: yes/);
    expect(r.out).toMatch(/Extruders: 2/);
    expect(r.out).toMatch(/AMS units: 2/);
    expect(r.out).toMatch(/AMS 0: info 1023, type 3 \(AMS 2 Pro\), feeds extruder 0 \(right\/main\)/);
    expect(r.out).toMatch(/AMS 1: info 1123, type 3 \(AMS 2 Pro\), feeds extruder 1 \(left\/deputy\)/);
    expect(r.out).toMatch(/ipcam\.rtsp_url enabled: no/);
    expect(r.out + r.err).not.toContain(CODE);
    expect(r.out + r.err).not.toContain(SERIAL);
  });

  it('reads the full-report marker from the full report itself, not from merged deltas', async () => {
    fake = await FakeBambu.start({ model: 'P2S' });
    // The pushall answer carries no `msg`, but a delta just before it does: the merged state would say 1.
    type Pub = (m: Record<string, unknown>) => void;
    const f = fake as unknown as { publish: Pub };
    const orig = f.publish.bind(fake);
    f.publish = (m) => {
      const print = m.print as Record<string, unknown> | undefined;
      if (print && typeof print.gcode_state === 'string' && print.ams !== undefined) {
        orig({ print: { command: 'push_status', msg: 1 } });
        const { msg: _drop, ...rest } = print;
        return orig({ print: rest });
      }
      orig(m);
    };
    const r = await probe([], { serial: '22E00000000001' });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/pushall answered: yes/);
    expect(r.out).toMatch(/Full report marker \(msg\): absent/);
  });

  it('--no-verify reports TLS as not verified, --try-light toggles the light and restores it', async () => {
    fake = await FakeBambu.start({ model: 'P2S', serial: '22E00000000001' });
    const out: string[] = [];
    const code = await probeBambuCommand(['--host', '127.0.0.1', '--serial', '22E00000000001', '--no-verify', '--try-light'], {
      stdin: piped(`${CODE}\n`),
      stdout: (s) => out.push(s),
      stderr: () => undefined,
      port: fake.port,
      ca: fake.caPem,
      observeMs: 0,
      replyWaitMs: 3000,
    });
    const text = out.join('');
    expect(code).toBe(0);
    expect(text).toMatch(/TLS verified: no/);
    expect(text).toMatch(/Model: P2S/);
    expect(text).toMatch(/ledctrl: succeeded/);
    const modes = fake.received.map((m) => m.payload.system as { command?: string; led_mode?: string } | undefined).filter((s) => s?.command === 'ledctrl').map((s) => s!.led_mode);
    expect(modes).toEqual(['on', 'on']); // the P2S fixture's chamber light was already on: restored to on
  });

  it('wrong code exits 2', async () => {
    fake = await FakeBambu.start({ model: 'H2C' });
    const r = await probe([], { code: '00000000' });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/access code/i);
    expect(r.out + r.err).not.toContain('00000000');
  });

  it('a certificate for another serial exits 3, a closed port exits 4', async () => {
    fake = await FakeBambu.start({ model: 'H2C' });
    const tls = await probeBambuCommand(['--host', '127.0.0.1', '--serial', '31B99999999999'], {
      stdin: piped(`${CODE}\n`),
      stdout: () => undefined,
      stderr: () => undefined,
      port: fake.port,
      ca: fake.caPem,
    });
    expect(tls).toBe(3);
    const port = fake.port;
    await fake.stop();
    fake = undefined;
    const down = await probeBambuCommand(['--host', '127.0.0.1', '--serial', SERIAL], {
      stdin: piped(`${CODE}\n`),
      stdout: () => undefined,
      stderr: () => undefined,
      port,
    });
    expect(down).toBe(4);
  });

  it('--out file contains no serial, access code or tag_uid', async () => {
    fake = await FakeBambu.start({ model: 'H2C' });
    const dir = await mkdtemp(join(tmpdir(), 'probe-'));
    dirs.push(dir);
    const file = join(dir, 'h2c.json');
    // non-zero identifiers, so the redaction is proven (the fixture's are all zeros)
    fake.setState({ ams: { ams: [{ id: '1', tray: [{ id: '0', tag_uid: 'AABBCCDD00112233', tray_uuid: 'FEEDFACE000000000000000000000000' }] }] } });
    const r = await probe(['--out', file], { observeMs: 1500 });
    expect(r.code).toBe(0);
    const text = await readFile(file, 'utf8');
    expect(text).not.toContain(SERIAL);
    expect(text).not.toContain(CODE);
    expect(text).not.toContain('AABBCCDD00112233');
    expect(text).not.toContain('FEEDFACE');
    const seen: Record<string, string[]> = {};
    const walk = (v: unknown, key?: string): void => {
      if (Array.isArray(v)) v.forEach((x) => walk(x, key));
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
      else if (key && ['tag_uid', 'tray_uuid', 'sn', 'dev_id'].includes(key)) (seen[key] ??= []).push(String(v));
    };
    walk(JSON.parse(text));
    expect(seen.tag_uid?.length).toBeGreaterThan(0);
    expect(seen.tray_uuid?.length).toBeGreaterThan(0);
    for (const values of Object.values(seen)) expect(new Set(values)).toEqual(new Set(['REDACTED']));
    const rec = JSON.parse(text) as { full: { gcode_state: string; net: { info: { ip: number }[] }; ipcam: { rtsp_url: string } }; deltas: unknown[] };
    expect(rec.full.gcode_state).toBeTypeOf('string');
    expect(rec.full.net.info.map((i) => i.ip)).toEqual([0, 0]); // integer-encoded IPs, still integers
    expect(Array.isArray(rec.deltas)).toBe(true);
  });

  it('redacts rtsp_url hosts, IP literals and the serial wherever they appear', () => {
    const out = redactRecording(
      { print: { ipcam: { rtsp_url: 'rtsps://192.168.1.50:322/streaming/live/1' }, note: `x ${SERIAL} y 10.0.0.7`, net: { info: [{ ip: 16908480, mask: 16777215 }] } } },
      { serial: SERIAL, accessCode: CODE },
    );
    const text = JSON.stringify(out);
    expect(text).not.toContain('192.168.1.50');
    expect(text).not.toContain('10.0.0.7');
    expect(text).not.toContain(SERIAL);
    expect(text).toContain('/streaming/live/1');
    expect(text).toContain('"mask":16777215');
  });

  it('keeps firmware versions while redacting real IP strings', () => {
    const out = JSON.stringify(
      redactRecording(
        { info: { module: [{ name: 'ota', sw_ver: '01.01.00.00', hw_ver: '01.02.03.04', loader_ver: '00.00.00.00' }] }, where: 'at 192.168.1.50' },
        { serial: SERIAL, accessCode: CODE },
      ),
    );
    expect(out).toContain('"sw_ver":"01.01.00.00"');
    expect(out).toContain('"hw_ver":"01.02.03.04"');
    expect(out).toContain('"loader_ver":"00.00.00.00"');
    expect(out).not.toContain('192.168.1.50');
  });

  it('access code is read from stdin, and --access-code is rejected as an unknown flag', async () => {
    expect(() => parseProbeArgs(['--host', 'h', '--serial', 's', '--access-code', '1234'])).toThrow(UsageError);
    expect(() => parseProbeArgs(['--host', 'h', '--serial', 's', '--access-code', '1234'])).toThrow(/unknown flag --access-code/);
    expect(() => parseProbeArgs(['--serial', 's'])).toThrow(/--host/);
    expect(parseProbeArgs(['--host', 'h', '--serial', 's', '--no-verify', '--try-light', '--out', 'f.json'])).toEqual({
      host: 'h',
      serial: 's',
      out: 'f.json',
      verify: false,
      tryLight: true,
      tryStorage: false,
    });
    expect(parseProbeArgs(['--host', 'h', '--serial', 's', '--try-storage']).tryStorage).toBe(true);
    // piped stdin: the first line
    expect(await readAccessCode(piped('abc12345\nsecond line\n'), () => undefined)).toBe('abc12345');
    await expect(readAccessCode(piped('\n'), () => undefined)).rejects.toThrow(UsageError);
    // a TTY: prompt on stderr, no echo (raw mode, the typed characters are not written anywhere)
    const tty = Object.assign(new PassThrough(), { isTTY: true, raw: false, setRawMode(v: boolean) { this.raw = v; return this; } });
    const prompts: string[] = [];
    const pending = readAccessCode(tty, (s) => prompts.push(s));
    tty.write('12');
    tty.write('x\u007f34\r');
    expect(await pending).toBe('1234');
    expect(tty.raw).toBe(false);
    expect(prompts.join('')).toMatch(/access code/i);
    expect(prompts.join('')).not.toContain('1234');
  });
});

/** Runs `--try-storage` against the MQTT, FTPS and tunnel fakes. */
async function probeStorage(over: { stateWaitMs?: number; replyWaitMs?: number } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await probeBambuCommand(['--host', '127.0.0.1', '--serial', SERIAL, '--try-storage'], {
    stdin: piped(`${CODE}\n`),
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    port: fake!.port,
    ftpsPort: ftps!.port,
    tunnelPort: tunnel!.port,
    ca: fake!.caPem,
    observeMs: 0,
    replyWaitMs: over.replyWaitMs ?? 3000,
    stateWaitMs: over.stateWaitMs ?? 3000,
  });
  return { code, out: out.join(''), err: err.join('') };
}

/** Whatever the probe published that is not a status request: it must never send a print command. */
const printCommands = (): unknown[] => fake!.received.filter((m) => m.payload.print !== undefined).map((m) => m.payload.print);

describe('probe-bambu --try-storage', () => {
  it('uploads printhub-probe.txt through the tunnel and over FTPS, reports both ok, and deletes it from the USB stick', async () => {
    fake = await FakeBambu.start({ model: 'H2C', fun2: '1' });
    fake.setState({ gcode_state: 'IDLE' });
    ftps = await FakeBambuFtps.start({ model: 'H2C' });
    tunnel = await FakeBambuTunnel.start({ model: 'H2C' });
    const r = await probeStorage();
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^internal: ok$/m);
    expect(r.out).toMatch(/^usb: ok$/m);
    expect(r.out).toMatch(/Internal storage advertised \(fun bit 31 and fun2 bit 0\): yes/);
    expect(tunnel.files.get('printhub-probe.txt')?.length).toBe(16);
    expect(ftps.commands).toContain('STOR /printhub-probe.txt');
    expect(ftps.commands).toContain('DELE /printhub-probe.txt');
    expect(ftps.files.size).toBe(0);
    expect(r.out).toMatch(/printhub-probe\.txt stays on internal storage/);
    expect(printCommands()).toEqual([]);
    expect(r.out + r.err).not.toContain(CODE);
    expect(r.out + r.err).not.toContain(SERIAL);
  });

  it('reports a closed tunnel as unavailable and a refused STOR as no stick', async () => {
    fake = await FakeBambu.start({ model: 'H2C' });
    ftps = await FakeBambuFtps.start({ model: 'H2C', usb: false });
    tunnel = await FakeBambuTunnel.start({ model: 'H2C', refuse: 'connection' });
    const r = await probeStorage(); // the H2C fixture is FAILED: idle enough to try
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^internal: unavailable \(connect: ECONNREFUSED\)$/m);
    expect(r.out).toMatch(/^usb: no stick$/m);
    expect(r.out).toMatch(/Internal storage advertised \(fun bit 31 and fun2 bit 0\): no/);
    expect(ftps.commands.some((c) => c.startsWith('DELE'))).toBe(false);
    expect(printCommands()).toEqual([]);
    expect(r.out + r.err).not.toContain(CODE);
  });

  it('refuses a busy printer before any upload', async () => {
    fake = await FakeBambu.start({ model: 'H2C' });
    fake.setState({ gcode_state: 'RUNNING' });
    ftps = await FakeBambuFtps.start({ model: 'H2C' });
    tunnel = await FakeBambuTunnel.start({ model: 'H2C' });
    const r = await probeStorage();
    expect(r.code).toBe(EXIT_BUSY);
    expect(r.err).toMatch(/printer is RUNNING/);
    expect(r.out).not.toMatch(/^(internal|usb):/m);
    expect(ftps.sessions).toBe(0);
    expect(tunnel.sessions).toBe(0);
    expect(printCommands()).toEqual([]);
  });

  it('refuses when the printer never reports its state', async () => {
    fake = await FakeBambu.start({ model: 'H2C', answerPushall: false });
    ftps = await FakeBambuFtps.start({ model: 'H2C' });
    tunnel = await FakeBambuTunnel.start({ model: 'H2C' });
    const r = await probeStorage({ replyWaitMs: 200, stateWaitMs: 300 });
    expect(r.code).toBe(EXIT_BUSY);
    expect(r.err).toMatch(/state/);
    expect(ftps.sessions).toBe(0);
    expect(tunnel.sessions).toBe(0);
    expect(printCommands()).toEqual([]);
  });
});
