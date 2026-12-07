import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PrinterSnapshot } from '@printhub/shared';
import { BambuDriver } from '../src/bambu/driver.js';
import { bambuConfigSchema, bambuSecretsSchema } from '../src/bambu/config.js';
import { BambuNoUsbError } from '../src/bambu/ftps.js';
import { FrameSplitter, TunnelUnavailableError, uploadToInternal } from '../src/bambu/tunnel.js';
import { PrintStartError, type PrintStart } from '../src/driver.js';
import { printerFileName } from '../src/print-name.js';
import {
  FakeBambu,
  FakeBambuFtps,
  FakeBambuTunnel,
  type FakeBambuFtpsOptions,
  type FakeBambuOptions,
  type FakeBambuTunnelOptions,
} from './support/index.js';

const realSetTimeout = globalThis.setTimeout;
const tick = (ms = 5) => new Promise<void>((r) => realSetTimeout(r, ms));

const SERIAL = '22E00000000001';
const ACCESS_CODE = 'Ab3dEf9h';
const JOB = 'a1b2c3d4-0000-4000-8000-000000000000';
const JOB_B = 'b2c3d4e5-0000-4000-8000-000000000000';
const NO_USB = 'Insert a USB stick (FAT32 or exFAT) into the printer, then try again';
const INTERNAL_UNAVAILABLE = `Couldn't reach the printer's internal storage. Try again, or set "Upload to" to USB stick in the printer's settings`;
const DAMAGED = 'The file was damaged on the way to the printer. Try again';
const CONTENT = Buffer.from('PK\u0003\u0004 fake sliced 3mf '.repeat(4096));
const CA = readFileSync(new URL('./fixtures/bambu/tls/ca.pem', import.meta.url), 'utf8');
const REMOTE = printerFileName('Benchy (final).gcode.3mf', JOB, 'gcode.3mf');
const LOGIN_REQ = 0x0101013f;

let mqtt: FakeBambu | undefined;
let ftps: FakeBambuFtps | undefined;
let tunnel: FakeBambuTunnel | undefined;
let drivers: BambuDriver[] = [];
let dir: string;
const logLines: string[] = [];
/** Runs inside the fake tunnel after the last chunk is stored, before the final reply. */
let beforeFinal: FakeBambuTunnelOptions['beforeFinal'];
const signal = () => new AbortController().signal;
const pendingAfter = <T>(p: Promise<T>, ms: number): Promise<T | 'pending'> => Promise.race([p, tick(ms).then(() => 'pending' as const)]);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'printhub-bambu-tunnel-'));
});
afterEach(async () => {
  await Promise.all(drivers.map((d) => d.stop()));
  drivers = [];
  logLines.length = 0;
  beforeFinal = undefined;
  await stopFakes();
  rmSync(dir, { recursive: true, force: true });
});

async function stopFakes(): Promise<void> {
  await mqtt?.stop();
  await ftps?.stop();
  await tunnel?.stop();
  mqtt = ftps = tunnel = undefined;
}

async function until(pred: () => boolean, what: string, realMs = 5000): Promise<void> {
  for (let waited = 0; waited < realMs; waited += 5) {
    if (pred()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function setup(
  storage: 'auto' | 'internal' | 'usb',
  opts: {
    state?: Record<string, unknown>;
    mqtt?: Partial<FakeBambuOptions>;
    ftps?: Partial<FakeBambuFtpsOptions>;
    tunnel?: Partial<FakeBambuTunnelOptions>;
    accessCode?: string;
  } = {},
) {
  const f = (mqtt = await FakeBambu.start({ model: 'P2S', accessCode: ACCESS_CODE, ...opts.mqtt }));
  const s = (ftps = await FakeBambuFtps.start({ model: 'P2S', accessCode: ACCESS_CODE, ...opts.ftps }));
  const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, beforeFinal: () => beforeFinal?.(), ...opts.tunnel }));
  f.setState({ gcode_state: 'IDLE', ...opts.state });
  const config = bambuConfigSchema.parse({ host: '127.0.0.1', storage });
  const secrets = bambuSecretsSchema.parse({ serial: SERIAL, accessCode: opts.accessCode ?? ACCESS_CODE });
  const d = new BambuDriver('p1', config, secrets, { info: (m) => logLines.push(m), warn: (m) => logLines.push(m) }, {
    port: f.port,
    ftpsPort: s.port,
    tunnelPort: t.port,
    ca: f.caPem,
  });
  drivers.push(d);
  const snaps: PrinterSnapshot[] = [];
  d.onSnapshot((x) => snaps.push(x));
  await d.start();
  await until(() => d.snapshot().state !== 'offline', 'online');
  return { f, s, t, d, snaps };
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
const chunkFrames = (t: FakeBambuTunnel) => t.frames.filter((fr) => fr.json.cmdtype === 5 && (fr.json.req as Record<string, unknown>).frag_id !== undefined);

/** A file on disk, and TLS options for uploadToInternal against `t`. */
function direct(t: FakeBambuTunnel, content: Buffer = CONTENT) {
  const path = join(dir, 'f.bin');
  writeFileSync(path, content);
  return { path, tls: { host: '127.0.0.1', serial: SERIAL, ca: CA, verifyCertificate: true, port: t.port } };
}

describe('BambuDriver.startPrint with internal storage', () => {
  it('uploads to internal storage and starts with brtc://emmc/<name>', async () => {
    const { f, s, t, d } = await setup('internal', { state: { sdcard: false }, tunnel: { staleFrames: true } });
    await d.startPrint(printStart(), signal());

    expect(t.files.get(REMOTE)).toEqual(CONTENT);
    expect(s.sessions).toBe(0);
    const sent = projectFiles(f);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ file: REMOTE, url: `brtc://emmc/${REMOTE}`, md5: 'from_sd_card', param: 'Metadata/plate_1.gcode' });
    await until(() => t.openSessions === 0, 'tunnel session closed');
    expect(t.sessions).toBe(1);
    expect(logLines.filter((l) => /internal storage/.test(l))).toHaveLength(1);
  });

  it('auto falls back to USB when the tunnel port is closed', async () => {
    const { f, s, d } = await setup('auto', { tunnel: { refuse: 'connection' } });
    await d.startPrint(printStart(), signal());
    expect(s.files.get(`/${REMOTE}`)).toEqual(CONTENT);
    expect(projectFiles(f)[0]).toMatchObject({ url: `ftp://${REMOTE}` });
  });

  it('auto falls back to USB when the tunnel refuses auth before any data', async () => {
    const { f, s, t, d } = await setup('auto', { tunnel: { refuse: 'auth' } });
    await d.startPrint(printStart(), signal());
    expect(t.logins).toHaveLength(1);
    expect(t.frames).toHaveLength(0);
    expect(s.files.get(`/${REMOTE}`)).toEqual(CONTENT);
    expect(projectFiles(f)[0]).toMatchObject({ url: `ftp://${REMOTE}` });
  });

  it('auto falls back to USB when the printer has no internal upload storage', async () => {
    const { s, t, d } = await setup('auto', { tunnel: { uploadStorage: [] } });
    await d.startPrint(printStart(), signal());
    expect(chunkFrames(t)).toHaveLength(0);
    expect(s.files.get(`/${REMOTE}`)).toEqual(CONTENT);
  });

  it('auto falls back to USB when port 6000 is a camera (A1/P1)', async () => {
    const { s, d } = await setup('auto', { tunnel: { refuse: 'camera' } });
    await d.startPrint(printStart(), signal());
    expect(s.files.get(`/${REMOTE}`)).toEqual(CONTENT);
  });

  /** Finish the running print so the next start is allowed. */
  async function finish(f: FakeBambu, d: BambuDriver): Promise<void> {
    f.setState({ gcode_state: 'FINISH' });
    await until(() => d.snapshot().state === 'finished', 'finished');
  }

  it('auto remembers a definitive refusal and goes straight to USB next time', async () => {
    for (const refuse of ['nack', 'camera'] as const) {
      const { f, s, t, d } = await setup('auto', { tunnel: { refuse } });
      await d.startPrint(printStart(), signal());
      await finish(f, d);
      await d.startPrint({ ...printStart(), jobId: JOB_B }, signal());
      expect(t.sessions).toBe(1);
      expect(s.sessions).toBe(2);
      expect(projectFiles(f)).toHaveLength(2);
      expect(logLines.filter((l) => /uploads go to the USB stick/.test(l))).toHaveLength(1);
      await d.stop();
      await stopFakes();
      logLines.length = 0;
    }
  });

  it('auto treats a transient failure as this upload only: the next start uses the tunnel again', async () => {
    const { f, s, t, d } = await setup('auto', { tunnel: { refuse: 'auth' } });
    await d.startPrint(printStart(), signal());
    expect(s.sessions).toBe(1);
    t.setRefuse(undefined);
    await finish(f, d);
    await d.startPrint({ ...printStart(), jobId: JOB_B }, signal());
    expect(t.sessions).toBe(2);
    expect(s.sessions).toBe(1);
    expect(projectFiles(f)[1]).toMatchObject({ url: `brtc://emmc/${printerFileName('Benchy (final).gcode.3mf', JOB_B, 'gcode.3mf')}` });
  });

  it('auto logs the unavailable reason on every fallback', async () => {
    const { f, d } = await setup('auto', { tunnel: { refuse: 'auth' } });
    await d.startPrint(printStart(), signal());
    await finish(f, d);
    await d.startPrint({ ...printStart(), jobId: JOB_B }, signal());
    expect(logLines.filter((l) => /internal storage unavailable \(/.test(l))).toHaveLength(2);
    expect(logLines.filter((l) => /uploads go to the USB stick/.test(l))).toHaveLength(1);
  });

  it('a remembered refusal is ignored without a USB stick: the tunnel is dialed anyway', async () => {
    const { f, t, d } = await setup('auto', { tunnel: { refuse: 'nack' } });
    await d.startPrint(printStart(), signal());
    await finish(f, d);
    f.setState({ sdcard: false });
    await tick(200);
    const err = await d.startPrint({ ...printStart(), jobId: JOB_B }, signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BambuNoUsbError);
    expect(t.sessions).toBe(2);
  });

  it('a firmware change clears a remembered refusal', async () => {
    const { f, s, t, d } = await setup('auto', { tunnel: { refuse: 'nack' } });
    await d.startPrint(printStart(), signal());
    await finish(f, d);
    t.setRefuse(undefined);
    f.setFirmware('01.09.00.00');
    f.dropClients();
    await until(() => d.snapshot().info.firmware?.includes('01.09.00.00') === true && d.snapshot().state === 'finished', 'new firmware');
    await d.startPrint({ ...printStart(), jobId: JOB_B }, signal());
    expect(t.sessions).toBe(2);
    expect(s.sessions).toBe(1);
  });

  it('init result 20 is "storage full", without a fallback', async () => {
    const { s, d } = await setup('auto', { tunnel: { initResult: 20 } });
    await expect(d.startPrint(printStart(), signal())).rejects.toEqual(new PrintStartError("The printer's storage is full"));
    expect(s.sessions).toBe(0);
  });

  it('auto: the connection dropping mid-chunks does not fall back', async () => {
    const { f, s, d } = await setup('auto', { tunnel: { chunkSizeKiB: 1, dropAfterFrags: 3 } });
    await expect(d.startPrint(printStart(), signal())).rejects.toEqual(new PrintStartError('The upload to the printer failed. Try again'));
    expect(s.sessions).toBe(0);
    expect(projectFiles(f)).toHaveLength(0);
  });

  it('auto uses the tunnel when it works, even without a USB stick', async () => {
    const { f, s, t, d } = await setup('auto', { state: { sdcard: false } });
    await d.startPrint(printStart(), signal());
    expect(t.files.get(REMOTE)).toEqual(CONTENT);
    expect(s.sessions).toBe(0);
    expect(projectFiles(f)[0]).toMatchObject({ url: `brtc://emmc/${REMOTE}` });
  });

  it('a tunnel failure after data was sent does not fall back', async () => {
    const { f, s, t, d } = await setup('auto', { tunnel: { finalResult: -9203 } });
    const err = await d.startPrint(printStart(), signal()).catch((e: unknown) => e);
    expect(err).toEqual(new PrintStartError('The printer refused the file (code -9203)'));
    expect(chunkFrames(t).length).toBeGreaterThan(0);
    expect(s.sessions).toBe(0);
    expect(projectFiles(f)).toHaveLength(0);
  });

  it('internal with the tunnel closed rejects with a plain message', async () => {
    const { f, s, d } = await setup('internal', { tunnel: { refuse: 'connection' } });
    const err = await d.startPrint(printStart(), signal()).catch((e: unknown) => e);
    expect(err).toEqual(new PrintStartError(INTERNAL_UNAVAILABLE));
    expect(err).not.toBeInstanceOf(TunnelUnavailableError);
    expect(s.sessions).toBe(0);
    expect(projectFiles(f)).toHaveLength(0);
  });

  it('auto with the support flags clear goes straight to USB without dialing 6000', async () => {
    const { s, t, d } = await setup('auto', { mqtt: { fun2: '0' } });
    await d.startPrint(printStart(), signal());
    expect(t.sessions).toBe(0);
    expect(s.files.get(`/${REMOTE}`)).toEqual(CONTENT);
  });

  it('auto with fun bit 31 clear or the flags missing also skips the tunnel', async () => {
    for (const flags of [{ fun: '7FFFFFFF' }, { fun2: null }, { fun: null }]) {
      const { s, t, d } = await setup('auto', { mqtt: flags });
      await d.startPrint(printStart(), signal());
      expect(t.sessions).toBe(0);
      expect(s.sessions).toBe(1);
      await d.stop();
      await stopFakes();
    }
  });

  it('auto with no tunnel and no USB stick gives the "No USB stick" copy', async () => {
    const { s, d } = await setup('auto', { state: { sdcard: false }, tunnel: { refuse: 'connection' } });
    const err = await d.startPrint(printStart(), signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BambuNoUsbError);
    expect((err as Error).message).toBe(NO_USB);
    expect(s.sessions).toBe(0);
  });

  it('auto without a USB stick: a tunnel certificate failure gives the certificate copy, not "No USB stick"', async () => {
    const { s, d } = await setup('auto', { state: { sdcard: false }, tunnel: { model: 'H2C' } });
    const err = await d.startPrint(printStart(), signal()).catch((e: unknown) => e);
    expect(err).toEqual(new PrintStartError("The printer's certificate could not be verified"));
    expect(s.sessions).toBe(0);
  });

  it('a login with no ack times out in about 3 s and falls back', async () => {
    const { s, t, d } = await setup('auto', { tunnel: { refuse: 'no-ack' } });
    const t0 = Date.now();
    await d.startPrint(printStart(), signal());
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(2_900);
    expect(took).toBeLessThan(6_000);
    expect(s.files.get(`/${REMOTE}`)).toEqual(CONTENT);
    await until(() => t.openSessions === 0, 'tunnel session closed');
  }, 15_000);

  it('a tunnel job and an FTPS job are serialized together; the queued job reads the flags when its turn comes', async () => {
    const { f, s, t, d } = await setup('auto');
    let release = (): void => undefined;
    const hold = new Promise<void>((r) => (release = r));
    beforeFinal = () => hold;
    const a = d.startPrint(printStart(), signal()).then(() => 'ok', (e: unknown) => e);
    await until(() => chunkFrames(t).length > 0, 'chunks');
    // Queued while the printer still advertises the tunnel…
    const b = d.startPrint({ ...printStart(), jobId: JOB_B }, signal()).then(() => 'ok', (e: unknown) => e);
    // …which it stops doing before b's turn: b must go over FTPS.
    f.setState({ fun2: '0' });
    await tick(200);
    expect(t.sessions).toBe(1);
    expect(s.sessions).toBe(0);
    release();
    expect(await a).toBe('ok');
    expect(await b).toEqual(new PrintStartError('The printer is busy'));
    expect(t.sessions).toBe(1);
    expect(s.sessions).toBe(1);
    expect(s.files.has(`/${printerFileName('Benchy (final).gcode.3mf', JOB_B, 'gcode.3mf')}`)).toBe(true);
  });
});

describe('uploadToInternal', () => {
  it('the login frame is exactly 32 bytes: header [16, 0x0101013F, seq, 0], then "bblp" and the code NUL-padded to 8 each', async () => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE }));
    const { path, tls } = direct(t);
    await uploadToInternal(tls, ACCESS_CODE, path, 'a.gcode.3mf', signal());
    const login = t.logins[0]!;
    expect(login.length).toBe(32);
    expect(login.readUInt32LE(0)).toBe(16);
    expect(login.readUInt32LE(4)).toBe(LOGIN_REQ);
    expect(login.readUInt32LE(12)).toBe(0);
    expect(login.subarray(16, 24)).toEqual(Buffer.from('bblp\0\0\0\0', 'latin1'));
    expect(login.subarray(24, 32)).toEqual(Buffer.from(ACCESS_CODE, 'latin1'));
    // seq is +1 per frame sent, login included.
    const seqs = [login.readUInt32LE(8), ...t.frames.map((fr) => fr.seq)];
    seqs.forEach((s, i) => expect(s).toBe((seqs[0]! + i) >>> 0));
    // Setup, ability and init are sent in this order.
    expect(t.frames[0]!.json).toMatchObject({ sequence: 0, mtype: 12291, req: { t_av: 0, mtype: 12289, peer_t: 3, ver: '' } });
    expect(String((t.frames[0]!.json.req as Record<string, unknown>).pid)).toMatch(/^[0-9a-f]{8}$/);
    expect(t.frames[1]!.json).toEqual({ mtype: 12289, cmdtype: 7, sequence: 1, req: { api_version: 3, peer: 'studio', peer_t: 3 } });
    expect(t.frames[2]!.json).toEqual({
      mtype: 12289,
      cmdtype: 5,
      sequence: 2,
      req: { type: 'model', storage: 'emmc', path: 'a.gcode.3mf', total: CONTENT.length },
    });
  });

  it('a 3 KiB file with chunk_size 1 is sent as 3 contiguous fragments with no reads between them, and file_md5 only on the last', async () => {
    // The fake answers -9203 and closes if the client waits for a reply between chunks.
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, chunkSizeKiB: 1, pipelineGapMs: 1_000 }));
    const content = Buffer.from(Array.from({ length: 3072 }, (_, i) => i % 251));
    const { path, tls } = direct(t, content);
    await uploadToInternal(tls, ACCESS_CODE, path, 'three.gcode.3mf', signal());
    expect(t.files.get('three.gcode.3mf')).toEqual(content);
    const chunks = chunkFrames(t);
    expect(chunks.map((c) => c.json.req)).toEqual([
      { frag_id: 0, offset: 0, size: 1024 },
      { frag_id: 1, offset: 1024, size: 1024 },
      { frag_id: 2, offset: 2048, size: 1024, file_md5: createHash('md5').update(content).digest('hex') },
    ]);
    expect(chunks.map((c) => c.binaryBytes)).toEqual([1024, 1024, 1024]);
    expect(chunks.every((c) => c.json.mtype === 12289 && c.json.cmdtype === 5 && c.json.sequence === 2)).toBe(true);
    // Back-to-back: consecutive frame seqs, nothing sent in between.
    expect(chunks[1]!.seq).toBe(chunks[0]!.seq + 1);
    expect(chunks[2]!.seq).toBe(chunks[1]!.seq + 1);
  });

  it('a 1 MiB file over 1 KiB chunks keeps the pipeline full', async () => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, chunkSizeKiB: 1, pipelineGapMs: 1_000 }));
    const content = Buffer.alloc(1024 * 1024 + 17, 7);
    const { path, tls } = direct(t, content);
    await uploadToInternal(tls, ACCESS_CODE, path, 'big.gcode.3mf', signal());
    expect(t.files.get('big.gcode.3mf')).toEqual(content);
    expect(chunkFrames(t)).toHaveLength(1025);
  });

  it('result 19 at init still uploads (overwrite)', async () => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE }));
    t.files.set('same.gcode.3mf', Buffer.from('old'));
    const { path, tls } = direct(t);
    await uploadToInternal(tls, ACCESS_CODE, path, 'same.gcode.3mf', signal());
    expect(t.files.get('same.gcode.3mf')).toEqual(CONTENT);
  });

  it('an MD5 mismatch (23) gives the damaged-file message', async () => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, corrupt: true }));
    const { path, tls } = direct(t);
    const err = await uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', signal()).catch((e: unknown) => e);
    expect(err).toEqual(new PrintStartError(DAMAGED));
    expect(err).not.toBeInstanceOf(TunnelUnavailableError);
  });

  it.each([
    [20, "The printer's storage is full"],
    [-9203, 'The printer refused the file (code -9203)'],
    [24, 'The printer refused the file (code 24)'],
  ])('final result %i → %s', async (finalResult, message) => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, finalResult }));
    const { path, tls } = direct(t);
    await expect(uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', signal())).rejects.toEqual(new PrintStartError(message));
  });

  it('an init refusal is TunnelUnavailableError; a resume offset is a PrintStartError', async () => {
    let t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, initResult: 11 }));
    let d = direct(t);
    await expect(uploadToInternal(d.tls, ACCESS_CODE, d.path, 'x.gcode.3mf', signal())).rejects.toBeInstanceOf(TunnelUnavailableError);
    await t.stop();
    t = tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, resumeOffset: 1024 });
    d = direct(t);
    const err = await uploadToInternal(d.tls, ACCESS_CODE, d.path, 'x.gcode.3mf', signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintStartError);
    expect(err).not.toBeInstanceOf(TunnelUnavailableError);
    expect(chunkFrames(t)).toHaveLength(0);
  });

  it('a login ack with an empty payload is refused', async () => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, refuse: 'empty-ack' }));
    const { path, tls } = direct(t);
    await expect(uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', signal())).rejects.toBeInstanceOf(TunnelUnavailableError);
  });

  it('replies without the CTRL reply magic are ignored', async () => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, decoys: true }));
    const { path, tls } = direct(t);
    await uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', signal());
    expect(t.files.get('x.gcode.3mf')).toEqual(CONTENT);
  });

  it.each(['0', 'omit'])('only a numeric offset 0 is accepted (offset %s)', async (resumeOffset) => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, resumeOffset }));
    const { path, tls } = direct(t);
    const err = await uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintStartError);
    expect(chunkFrames(t)).toHaveLength(0);
  });

  it('a hostile payload_len on a live session is TunnelUnavailableError and destroys the socket', async () => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, hostileFrame: true }));
    const { path, tls } = direct(t);
    const err = await uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TunnelUnavailableError);
    expect((err as TunnelUnavailableError).reason).toMatch(/protocol error/);
    await until(() => t.openSessions === 0, 'socket closed');
  });

  it('no progress for the transfer timeout gives the stall copy', async () => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, beforeFinal: () => new Promise<void>(() => undefined) }));
    const { path, tls } = direct(t);
    const err = await uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', signal(), { transferTimeoutMs: 300 }).catch((e: unknown) => e);
    expect(err).toEqual(new PrintStartError('The printer stopped answering during the upload. Try again'));
    await until(() => t.openSessions === 0, 'socket closed');
  });

  it('a certificate whose CN is not the serial is refused before the login frame', async () => {
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'H2C', accessCode: ACCESS_CODE }));
    const { path, tls } = direct(t);
    for (const verifyCertificate of [true, false]) {
      await expect(uploadToInternal({ ...tls, verifyCertificate }, ACCESS_CODE, path, 'x.gcode.3mf', signal())).rejects.toBeInstanceOf(
        TunnelUnavailableError,
      );
    }
    expect(t.logins).toHaveLength(0);
  });

  describe('an abort settles at once and destroys the socket', () => {
    it('while connecting', async () => {
      const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE }));
      const { path, tls } = direct(t);
      const ac = new AbortController();
      const p = uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', ac.signal).catch((e: unknown) => e);
      ac.abort();
      expect(await pendingAfter(p, 200)).toEqual(new PrintStartError('Cancelled'));
      await tick(50);
      expect(t.openSessions).toBe(0);
    });

    it('during the handshake', async () => {
      const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, refuse: 'no-ack' }));
      const { path, tls } = direct(t);
      const ac = new AbortController();
      const p = uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', ac.signal).catch((e: unknown) => e);
      await until(() => t.logins.length === 1, 'login');
      ac.abort();
      expect(await pendingAfter(p, 200)).toEqual(new PrintStartError('Cancelled'));
      await until(() => t.openSessions === 0, 'socket closed');
    });

    it('during the chunk writes', async () => {
      const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE, chunkSizeKiB: 1, pauseAfterFrags: 2 }));
      const { path, tls } = direct(t, Buffer.alloc(32 * 1024 * 1024, 1));
      const ac = new AbortController();
      const p = uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', ac.signal).catch((e: unknown) => e);
      await until(() => chunkFrames(t).length === 2, 'two chunks');
      await tick(100);
      expect(await pendingAfter(p, 1)).toBe('pending');
      ac.abort();
      expect(await pendingAfter(p, 200)).toEqual(new PrintStartError('Cancelled'));
      // A paused socket can't see the close: read (and drop) again.
      t.resumeReading();
      await until(() => t.openSessions === 0, 'socket closed');
    });

    it('while waiting for the final reply', async () => {
      let release = (): void => undefined;
      const t = (tunnel = await FakeBambuTunnel.start({
        model: 'P2S',
        accessCode: ACCESS_CODE,
        beforeFinal: () => new Promise<void>((r) => (release = r)),
      }));
      const { path, tls } = direct(t);
      const ac = new AbortController();
      const p = uploadToInternal(tls, ACCESS_CODE, path, 'x.gcode.3mf', ac.signal).catch((e: unknown) => e);
      await until(() => chunkFrames(t).length > 0 && t.files.size === 0, 'chunks');
      await tick(50);
      ac.abort();
      expect(await pendingAfter(p, 200)).toEqual(new PrintStartError('Cancelled'));
      await until(() => t.openSessions === 0, 'socket closed');
      release();
    });
  });
});

describe('FrameSplitter', () => {
  const frame = (magic: number, seq: number, payload: string): Buffer => {
    const body = Buffer.from(payload);
    const h = Buffer.alloc(16);
    h.writeUInt32LE(body.length, 0);
    h.writeUInt32LE(magic, 4);
    h.writeUInt32LE(seq, 8);
    return Buffer.concat([h, body]);
  };

  it('frames split across TCP reads and coalesced frames both parse', () => {
    const a = frame(0x0002013f, 1, '{"cmdtype":7,"result":0}');
    const b = frame(0x0002013f, 2, '{"cmdtype":5,"result":1}\n\n\u0000bin');
    const c = frame(0x0001013f, 3, '');
    const all = Buffer.concat([a, b, c]);
    // Byte by byte.
    const s1 = new FrameSplitter();
    const got1 = [...all].flatMap((byte) => s1.push(Buffer.from([byte])));
    // All in one read.
    const got2 = new FrameSplitter().push(all);
    // Split inside the second header and inside the third.
    const s3 = new FrameSplitter();
    const got3 = [...s3.push(all.subarray(0, a.length + 5)), ...s3.push(all.subarray(a.length + 5, a.length + b.length + 3)), ...s3.push(all.subarray(a.length + b.length + 3))];
    for (const got of [got1, got2, got3]) {
      expect(got.map((f) => [f.magic, f.seq, f.payload.toString()])).toEqual([
        [0x0002013f, 1, '{"cmdtype":7,"result":0}'],
        [0x0002013f, 2, '{"cmdtype":5,"result":1}\n\n\u0000bin'],
        [0x0001013f, 3, ''],
      ]);
    }
  });

  it('rejects an absurd payload_len instead of buffering it', () => {
    const h = Buffer.alloc(16);
    h.writeUInt32LE(0xffffffff, 0);
    h.writeUInt32LE(0x0002013f, 4);
    expect(() => new FrameSplitter().push(h)).toThrow();
  });
});

describe('secrets', () => {
  it('the access code, serial, host and file path never appear in a tunnel error, log line or snapshot', async () => {
    const seen: string[] = [];
    const collect = async (p: Promise<unknown>) => {
      const e = await p.catch((err: unknown) => err);
      if (e instanceof Error) seen.push(e.message, String(e.stack));
    };
    const cases: [ 'auto' | 'internal', Partial<FakeBambuTunnelOptions>][] = [
      ['internal', { refuse: 'auth' }],
      ['internal', { refuse: 'connection' }],
      ['auto', { finalResult: -9203 }],
      ['auto', { corrupt: true }],
    ];
    for (const [storage, tunnelOpts] of cases) {
      const { d, snaps } = await setup(storage, { tunnel: tunnelOpts });
      await collect(d.startPrint(printStart(), signal()));
      seen.push(JSON.stringify(snaps), JSON.stringify(d.snapshot()));
      await d.stop();
      await stopFakes();
    }
    // Straight through uploadToInternal: unreachable, wrong code, missing local file.
    const t = (tunnel = await FakeBambuTunnel.start({ model: 'P2S', accessCode: ACCESS_CODE }));
    const { path, tls } = direct(t);
    await collect(uploadToInternal({ ...tls, port: 1 }, ACCESS_CODE, path, 'x.gcode.3mf', signal()));
    await collect(uploadToInternal(tls, 'Zz9yXx8w', path, 'x.gcode.3mf', signal()));
    await collect(uploadToInternal(tls, ACCESS_CODE, join(dir, 'missing.bin'), 'x.gcode.3mf', signal()));
    seen.push(...logLines);

    expect(seen.length).toBeGreaterThan(8);
    expect(seen.some((m) => m.includes(INTERNAL_UNAVAILABLE))).toBe(true);
    expect(seen.some((m) => m.includes(DAMAGED))).toBe(true);
    for (const line of seen) {
      expect(line).not.toContain(ACCESS_CODE);
      expect(line).not.toContain('Zz9yXx8w');
      expect(line).not.toContain(SERIAL);
      expect(line).not.toContain(dir);
      expect(line).not.toContain('127.0.0.1');
    }
  });
});
