import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'basic-ftp';
import type { FilamentSlot, PrinterSnapshot } from '@printhub/shared';
import { BambuDriver } from '../src/bambu/driver.js';
import { bambuConfigSchema, bambuSecretsSchema } from '../src/bambu/config.js';
import { BambuNoUsbError, deleteFromUsb, uploadToUsb } from '../src/bambu/ftps.js';
import { projectFileBody, trayId } from '../src/bambu/print.js';
import { PrintStartError, type PrintStart } from '../src/driver.js';
import { printerFileName } from '../src/print-name.js';
import { FakeBambu, FakeBambuFtps, type FakeBambuFtpsOptions, type FakeBambuOptions } from './support/index.js';

const realSetTimeout = globalThis.setTimeout;
const tick = (ms = 5) => new Promise<void>((r) => realSetTimeout(r, ms));

const SERIALS = { H2C: '31B00000000001', P2S: '22E00000000001' } as const;
const ACCESS_CODE = 'Ab3dEf9h';
const JOB = 'a1b2c3d4-0000-4000-8000-000000000000';
const NO_USB = 'Insert a USB stick (FAT32 or exFAT) into the printer, then try again';
const CONTENT = Buffer.from('PK\u0003\u0004 fake sliced 3mf '.repeat(4096));

const slot = (id: string, kind: 'ams' | 'external', unit: number): FilamentSlot => ({
  id,
  source: { kind, unit },
  material: 'PLA',
  colorHex: '#ffffff',
  brand: null,
  remainingPct: null,
  feedsTool: kind === 'external' ? unit : null,
  active: false,
});

describe('trayId', () => {
  it('numbers AMS trays, AMS HT units and external spools as Bambu Studio does', () => {
    expect(trayId(slot('ams0-3', 'ams', 0))).toEqual({ flat: 3, ams_id: 0, slot_id: 3 });
    expect(trayId(slot('ams1-0', 'ams', 1))).toEqual({ flat: 4, ams_id: 1, slot_id: 0 });
    expect(trayId(slot('ams128-0', 'ams', 128))).toEqual({ flat: 128, ams_id: 128, slot_id: 0 });
    expect(trayId(slot('ext-0', 'external', 0))).toEqual({ flat: -1, ams_id: 255, slot_id: 0 });
    expect(trayId(slot('ext-1', 'external', 1))).toEqual({ flat: -1, ams_id: 254, slot_id: 0 });
  });
});

describe('projectFileBody', () => {
  const base = {
    jobId: JOB,
    remoteName: 'Benchy-a1b2c3d4.gcode.3mf',
    url: 'ftp://Benchy-a1b2c3d4.gcode.3mf',
    plate: 2,
    displayName: 'Benchy.gcode.3mf',
    bedLeveling: true,
  };

  it('P2S, one AMS filament in slot 3', () => {
    const b = projectFileBody({ ...base, mapping: [slot('ams0-3', 'ams', 0)], dualNozzle: false, model: 'P2S' });
    expect(b).toMatchObject({
      command: 'project_file',
      param: 'Metadata/plate_2.gcode',
      file: 'Benchy-a1b2c3d4.gcode.3mf',
      url: 'ftp://Benchy-a1b2c3d4.gcode.3mf',
      subtask_name: 'Benchy',
      md5: 'from_sd_card',
      bed_type: 'auto',
      bed_leveling: true,
      auto_bed_leveling: 2,
      flow_cali: false,
      vibration_cali: false,
      layer_inspect: true,
      timelapse: false,
      use_ams: true,
      ams_mapping: [3],
      ams_mapping2: [{ ams_id: 0, slot_id: 3 }],
      nozzle_offset_cali: 0,
      cfg: '0',
      extrude_cali_flag: 0,
    });
  });

  it('H2C, filament 1 on the external Left spool and filament 2 on AMS 1 slot 0', () => {
    const b = projectFileBody({
      ...base,
      bedLeveling: false,
      mapping: [slot('ext-1', 'external', 1), slot('ams1-0', 'ams', 1)],
      dualNozzle: true,
      model: 'H2C',
    });
    expect(b).toMatchObject({
      ams_mapping: [-1, 4],
      ams_mapping2: [
        { ams_id: 254, slot_id: 0 },
        { ams_id: 1, slot_id: 0 },
      ],
      nozzle_offset_cali: 2,
      vibration_cali: true,
      bed_leveling: false,
      auto_bed_leveling: 0,
      use_ams: true,
    });
    expect(b).not.toHaveProperty('nozzle_mapping');
  });

  it('all filaments external → use_ams false; unused entries are -1 / 255,255', () => {
    const b = projectFileBody({ ...base, mapping: [slot('ext-0', 'external', 0), null], dualNozzle: false, model: 'P2S' });
    expect(b).toMatchObject({
      use_ams: false,
      ams_mapping: [-1, -1],
      ams_mapping2: [
        { ams_id: 255, slot_id: 0 },
        { ams_id: 255, slot_id: 255 },
      ],
    });
  });

  it('a single-nozzle printer is always sent the main external spool (255)', () => {
    const b = projectFileBody({ ...base, mapping: [slot('ext-1', 'external', 1)], dualNozzle: false, model: 'other' });
    expect(b.ams_mapping2).toEqual([{ ams_id: 255, slot_id: 0 }]);
  });

  it('the task ids are equal, numeric strings, and not "0"', () => {
    for (const jobId of [JOB, '00000000-0000-4000-8000-000000000000', '7fffffff-0000-4000-8000-000000000000', 'ffffffff-ffff']) {
      const b = projectFileBody({ ...base, jobId, mapping: [], dualNozzle: false, model: 'P2S' });
      const ids = [b.project_id, b.profile_id, b.task_id, b.subtask_id];
      expect(new Set(ids).size).toBe(1);
      expect(ids[0]).toMatch(/^[1-9]\d*$/);
      expect(Number(ids[0])).toBeLessThan(2 ** 31 - 1);
    }
    expect(projectFileBody({ ...base, mapping: [], dualNozzle: false, model: 'P2S' }).task_id).toBe(String(0xa1b2c3d4 % (2 ** 31 - 1)));
  });
});

// ---- over the fakes ----

let mqtt: FakeBambu | undefined;
let ftps: FakeBambuFtps | undefined;
let drivers: BambuDriver[] = [];
let dir: string;
const logLines: string[] = [];
/** Runs inside the fake FTPS server after a STOR's data is stored, before the reply. */
let beforeReply: FakeBambuFtpsOptions['beforeReply'];
const JOB_B = 'b2c3d4e5-0000-4000-8000-000000000000';
const signal = () => new AbortController().signal;
const pendingAfter = <T>(p: Promise<T>, ms: number): Promise<T | 'pending'> => Promise.race([p, tick(ms).then(() => 'pending' as const)]);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'printhub-bambu-print-'));
});
afterEach(async () => {
  await Promise.all(drivers.map((d) => d.stop()));
  drivers = [];
  logLines.length = 0;
  beforeReply = undefined;
  await stopFakes();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

async function stopFakes(): Promise<void> {
  await mqtt?.stop();
  await ftps?.stop();
  mqtt = ftps = undefined;
}

async function until(pred: () => boolean, what: string, realMs = 5000): Promise<void> {
  for (let waited = 0; waited < realMs; waited += 5) {
    if (pred()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function setup(
  state: Record<string, unknown>,
  opts: { model?: 'H2C' | 'P2S'; mqtt?: Partial<FakeBambuOptions>; ftps?: Partial<FakeBambuFtpsOptions>; accessCode?: string } = {},
) {
  const model = opts.model ?? 'P2S';
  const f = (mqtt = await FakeBambu.start({ model, accessCode: ACCESS_CODE, ...opts.mqtt }));
  const s = (ftps = await FakeBambuFtps.start({ model, accessCode: ACCESS_CODE, beforeReply: (i) => beforeReply?.(i), ...opts.ftps }));
  f.setState(state);
  const config = bambuConfigSchema.parse({ host: '127.0.0.1', storage: 'usb' });
  const secrets = bambuSecretsSchema.parse({ serial: SERIALS[model], accessCode: opts.accessCode ?? ACCESS_CODE });
  const d = new BambuDriver('p1', config, secrets, { info: (m) => logLines.push(m), warn: (m) => logLines.push(m) }, {
    port: f.port,
    ftpsPort: s.port,
    ca: f.caPem,
  });
  drivers.push(d);
  const snaps: PrinterSnapshot[] = [];
  d.onSnapshot((x) => snaps.push(x));
  await d.start();
  await until(() => d.snapshot().state !== 'offline', 'online');
  return { f, s, d, snaps };
}

function printStart(over: Partial<PrintStart> = {}): PrintStart {
  const path = join(dir, 'upload.bin');
  writeFileSync(path, CONTENT);
  return {
    jobId: JOB,
    file: { path, name: 'Benchy (final).gcode.3mf', kind: 'gcode.3mf', sizeBytes: CONTENT.length, sha256: 'x' },
    plate: 1,
    mapping: ['ams0-3'],
    bedLeveling: true,
    ...over,
  };
}

const projectFiles = (f: FakeBambu) =>
  f.received.map((r) => r.payload.print as Record<string, unknown> | undefined).filter((p) => p?.command === 'project_file');

const REMOTE = printerFileName('Benchy (final).gcode.3mf', JOB, 'gcode.3mf');

describe('BambuDriver.startPrint over FTPS to the USB stick', () => {
  it('uploads over FTPS with session reuse and starts the print', async () => {
    const { f, s, d } = await setup({ gcode_state: 'IDLE' });
    expect(d.snapshot().capabilities.commands).toMatchObject({ upload: true, start: true });
    await d.startPrint(printStart(), new AbortController().signal);

    expect(s.files.get(`/${REMOTE}`)).toEqual(CONTENT);
    expect(s.commands).toContain(`STOR /${REMOTE}`);
    await until(() => f.gcodeState === 'RUNNING', 'RUNNING');
    const sent = projectFiles(f);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      param: 'Metadata/plate_1.gcode',
      file: REMOTE,
      url: `ftp://${REMOTE}`,
      subtask_name: 'Benchy (final)',
      ams_mapping: [3],
      use_ams: true,
      vibration_cali: false,
    });
    await until(() => s.openSessions === 0, 'FTPS session closed');
    expect(s.sessions).toBe(1);
  });

  it('a 426 after a complete upload counts as success', async () => {
    const { f, s, d } = await setup({ gcode_state: 'FINISH' }, { ftps: { answer426AfterUpload: true } });
    await d.startPrint(printStart(), new AbortController().signal);
    expect(s.files.get(`/${REMOTE}`)).toEqual(CONTENT);
    expect(s.commands).toContain(`SIZE /${REMOTE}`);
    expect(projectFiles(f)).toHaveLength(1);
  });

  it('no USB stick gives the exact copy', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' }, { ftps: { usb: false } });
    const err = await d.startPrint(printStart(), new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BambuNoUsbError);
    expect(err).toBeInstanceOf(PrintStartError);
    expect((err as Error).message).toBe(NO_USB);
    expect(projectFiles(f)).toHaveLength(0);
  });

  it('sdcard false refuses without connecting to FTPS', async () => {
    const { f, s, d } = await setup({ gcode_state: 'IDLE', sdcard: false });
    const err = await d.startPrint(printStart(), new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BambuNoUsbError);
    expect((err as Error).message).toBe(NO_USB);
    expect(s.sessions).toBe(0);
    expect(projectFiles(f)).toHaveLength(0);
  });

  it('a FAIL echo rejects with the printer\'s reason, with no serial or access code in it', async () => {
    const reason = `cannot open ftp file for ${SERIALS.P2S} (${ACCESS_CODE})`;
    const { d } = await setup({ gcode_state: 'IDLE' }, { mqtt: { projectFile: 'fail', projectFileReason: reason } });
    const err = await d.startPrint(printStart(), new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintStartError);
    const msg = (err as Error).message;
    expect(msg.startsWith('The printer refused to start: cannot open ftp file for')).toBe(true);
    expect(msg).not.toContain(SERIALS.P2S);
    expect(msg).not.toContain(ACCESS_CODE);
    expect(logLines.filter((l) => l.includes('The printer refused to start: cannot open ftp file for'))).toHaveLength(1);
  });

  it('a busy printer refuses before uploading', async () => {
    const { f, s, d } = await setup({ gcode_state: 'RUNNING' });
    await expect(d.startPrint(printStart(), new AbortController().signal)).rejects.toThrow(new PrintStartError('The printer is busy'));
    expect(s.sessions).toBe(0);
    expect(projectFiles(f)).toHaveLength(0);
  });

  it('refuses a plain G-code file with the exact copy', async () => {
    const { s, d } = await setup({ gcode_state: 'IDLE' });
    const start = printStart();
    await expect(d.startPrint({ ...start, file: { ...start.file, name: 'a.gcode', kind: 'gcode' } }, new AbortController().signal)).rejects.toThrow(
      'Bambu printers need a .gcode.3mf file from Bambu Studio or OrcaSlicer',
    );
    expect(s.sessions).toBe(0);
  });

  it('uploads are serialized, and a second start is refused once the first print has started', async () => {
    const { f, s, d } = await setup({ gcode_state: 'IDLE' });
    // The second upload finishes only after the printer reports the first print.
    beforeReply = async ({ session }) => {
      if (session === 2) await until(() => d.snapshot().state === 'printing', 'first print started');
    };
    const a = d.startPrint(printStart(), signal()).then(() => 'ok', (e: unknown) => e);
    const b = d.startPrint({ ...printStart(), jobId: JOB_B }, signal()).then(() => 'ok', (e: unknown) => e);
    expect(await a).toBe('ok');
    expect(await b).toEqual(new PrintStartError('The printer is busy'));
    expect(s.files.size).toBe(2);
    expect(s.sessions).toBe(2);
    expect(s.peakSessions).toBe(1);
    expect(projectFiles(f)).toHaveLength(1);
  });

  it('a printer that starts printing during the upload is not sent project_file', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    beforeReply = async () => {
      f.setState({ gcode_state: 'RUNNING' });
      await until(() => d.snapshot().state === 'printing', 'printing');
    };
    await expect(d.startPrint(printStart(), signal())).rejects.toEqual(new PrintStartError('The printer is busy'));
    expect(projectFiles(f)).toHaveLength(0);
  });

  it('a reconnect during the upload waits for a fresh report, then starts', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    beforeReply = async () => {
      f.dropClients();
      await until(() => d.snapshot().state === 'offline', 'dropped');
    };
    await d.startPrint(printStart(), signal());
    expect(f.connections).toBe(2);
    expect(projectFiles(f)).toHaveLength(1);
  });

  it('an abort during the upload settles at once and closes the FTPS session', async () => {
    const { f, s, d } = await setup({ gcode_state: 'IDLE' });
    let release = (): void => undefined;
    beforeReply = () => new Promise<void>((r) => (release = r));
    const ac = new AbortController();
    const p = d.startPrint(printStart(), ac.signal).catch((e: unknown) => e);
    await until(() => s.files.size === 1, 'stored');
    ac.abort();
    expect(await pendingAfter(p, 500)).toEqual(new PrintStartError('Cancelled'));
    await until(() => s.openSessions === 0, 'FTPS session closed');
    release();
    expect(projectFiles(f)).toHaveLength(0);
  });

  it('an aborted start waiting for another upload rejects "Cancelled" at once', async () => {
    const { s, d } = await setup({ gcode_state: 'IDLE' });
    let release = (): void => undefined;
    beforeReply = ({ session }) => (session === 1 ? new Promise<void>((r) => (release = r)) : undefined);
    const a = d.startPrint(printStart(), signal()).then(() => 'ok', (e: unknown) => e);
    await until(() => s.files.size === 1, 'first upload stored');
    const ac = new AbortController();
    const b = d.startPrint({ ...printStart(), jobId: JOB_B }, ac.signal).catch((e: unknown) => e);
    ac.abort();
    expect(await pendingAfter(b, 500)).toEqual(new PrintStartError('Cancelled'));
    expect(s.sessions).toBe(1);
    release();
    expect(await a).toBe('ok');
    expect(s.sessions).toBe(1);
  });

  it("another job's SUCCESS echo or RUNNING report does not confirm ours", async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' }, { mqtt: { projectFile: 'silent' } });
    const p = d.startPrint(printStart(), signal()).then(() => 'ok', (e: unknown) => e);
    await until(() => projectFiles(f).length === 1, 'project_file');
    f.pushDelta({ command: 'project_file', sequence_id: '999', subtask_id: '999', result: 'SUCCESS' });
    f.setState({ gcode_state: 'RUNNING', subtask_id: '999' });
    expect(await pendingAfter(p, 300)).toBe('pending');
    f.setState({ subtask_id: projectFiles(f)[0]!.subtask_id });
    expect(await p).toBe('ok');
  });

  it('stop() cancels a pending start, and the silence watchdog works again after start()', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const { f, d } = await setup({ gcode_state: 'IDLE' }, { mqtt: { projectFile: 'silent' } });
    const p = d.startPrint(printStart(), signal()).catch((e: unknown) => e);
    await until(() => projectFiles(f).length === 1, 'project_file');
    await d.stop();
    expect(await pendingAfter(p, 300)).toEqual(new PrintStartError('Cancelled'));
    await d.start();
    // The reconnect's pushall is deferred by the 3 s pushall spacing: let the fake clock run.
    for (let i = 0; i < 100 && !(f.connections === 2 && d.snapshot().state !== 'offline'); i++) {
      await vi.advanceTimersByTimeAsync(500);
      await tick(5);
    }
    expect(d.snapshot().state).not.toBe('offline');
    f.silence();
    for (let t = 0; t < 70_000; t += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      await tick(5);
    }
    expect(f.connections).toBeGreaterThan(2);
  }, 20_000);

  it('an abort while waiting for the printer rejects with "Cancelled"', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' }, { mqtt: { projectFile: 'silent' } });
    const ac = new AbortController();
    const p = d.startPrint(printStart(), ac.signal).catch((e: unknown) => e);
    await until(() => projectFiles(f).length === 1, 'project_file');
    ac.abort();
    expect(await p).toEqual(new PrintStartError('Cancelled'));
  });

  it('onSent fires once, right after project_file is published and before the confirmation', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' }, { mqtt: { projectFile: 'silent' } });
    const ac = new AbortController();
    const sentWith: number[] = [];
    const p = d.startPrint(printStart({ onSent: () => sentWith.push(projectFiles(f).length) }), ac.signal).catch((e: unknown) => e);
    await until(() => projectFiles(f).length === 1, 'project_file');
    await until(() => sentWith.length === 1, 'onSent');
    expect(await pendingAfter(p, 30)).toBe('pending');
    ac.abort();
    const err = await p;
    expect(err).toEqual(new PrintStartError('Cancelled'));
    expect((err as PrintStartError).refused).toBe(false);
    expect(sentWith).toHaveLength(1);
  });

  it('a FAIL echo is a refusal, after onSent', async () => {
    const { d } = await setup({ gcode_state: 'IDLE' }, { mqtt: { projectFile: 'fail' } });
    let sent = 0;
    const err = await d.startPrint(printStart({ onSent: () => sent++ }), signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintStartError);
    expect((err as PrintStartError).refused).toBe(true);
    expect(sent).toBe(1);
  });

  it('an abort during the upload never calls onSent', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    const ac = new AbortController();
    let sent = 0;
    beforeReply = () => ac.abort();
    const err = await d.startPrint(printStart({ onSent: () => sent++ }), ac.signal).catch((e: unknown) => e);
    expect(err).toEqual(new PrintStartError('Cancelled'));
    expect(sent).toBe(0);
    expect(projectFiles(f)).toHaveLength(0);
  });

  it('no answer for 5 minutes rejects with "The printer didn\'t start the print", without reconnecting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const { f, d } = await setup({ gcode_state: 'IDLE' }, { mqtt: { projectFile: 'silent' } });
    let settled: unknown = 'pending';
    const p = d.startPrint(printStart(), new AbortController().signal).then(
      () => (settled = 'resolved'),
      (e: unknown) => (settled = e),
    );
    await until(() => projectFiles(f).length === 1, 'project_file');
    f.silence(); // the printer parses the file and says nothing; the silence watchdog must not reconnect
    // Real time between steps lets MQTT keepalive pings be answered before the fake clock moves on.
    for (let t = 0; t < 5 * 60_000 - 1_000; t += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      await tick(5);
    }
    expect(settled).toBe('pending');
    expect(f.connections).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await p;
    expect(settled).toEqual(new PrintStartError("The printer didn't start the print"));
    expect(f.connections).toBe(1);
    expect(projectFiles(f)).toHaveLength(1); // QoS 0, never re-sent
    expect(logLines.filter((l) => l.includes("The printer didn't start the print"))).toHaveLength(1);
  }, 20_000);

  it('the access code never appears in any error or log line', async () => {
    const seen: string[] = [];
    const collect = async (p: Promise<unknown>) => {
      const e = await p.catch((err: unknown) => err);
      if (e instanceof Error) seen.push(e.message, String(e.stack));
    };
    // A wrong access code on FTPS.
    {
      const { d, snaps } = await setup({ gcode_state: 'IDLE' }, { ftps: { wrongPassword: true } });
      await collect(d.startPrint(printStart(), new AbortController().signal));
      seen.push(JSON.stringify(snaps), JSON.stringify(d.snapshot()));
      await d.stop();
      await stopFakes();
    }
    // A refusal whose reason echoes the secrets.
    {
      const reason = `bad ${SERIALS.P2S} ${ACCESS_CODE}`;
      const { d, snaps } = await setup({ gcode_state: 'IDLE' }, { mqtt: { projectFile: 'fail', projectFileReason: reason } });
      await collect(d.startPrint(printStart(), new AbortController().signal));
      seen.push(JSON.stringify(snaps));
      await d.stop();
      await stopFakes();
    }
    // FTPS unreachable, and a missing local file, straight through uploadToUsb.
    const tlsOpts = { host: '127.0.0.1', serial: SERIALS.P2S, ca: 'x', verifyCertificate: true, port: 1 };
    await collect(uploadToUsb(tlsOpts, ACCESS_CODE, join(dir, 'upload.bin'), 'x.gcode.3mf', new AbortController().signal));
    await collect(uploadToUsb(tlsOpts, ACCESS_CODE, join(dir, 'missing.bin'), 'x.gcode.3mf', new AbortController().signal));
    seen.push(...logLines);

    expect(seen.length).toBeGreaterThan(4);
    expect(seen.some((m) => m.includes('The printer rejected the access code'))).toBe(true);
    expect(logLines.some((m) => m.includes('The printer rejected the access code'))).toBe(true);
    expect(logLines.some((m) => m.includes('The printer refused to start: bad'))).toBe(true);
    for (const line of seen) {
      expect(line).not.toContain(ACCESS_CODE);
      expect(line).not.toContain(SERIALS.P2S);
      expect(line).not.toContain(dir);
    }
  });
});

describe('uploadToUsb', () => {
  it('a timeout after the upload reopens a session and checks SIZE', async () => {
    let release = (): void => undefined;
    const s = (ftps = await FakeBambuFtps.start({
      model: 'P2S',
      accessCode: ACCESS_CODE,
      beforeReply: ({ session }) => (session === 1 ? new Promise<void>((r) => (release = r)) : undefined),
    }));
    const path = join(dir, 'f.bin');
    writeFileSync(path, CONTENT);
    const ca = readFileSync(new URL('./fixtures/bambu/tls/ca.pem', import.meta.url), 'utf8');
    const tlsOpts = { host: '127.0.0.1', serial: SERIALS.P2S, ca, verifyCertificate: true, port: s.port };
    await uploadToUsb(tlsOpts, ACCESS_CODE, path, 'f.gcode.3mf', signal(), { timeoutMs: 300 });
    expect(s.sessions).toBe(2);
    expect(s.commands).toContain('SIZE /f.gcode.3mf');
    expect(s.files.get('/f.gcode.3mf')).toEqual(CONTENT);
    release();
  });
});

describe('deleteFromUsb', () => {
  it('deletes a file from the USB stick, and a missing one rejects without a secret in the message', async () => {
    const s = (ftps = await FakeBambuFtps.start({ model: 'P2S', accessCode: ACCESS_CODE }));
    const path = join(dir, 'f.bin');
    writeFileSync(path, 'x');
    const ca = readFileSync(new URL('./fixtures/bambu/tls/ca.pem', import.meta.url), 'utf8');
    const tlsOpts = { host: '127.0.0.1', serial: SERIALS.P2S, ca, verifyCertificate: true, port: s.port };
    await uploadToUsb(tlsOpts, ACCESS_CODE, path, 'f.txt', signal());
    await deleteFromUsb(tlsOpts, ACCESS_CODE, 'f.txt', signal());
    expect(s.commands).toContain('DELE /f.txt');
    expect(s.files.size).toBe(0);
    const err = await deleteFromUsb(tlsOpts, ACCESS_CODE, 'f.txt', signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintStartError);
    expect((err as Error).message).toBe('The printer refused to delete the file (FTP 550)');
  });
});

describe('FakeBambuFtps', () => {
  it('refuses a data connection that does not resume the control session (522)', async () => {
    const s = (ftps = await FakeBambuFtps.start({ model: 'P2S', accessCode: ACCESS_CODE }));
    const client = new Client(5_000);
    try {
      await client.access({
        host: '127.0.0.1',
        port: s.port,
        user: 'bblp',
        password: ACCESS_CODE,
        secure: 'implicit',
        secureOptions: { rejectUnauthorized: false, maxVersion: 'TLSv1.2' },
      });
      // Make basic-ftp start a fresh TLS session on the data connection: hide the stored and the current session.
      Object.defineProperty(client.ftp, 'tlsSessionStore', { get: () => undefined, set: () => undefined });
      (client.ftp.socket as unknown as { getSession: () => undefined }).getSession = () => undefined;
      const path = join(dir, 'f.bin');
      writeFileSync(path, 'x');
      await expect(client.uploadFrom(path, '/f.bin')).rejects.toMatchObject({ code: 522 });
      expect(s.files.size).toBe(0);
    } finally {
      client.close();
    }
  });
});
