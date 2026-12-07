import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrinterSnapshotSchema, type PrinterSnapshot } from '@printhub/shared';
import { BambuDriver, bambuDriverFactory } from '../src/bambu/driver.js';
import { BambuCommandRefused, BambuMqtt } from '../src/bambu/client.js';
import { bambuConfigSchema, bambuSecretsSchema } from '../src/bambu/config.js';
import { defaultFactories } from '../src/index.js';
import { FakeBambu, type FakeBambuOptions } from './support/index.js';

// Real I/O (the fake's sockets) runs on real time; the driver's timers (throttle, watchdog, backoff) run on fake time.
const realSetTimeout = globalThis.setTimeout;
const tick = (ms = 5) => new Promise<void>((r) => realSetTimeout(r, ms));

const H2C_SERIAL = '31B00000000001';
const ACCESS_CODE = 'Ab3dEf9h';
const AUTH_ERROR = {
  code: 'AUTH',
  message: 'The printer rejected the access code',
  action: "Check the access code on the printer's screen (Settings → LAN Only) and update it in the printer settings",
};
const TLS_ERROR = {
  code: 'TLS',
  message: "The printer's certificate could not be verified",
  action: 'Turn off "Verify certificate" in the printer settings if this printer is on a network you trust',
};

let fake: FakeBambu | undefined;
let drivers: BambuDriver[] = [];
const logLines: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  await Promise.all(drivers.map((d) => d.stop()));
  drivers = [];
  await fake?.stop();
  fake = undefined;
  logLines.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function startFake(opts: Partial<FakeBambuOptions> = {}): Promise<FakeBambu> {
  fake = await FakeBambu.start({ model: 'H2C', accessCode: ACCESS_CODE, ...opts });
  return fake;
}

interface MakeOpts {
  serial?: string;
  accessCode?: string;
  verifyCertificate?: boolean;
  ca?: string | null; // null = the driver's vendored CAs
}

function make(f: FakeBambu, o: MakeOpts = {}) {
  const config = bambuConfigSchema.parse({ host: '127.0.0.1', verifyCertificate: o.verifyCertificate ?? true });
  const secrets = bambuSecretsSchema.parse({ serial: o.serial ?? H2C_SERIAL, accessCode: o.accessCode ?? ACCESS_CODE });
  const log = { info: (m: string) => logLines.push(m), warn: (m: string) => logLines.push(m) };
  const d = new BambuDriver('p1', config, secrets, log, { port: f.port, ...(o.ca === null ? {} : { ca: o.ca ?? f.caPem }) });
  drivers.push(d);
  const snaps: PrinterSnapshot[] = [];
  d.onSnapshot((s) => snaps.push(s));
  return { d, snaps };
}

/** Wait (real time, fake clock frozen) until the predicate holds for the driver's current snapshot. */
async function until(d: BambuDriver, pred: (s: PrinterSnapshot) => boolean, what: string, realMs = 3000): Promise<PrinterSnapshot> {
  for (let waited = 0; waited < realMs; waited += 5) {
    if (pred(d.snapshot())) return d.snapshot();
    await tick();
  }
  throw new Error(`timed out waiting for ${what}; last snapshot: ${JSON.stringify(d.snapshot())}`);
}

async function waitFor(pred: () => boolean, what: string, realMs = 3000): Promise<void> {
  for (let waited = 0; waited < realMs; waited += 5) {
    if (pred()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Advance fake time in small steps, letting real I/O settle between steps. */
async function advance(ms: number, step = 250): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - t));
    await tick(2);
  }
}

const commands = (f: FakeBambu, command: string) => f.received.filter((r) => Object.values(r.payload).some((b) => (b as { command?: unknown }).command === command));

describe('BambuDriver status', () => {
  it('is registered in defaultFactories with its config and secrets schemas', () => {
    const f = defaultFactories().bambu;
    expect(f).toBe(bambuDriverFactory);
    expect(f?.configSchema).toBe(bambuConfigSchema);
    expect(f?.secretsSchema).toBe(bambuSecretsSchema);
  });

  it('start() resolves before the fake accepts the connection and the first snapshot is offline', async () => {
    const f = await startFake();
    const { d } = make(f);
    let resolved = false;
    void d.start().then(() => (resolved = true));
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(true);
    expect(f.connections).toBe(0);
    expect(d.snapshot().state).toBe('offline');
    PrinterSnapshotSchema.parse(d.snapshot());
  });

  it('after connect the driver sends pushall and get_version and emits an idle H2C snapshot with firmware "H2C <sw_ver>"', async () => {
    const f = await startFake();
    f.setState({ gcode_state: 'IDLE' });
    const { d, snaps } = make(f);
    await d.start();
    const s = await until(d, (x) => x.state === 'idle' && x.info.firmware !== null, 'idle with firmware');
    PrinterSnapshotSchema.parse(s);
    expect(s.info.firmware).toBe('H2C 01.01.00.00');
    expect(s.tools.map((t) => t.label)).toEqual(['Right', 'Left']);
    expect(s.bedClear).toBe(true);
    expect(s.capabilities.readOnlyReason).toBeNull();

    const pushall = commands(f, 'pushall');
    expect(pushall).toHaveLength(1);
    expect(pushall[0]!.payload).toEqual({ pushing: { sequence_id: expect.any(String), command: 'pushall', version: 1, push_target: 1 } });
    const gv = commands(f, 'get_version');
    expect(gv).toHaveLength(1);
    expect(gv[0]!.payload).toEqual({ info: { sequence_id: expect.any(String), command: 'get_version' } });
    expect(pushall[0]!.payload.pushing).not.toEqual(expect.objectContaining({ sequence_id: (gv[0]!.payload.info as { sequence_id: string }).sequence_id }));

    await advance(600);
    expect(snaps.at(-1)!.state).toBe('idle');
  });

  it('deltas update progress without losing AMS slots', async () => {
    const f = await startFake();
    f.setState({ gcode_state: 'RUNNING', mc_percent: 10 });
    const { d, snaps } = make(f);
    await d.start();
    const s = await until(d, (x) => x.state === 'printing', 'printing');
    const slotCount = s.slots.length;
    expect(slotCount).toBeGreaterThan(4);
    const progress = s.job!.progressPct!;

    f.pushDelta({ mc_percent: 55, ams: { ams: [{ id: '0', tray: [{ id: '0', state: 11 }] }] } });
    const s2 = await until(d, (x) => x.job?.progressPct === 55, 'progress 55');
    expect(progress).not.toBe(55);
    expect(s2.slots).toHaveLength(slotCount);
    expect(s2.slots.find((x) => x.id === 'ams0-0')).toEqual(s.slots.find((x) => x.id === 'ams0-0'));

    // Snapshots are emitted at most once per 500 ms.
    await advance(1200);
    const times = snaps.map((x) => Date.parse(x.updatedAt));
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(500);
  });

  it('wrong access code → offline + AUTH error copy; reconnect attempts are 60 s apart', async () => {
    const f = await startFake();
    const attempts: number[] = [];
    const realConnect = BambuMqtt.prototype.connect;
    vi.spyOn(BambuMqtt.prototype, 'connect').mockImplementation(function (this: BambuMqtt) {
      attempts.push(Date.now());
      return realConnect.call(this);
    });
    const { d } = make(f, { accessCode: '87654321' });
    await d.start();
    const s = await until(d, (x) => x.error?.code === 'AUTH', 'AUTH error');
    expect(s.state).toBe('offline');
    expect(s.error).toEqual(AUTH_ERROR);
    PrinterSnapshotSchema.parse(s);

    await advance(59_000, 1000);
    expect(attempts).toHaveLength(1);
    await advance(1_500);
    await waitFor(() => attempts.length === 2, 'second attempt');
    await advance(30_000, 1000);
    expect(attempts).toHaveLength(2);
    await advance(31_000, 1000);
    await waitFor(() => attempts.length === 3, 'third attempt');
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(60_000);
    expect(attempts[2]! - attempts[1]!).toBeGreaterThanOrEqual(60_000);
    expect(f.connections).toBe(0);
    expect(d.snapshot().error).toEqual(AUTH_ERROR);
    // Logged once for the whole streak.
    expect(logLines.filter((l) => /access code/i.test(l))).toHaveLength(1);
  });

  it('a certificate whose CN is not the serial → TLS error', async () => {
    // The fake's certificate CN stays 31B00000000001; the printer (topics) and the driver use another serial.
    const f = await startFake({ serial: '31B00000000099' });
    const { d } = make(f, { serial: '31B00000000099' });
    await d.start();
    const s = await until(d, (x) => x.error?.code === 'TLS', 'TLS error');
    expect(s.state).toBe('offline');
    expect(s.error).toEqual(TLS_ERROR);
    expect(f.connections).toBe(0);
  });

  it('a certificate whose CN is not the serial → TLS error even with verifyCertificate false', async () => {
    const f = await startFake({ serial: '31B00000000099' });
    const { d } = make(f, { serial: '31B00000000099', verifyCertificate: false, ca: null });
    await d.start();
    await until(d, (x) => x.error?.code === 'TLS', 'TLS error');
    expect(f.connections).toBe(0);
  });

  it('an untrusted CA with verifyCertificate true → TLS error', async () => {
    const f = await startFake();
    const { d } = make(f, { ca: null });
    await d.start();
    await until(d, (x) => x.error?.code === 'TLS', 'TLS error');
    expect(f.connections).toBe(0);
  });

  it('verifyCertificate false with an untrusted CA still connects', async () => {
    const f = await startFake();
    f.setState({ gcode_state: 'IDLE' });
    const { d } = make(f, { verifyCertificate: false, ca: null });
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
    expect(f.connections).toBe(1);
  });

  it('fake dropClients → offline, then reconnects with backoff and pushalls again', async () => {
    const f = await startFake();
    f.setState({ gcode_state: 'IDLE' });
    const { d } = make(f);
    await d.start();
    await until(d, (x) => x.state === 'idle', 'idle');
    expect(commands(f, 'pushall')).toHaveLength(1);

    f.dropClients();
    await until(d, (x) => x.state === 'offline', 'offline');
    expect(f.connections).toBe(1);
    // Backoff: the first retry is 1 s ± 20 %, so nothing before 800 ms.
    await advance(700, 100);
    expect(f.connections).toBe(1);
    await advance(600, 100);
    await waitFor(() => f.connections === 2, 'reconnect');
    await waitFor(() => commands(f, 'get_version').length === 2, 'get_version after reconnect');
    // The first pushall was < 3 s ago: the next one waits for the 3 s window.
    expect(commands(f, 'pushall')).toHaveLength(1);
    await advance(2_000, 100);
    await waitFor(() => commands(f, 'pushall').length === 2, 'second pushall');
    await until(d, (x) => x.state === 'idle', 'idle again');
    expect(commands(f, 'get_version')).toHaveLength(2);
    expect(logLines.filter((l) => /lost/i.test(l))).toHaveLength(1);
  });

  it('a quiet idle printer that answers the 40 s pushall stays connected', async () => {
    const f = await startFake();
    f.setState({ gcode_state: 'IDLE' }); // IDLE: the fake pushes nothing on its own
    const { d } = make(f);
    await d.start();
    await until(d, (x) => x.state === 'idle' && x.info.firmware !== null, 'idle with firmware');
    expect(commands(f, 'pushall')).toHaveLength(1);
    await advance(39_000, 1000);
    expect(commands(f, 'pushall')).toHaveLength(1);
    await advance(2_000, 250);
    await waitFor(() => commands(f, 'pushall').length === 2, 'pushall after 40 s of silence');
    await advance(150_000, 1000);
    expect(f.connections).toBe(1);
    expect(d.snapshot().state).toBe('idle');
    expect(logLines.filter((l) => /lost/i.test(l))).toHaveLength(0);
  });

  it('60 s of silence → reconnect', async () => {
    const f = await startFake();
    f.setState({ gcode_state: 'IDLE' });
    const { d } = make(f);
    await d.start();
    // Both replies (pushall and get_version) are in: from here on the fake sends nothing.
    await until(d, (x) => x.state === 'idle' && x.info.firmware !== null, 'idle with firmware');
    f.silence();
    await advance(59_000, 1000);
    expect(f.connections).toBe(1);
    expect(commands(f, 'pushall')).toHaveLength(2); // the 40 s probe went unanswered
    expect(d.snapshot().state).toBe('idle');
    await advance(3_000, 250);
    await waitFor(() => f.connections === 2, 'reconnect after silence');
  });

  it('pushall again after 5 min', async () => {
    const f = await startFake();
    // RUNNING: the fake pushes a delta every second, so the silence watchdog stays quiet.
    f.setState({ gcode_state: 'RUNNING' });
    const { d } = make(f);
    await d.start();
    await until(d, (x) => x.state === 'printing', 'printing');
    expect(commands(f, 'pushall')).toHaveLength(1);
    await advance(299_000, 1000);
    expect(commands(f, 'pushall')).toHaveLength(1);
    await advance(2_000, 250);
    await waitFor(() => commands(f, 'pushall').length === 2, 'second pushall');
    expect(f.connections).toBe(1);
    expect(commands(f, 'get_version')).toHaveLength(1);
  });

  it('log lines and errors never contain the serial or access code', async () => {
    const all: string[] = [];
    const scan = (snaps: PrinterSnapshot[]) => all.push(...snaps.map((s) => JSON.stringify(s)));

    // Bad access code.
    let f = await startFake();
    let m = make(f, { accessCode: '87654321' });
    await m.d.start();
    await until(m.d, (x) => x.error?.code === 'AUTH', 'AUTH');
    await advance(600);
    scan(m.snaps);
    await m.d.stop();
    await f.stop();

    // CN mismatch.
    f = await startFake({ serial: '31B00000000099' });
    m = make(f, { serial: '31B00000000099' });
    await m.d.start();
    await until(m.d, (x) => x.error?.code === 'TLS', 'TLS');
    await advance(600);
    scan(m.snaps);
    await m.d.stop();
    await f.stop();

    // Connected, dropped, reconnected.
    f = await startFake();
    f.setState({ gcode_state: 'IDLE' });
    m = make(f);
    await m.d.start();
    await until(m.d, (x) => x.state === 'idle', 'idle');
    f.dropClients();
    await until(m.d, (x) => x.state === 'offline', 'offline');
    await advance(3_500, 100); // reconnect, then the pushall waits for its 3 s window: online only after the full report
    await until(m.d, (x) => x.state === 'idle', 'idle again');
    await advance(600);
    scan(m.snaps);

    // A request error: the client's own errors carry no secrets either.
    const client = new BambuMqtt({ host: '127.0.0.1', port: f.port, serial: '31B00000000099', accessCode: '87654321', ca: f.caPem, verifyCertificate: true });
    const err = (await client.connect().catch((e: unknown) => e)) as Error;
    client.close();
    all.push(String(err), err.message, err.stack ?? '');

    all.push(...logLines);
    expect(logLines.length).toBeGreaterThan(0);
    const text = all.join('\n');
    for (const secret of [H2C_SERIAL, '31B00000000099', ACCESS_CODE, '87654321']) expect(text).not.toContain(secret);
  });

  it('stop() closes the connection and emits nothing afterwards', async () => {
    const f = await startFake();
    f.setState({ gcode_state: 'RUNNING' });
    const { d, snaps } = make(f);
    await d.start();
    await until(d, (x) => x.state === 'printing', 'printing');
    await d.stop();
    const count = snaps.length;
    expect(d.snapshot().state).toBe('offline');
    f.pushDelta({ mc_percent: 77 });
    await advance(70_000, 1000);
    expect(snaps.length).toBe(count);
    expect(f.connections).toBe(1);
    expect(commands(f, 'pushall')).toHaveLength(1);
  });
});

describe('BambuDriver pushall and read-only edge cases', () => {
  it('lastPushallAt is not set when send throws', async () => {
    const f = await startFake();
    const { d } = make(f);
    await d.start();
    await until(d, (s) => s.state !== 'offline', 'online');
    await advance(3_500); // past the 3 s window of the first pushall, short of the 40 s probe
    const before = commands(f, 'pushall').length;
    vi.spyOn(BambuMqtt.prototype, 'send').mockImplementationOnce(() => {
      throw new Error('Not connected to the printer');
    });
    (d as unknown as { pushall(): void }).pushall();
    (d as unknown as { pushall(): void }).pushall(); // not deferred by the failed attempt
    await waitFor(() => commands(f, 'pushall').length === before + 1, 'immediate pushall after a failed send');
  });

  it('read-only lifts only when fun is present with bit 29 clear', async () => {
    const f = await startFake();
    const { d } = make(f);
    await d.start();
    await until(d, (s) => s.state !== 'offline', 'online');
    f.setState({ gcode_state: 'RUNNING' });
    await until(d, (s) => s.state === 'printing', 'printing');
    const priv = f as unknown as { applySigning(on: boolean): void; print: Record<string, unknown> };
    priv.applySigning(true); // refuses without announcing it
    const pause = d.command({ kind: 'pause' }).catch((e: unknown) => e);
    await Promise.race([pause, tick(500)]);
    expect(d.snapshot().capabilities.readOnlyReason).toBe('Needs Bambu Developer Mode');
    // A full report without `fun` says nothing: still read-only.
    delete priv.print.fun;
    await advance(300_000, 1_000);
    await waitFor(() => commands(f, 'pushall').length >= 2, 'second pushall');
    expect(d.snapshot().capabilities.readOnlyReason).toBe('Needs Bambu Developer Mode');
    // A full report with `fun` clear lifts it.
    priv.print.fun = '0';
    await advance(300_000, 1_000);
    await until(d, (s) => s.capabilities.readOnlyReason === null, 'read-only lifted');
  });
});

describe('BambuMqtt.request', () => {
  async function client(f: FakeBambu): Promise<BambuMqtt> {
    const c = new BambuMqtt({ host: '127.0.0.1', port: f.port, serial: H2C_SERIAL, accessCode: ACCESS_CODE, ca: f.caPem, verifyCertificate: true });
    await c.connect();
    return c;
  }
  const pause = { print: { command: 'pause', param: '' } };

  it('success, refused (signing) and no reply; every request gets its own sequence_id', async () => {
    let f = await startFake();
    let c = await client(f);
    await expect(c.request(pause)).resolves.toBe('success');
    f.setSigningRequired(true);
    const err = await c.request(pause).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BambuCommandRefused);
    expect((err as BambuCommandRefused).signing).toBe(true);
    const ids = f.received.map((r) => (Object.values(r.payload)[0] as { sequence_id: string }).sequence_id);
    expect(new Set(ids).size).toBe(ids.length);
    c.close();
    await f.stop();

    f = await startFake({ replyToCommands: 'silent' });
    c = await client(f);
    const reply = c.request(pause);
    await advance(5_200);
    await expect(reply).resolves.toBe('no-reply');
    c.close();
  });
});
