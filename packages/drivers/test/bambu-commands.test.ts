import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrinterSnapshot } from '@printhub/shared';
import { BambuDriver } from '../src/bambu/driver.js';
import { bambuConfigSchema, bambuSecretsSchema } from '../src/bambu/config.js';
import { CommandStateError, UnsupportedCommandError, type DriverCommand } from '../src/driver.js';
import { BambuMqtt } from '../src/bambu/client.js';
import { FakeBambu, type FakeBambuOptions } from './support/index.js';

const realSetTimeout = globalThis.setTimeout;
const tick = (ms = 5) => new Promise<void>((r) => realSetTimeout(r, ms));

const SERIALS = { H2C: '31B00000000001', P2S: '22E00000000001' } as const;
const ACCESS_CODE = 'Ab3dEf9h';
const RTSP = 'rtsps://192.0.2.1:322/streaming/live/1';

let fake: FakeBambu | undefined;
let drivers: BambuDriver[] = [];
const logLines: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  await Promise.all(drivers.map((d) => d.stop()));
  drivers = [];
  logLines.length = 0;
  await fake?.stop();
  fake = undefined;
  vi.useRealTimers();
});

async function setup(
  state: Record<string, unknown>,
  opts: { model?: 'H2C' | 'P2S'; cameraVia?: 'direct' | 'ffmpeg'; fake?: Partial<FakeBambuOptions>; waitOnline?: boolean } = {},
) {
  const model = opts.model ?? 'H2C';
  const f = (fake = await FakeBambu.start({ model, accessCode: ACCESS_CODE, ...opts.fake }));
  f.setState(state);
  const config = bambuConfigSchema.parse({ host: '127.0.0.1', cameraVia: opts.cameraVia ?? 'direct' });
  const secrets = bambuSecretsSchema.parse({ serial: SERIALS[model], accessCode: ACCESS_CODE });
  const d = new BambuDriver('p1', config, secrets, { info: (m) => logLines.push(m), warn: (m) => logLines.push(m) }, { port: f.port, ca: f.caPem });
  drivers.push(d);
  const snaps: PrinterSnapshot[] = [];
  d.onSnapshot((s) => snaps.push(s));
  await d.start();
  if (opts.waitOnline !== false) await until(() => d.snapshot().state !== 'offline', 'online');
  return { f, d, snaps };
}

async function until(pred: () => boolean, what: string, realMs = 3000): Promise<void> {
  for (let waited = 0; waited < realMs; waited += 5) {
    if (pred()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function waitConnected(f: FakeBambu, n: number): Promise<void> {
  await until(() => f.connections >= n, `connection ${n}`);
}

async function advance(ms: number, step = 250): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - t));
    await tick(2);
  }
}

/** The request bodies the fake received, without sequence_id, ignoring pushall / get_version. */
function sent(f: FakeBambu): Record<string, unknown>[] {
  return f.received
    .map((r) => r.payload)
    .filter((p) => !('pushing' in p) && !('info' in p))
    .map((p) => {
      const [kind, body] = Object.entries(p)[0]!;
      const { sequence_id: _drop, ...rest } = body as Record<string, unknown>;
      return { [kind]: rest };
    });
}

/** Run a command to completion while the fake clock stays frozen (the fake replies over real I/O). */
async function run(d: BambuDriver, cmd: DriverCommand): Promise<void> {
  const p = d.command(cmd);
  const guard = p.then(() => undefined, () => undefined);
  await Promise.race([guard, tick(500)]);
  return p;
}

describe('BambuDriver commands', () => {
  const printing = { gcode_state: 'RUNNING' };

  it.each([
    ['pause', printing, 'pause'],
    ['resume', { gcode_state: 'PAUSE' }, 'resume'],
    ['cancel', printing, 'stop'],
    ['estop', printing, 'stop'],
  ] as const)('%s → print.%s', async (kind, state, mqtt) => {
    const { f, d } = await setup(state);
    await until(() => d.snapshot().state === (state.gcode_state === 'RUNNING' ? 'printing' : 'paused'), 'state');
    await run(d, { kind });
    expect(sent(f)).toEqual([{ print: { command: mqtt, param: '' } }]);
  });

  it('pause while not printing and resume while not paused → CommandStateError', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    await until(() => d.snapshot().state === 'idle', 'idle');
    await expect(d.command({ kind: 'pause' })).rejects.toBeInstanceOf(CommandStateError);
    await expect(d.command({ kind: 'resume' })).rejects.toBeInstanceOf(CommandStateError);
    expect(sent(f)).toEqual([]);
  });

  it('setTemp bed → M140', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    await run(d, { kind: 'setTemp', target: 'bed', celsius: 60 });
    expect(sent(f)).toEqual([{ print: { command: 'gcode_line', param: 'M140 S60\n' } }]);
  });

  it('setTemp chamber → M141 when the printer has a chamber sensor', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    expect(d.snapshot().capabilities.chamberTemp).toBe(true);
    await run(d, { kind: 'setTemp', target: 'chamber', celsius: 45 });
    expect(sent(f)).toEqual([{ print: { command: 'gcode_line', param: 'M141 S45\n' } }]);
  });

  it('setTemp chamber without chamberTemp → UnsupportedCommandError', async () => {
    const { d } = await setup({ gcode_state: 'IDLE', device: { ctc: null } }, { model: 'P2S' });
    const snap = d.snapshot();
    if (snap.capabilities.chamberTemp) return void expect.fail('fixture unexpectedly has a chamber');
    await expect(d.command({ kind: 'setTemp', target: 'chamber', celsius: 40 })).rejects.toBeInstanceOf(UnsupportedCommandError);
  });

  it('setTemp tool on a single extruder → M104', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' }, { model: 'P2S' });
    await run(d, { kind: 'setTemp', target: { tool: 0 }, celsius: 215 });
    expect(sent(f)).toEqual([{ print: { command: 'gcode_line', param: 'M104 S215\n' } }]);
    await expect(d.command({ kind: 'setTemp', target: { tool: 1 }, celsius: 215 })).rejects.toBeInstanceOf(CommandStateError);
  });

  it('setTemp tool on two extruders → set_nozzle_temp', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    await run(d, { kind: 'setTemp', target: { tool: 1 }, celsius: 220 });
    expect(sent(f)).toEqual([{ print: { command: 'set_nozzle_temp', extruder_index: 1, target_temp: 220 } }]);
  });

  it('setTemp out of bounds → CommandStateError', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    for (const [target, celsius] of [
      [{ tool: 0 }, 400],
      ['bed', 121],
      ['chamber', 66],
      ['bed', -1],
      ['bed', Number.NaN],
    ] as const) {
      await expect(d.command({ kind: 'setTemp', target, celsius })).rejects.toBeInstanceOf(CommandStateError);
    }
    expect(sent(f)).toEqual([]);
  });

  it.each([
    ['part', 1, 50, 128],
    ['aux', 2, 100, 255],
    ['chamber', 3, 0, 0],
  ])('setFan %s → M106 P%i', async (fan, p, pct, s) => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    await run(d, { kind: 'setFan', fan, pct });
    expect(sent(f)).toEqual([{ print: { command: 'gcode_line', param: `M106 P${p} S${s}\n` } }]);
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])('setFan %s (an Object.prototype key) → UnsupportedCommandError, nothing sent', async (fan) => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    await expect(d.command({ kind: 'setFan', fan, pct: 50 })).rejects.toBeInstanceOf(UnsupportedCommandError);
    expect(sent(f)).toEqual([]);
  });

  it('setSpeed picks the nearest level: 110 → 2, 140 → 3', async () => {
    const { f, d } = await setup({ gcode_state: 'RUNNING' });
    await run(d, { kind: 'setSpeed', pct: 110 });
    await run(d, { kind: 'setSpeed', pct: 140 });
    expect(sent(f)).toEqual([
      { print: { command: 'print_speed', param: '2' } },
      { print: { command: 'print_speed', param: '3' } },
    ]);
  });

  it('setLight → ledctrl', async () => {
    const { f, d } = await setup({ gcode_state: 'IDLE' });
    await run(d, { kind: 'setLight', on: true });
    await run(d, { kind: 'setLight', on: false });
    const led = (mode: string) => ({
      system: { command: 'ledctrl', led_node: 'chamber_light', led_mode: mode, led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0 },
    });
    expect(sent(f)).toEqual([led('on'), led('off')]);
  });

  it('confirmBedClear stays local', async () => {
    const { f, d } = await setup({ gcode_state: 'FINISH' });
    await until(() => d.snapshot().state === 'finished', 'finished');
    await d.command({ kind: 'confirmBedClear' });
    expect(d.snapshot().state).toBe('idle');
    expect(sent(f)).toEqual([]);
  });

  it('a refused (unsigned) command flips to read-only and later snapshots keep it', async () => {
    const { f, d, snaps } = await setup({ gcode_state: 'RUNNING' });
    // The printer refuses without having announced it (no `fun` bit): only the refusal tells the driver.
    (f as unknown as { applySigning(on: boolean): void }).applySigning(true);
    const refusal = run(d, { kind: 'pause' });
    const err = await refusal.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsupportedCommandError);
    expect((err as Error).message).toBe('Needs Bambu Developer Mode');
    expect(d.snapshot().capabilities.readOnlyReason).toBe('Needs Bambu Developer Mode');
    expect(d.snapshot().capabilities.commands.pauseResume).toBe(false);
    await advance(2_000);
    (f as unknown as { applySigning(on: boolean): void }).applySigning(false); // the printer takes commands again, the session's refusal stands
    f.setState({ mc_percent: 5 });
    await advance(1_000);
    expect(snaps.at(-1)!.capabilities.readOnlyReason).toBe('Needs Bambu Developer Mode');
    // Later commands are refused locally, nothing more is published.
    const before = sent(f).length;
    await expect(d.command({ kind: 'cancel' })).rejects.toBeInstanceOf(UnsupportedCommandError);
    expect(sent(f)).toHaveLength(before);
    // The light is still allowed.
    expect(d.snapshot().capabilities.commands.setLight).toBe(true);
  });

  it('read-only after a refusal clears once a full report shows the signing bit clear (Developer Mode enabled)', async () => {
    const { f, d } = await setup({ gcode_state: 'RUNNING' });
    // The printer refuses without having announced it (no `fun` bit): only the refusal tells the driver.
    (f as unknown as { applySigning(on: boolean): void }).applySigning(true);
    await expect(run(d, { kind: 'pause' })).rejects.toBeInstanceOf(UnsupportedCommandError);
    expect(d.snapshot().capabilities.readOnlyReason).toBe('Needs Bambu Developer Mode');
    // The user turns on Developer Mode: a delta alone does not lift the session's refusal …
    f.setSigningRequired(false);
    await advance(1_000);
    expect(d.snapshot().capabilities.readOnlyReason).toBe('Needs Bambu Developer Mode');
    // … the next full report (the 5-minute pushall) does.
    await advance(300_000, 1_000);
    await until(() => d.snapshot().capabilities.readOnlyReason === null, 'commands enabled again');
    expect(d.snapshot().capabilities.commands.pauseResume).toBe(true);
    await run(d, { kind: 'pause' });
    expect(sent(f).at(-1)).toEqual({ print: { command: 'pause', param: '' } });
  });

  it('read-only after a refusal clears on reconnect when the new full report shows the signing bit clear', async () => {
    const { f, d } = await setup({ gcode_state: 'RUNNING' });
    (f as unknown as { applySigning(on: boolean): void }).applySigning(true);
    await expect(run(d, { kind: 'pause' })).rejects.toBeInstanceOf(UnsupportedCommandError);
    expect(d.snapshot().capabilities.readOnlyReason).toBe('Needs Bambu Developer Mode');
    (f as unknown as { applySigning(on: boolean): void }).applySigning(false);
    f.dropClients();
    await until(() => d.snapshot().state === 'offline', 'offline');
    await advance(4_000, 100);
    await until(() => d.snapshot().state === 'printing', 'online again');
    expect(d.snapshot().capabilities.readOnlyReason).toBeNull();
    expect(d.snapshot().capabilities.commands.pauseResume).toBe(true);
  });

  it('a non-signing refusal is a generic CommandStateError that hides the printer text', async () => {
    const { f, d } = await setup({ gcode_state: 'RUNNING' });
    // Reply "failed" with another reason by answering the request ourselves.
    (f as unknown as { applySigning(on: boolean): void }).applySigning(true); // the fake now refuses without announcing it
    const orig = (f as unknown as { publish: (m: Record<string, Record<string, unknown>>) => void }).publish.bind(f);
    (f as unknown as { publish: typeof orig }).publish = (m) => {
      const [kind, body] = Object.entries(m)[0]!;
      orig({ [kind]: body.reason ? { ...body, reason: 'busy, try later' } : body });
    };
    const err = await run(d, { kind: 'pause' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommandStateError);
    expect((err as Error).message).toBe('The printer refused the command');
    expect(d.snapshot().capabilities.readOnlyReason).toBeNull();
  });

  it('a command whose connection drops before the reply rejects', async () => {
    const { d } = await setup({ gcode_state: 'RUNNING' }, { fake: { replyToCommands: 'drop' } });
    await until(() => d.snapshot().state === 'printing', 'printing');
    const err = await run(d, { kind: 'pause' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommandStateError);
    expect((err as Error).message).toBe('The printer disconnected before answering');
  });

  it('request() on a closed client throws without using up a sequence id', async () => {
    const { f } = await setup({ gcode_state: 'RUNNING' });
    const c = new BambuMqtt({ host: '127.0.0.1', port: f.port, serial: SERIALS.H2C, accessCode: ACCESS_CODE, ca: f.caPem, verifyCertificate: true });
    const pause = { print: { command: 'pause', param: '' } };
    await expect(c.request(pause)).rejects.toThrow('Not connected to the printer');
    await c.connect();
    await c.request(pause);
    const last = f.received.at(-1)!.payload.print as { sequence_id: string };
    expect(last.sequence_id).toBe('1');
    c.close();
  });

  it('silent firmware: the command resolves after 5 s', async () => {
    const { f, d } = await setup({ gcode_state: 'RUNNING' }, { fake: { replyToCommands: 'silent' } });
    let done = false;
    const p = d.command({ kind: 'pause' }).then(() => (done = true));
    await advance(4_000);
    expect(done).toBe(false);
    await advance(1_500);
    await p;
    expect(done).toBe(true);
    expect(sent(f)).toHaveLength(1);
  });

  it('silent firmware: the missing reply is logged once per command kind (two print_speed calls), without secrets', async () => {
    const { d } = await setup({ gcode_state: 'RUNNING' }, { fake: { replyToCommands: 'silent' } });
    for (let i = 0; i < 2; i++) {
      const p = d.command({ kind: 'setSpeed', pct: 100 });
      await advance(5_500);
      await p;
    }
    const lines = logLines.filter((l) => /did not confirm "print_speed"/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(ACCESS_CODE);
    expect(lines[0]).not.toContain(SERIALS.H2C);
  });

  it('commands while offline → UnsupportedCommandError', async () => {
    const { d } = await setup({ gcode_state: 'RUNNING' });
    await d.stop();
    await expect(d.command({ kind: 'pause' })).rejects.toBeInstanceOf(UnsupportedCommandError);
  });
});

describe('BambuDriver camera', () => {
  it('cameraSource for both cameraVia values', async () => {
    const direct = await setup({ gcode_state: 'IDLE', ipcam: { rtsp_url: RTSP } }, { cameraVia: 'direct' });
    await until(() => direct.d.snapshot().capabilities.cameras.length === 1, 'camera');
    expect(direct.d.cameraSource('main')).toBe(`rtspx://bblp:${ACCESS_CODE}@127.0.0.1:322/streaming/live/1`);
    expect(direct.d.cameraSource('other')).toBeNull();
    await direct.d.stop();
    await fake!.stop();

    const ffmpeg = await setup({ gcode_state: 'IDLE', ipcam: { rtsp_url: RTSP } }, { cameraVia: 'ffmpeg' });
    await until(() => ffmpeg.d.snapshot().capabilities.cameras.length === 1, 'camera');
    expect(ffmpeg.d.cameraSource('main')).toBe(`ffmpeg:rtsps://bblp:${ACCESS_CODE}@127.0.0.1:322/streaming/live/1#input=bambu#video=copy`);
  });

  it('no camera when rtsp_url is disable', async () => {
    const { d } = await setup({ gcode_state: 'IDLE', ipcam: { rtsp_url: 'disable' } });
    expect(d.snapshot().capabilities.cameras).toEqual([]);
    expect(d.cameraSource('main')).toBeNull();
  });

  it('the access code never appears in a snapshot', async () => {
    const { d, snaps } = await setup({ gcode_state: 'IDLE', ipcam: { rtsp_url: RTSP } });
    await until(() => d.snapshot().capabilities.cameras.length === 1, 'camera');
    expect(JSON.stringify([...snaps, d.snapshot()])).not.toContain(ACCESS_CODE);
  });
});

describe('BambuDriver reconnect', () => {
  it('does not show the pre-disconnect print state as online after a reconnect', async () => {
    const { f, d, snaps } = await setup({ gcode_state: 'RUNNING' });
    await until(() => d.snapshot().state === 'printing', 'printing');
    f.dropClients();
    await until(() => d.snapshot().state === 'offline', 'offline');
    f.setState({ gcode_state: 'IDLE' });
    const from = snaps.length;
    await advance(1_500, 100); // reconnected; the pushall waits for the 3 s window
    await waitConnected(f, 2);
    expect(d.snapshot().state).toBe('offline');
    await advance(2_000, 100);
    await until(() => d.snapshot().state === 'idle', 'idle after reconnect');
    expect(f.connections).toBe(2);
    expect(snaps.slice(from).filter((s) => s.state === 'printing')).toEqual([]);
  });

  it('a gcode_state-only delta before the pushall reply does not bring the driver online', async () => {
    const { f, d } = await setup({ gcode_state: 'RUNNING' }, { fake: { answerPushall: false }, waitOnline: false });
    await until(() => f.connections === 1, 'connected');
    f.setState({ gcode_state: 'PAUSE' });
    await tick(100);
    expect(d.snapshot().state).toBe('offline');
    await expect(d.command({ kind: 'resume' })).rejects.toBeInstanceOf(UnsupportedCommandError);
  });

  it('resets the backoff only after a report: accept-then-drop keeps backing off', async () => {
    const { f, d } = await setup({ gcode_state: 'RUNNING' }, { fake: { answerPushall: false }, waitOnline: false });
    // No report ever arrives (pushall unanswered), so the printer never counts as reporting.
    await until(() => f.connections === 1, 'connected');
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      const before = f.connections;
      f.dropClients();
      let waited = 0;
      while (f.connections === before && waited < 40_000) {
        await advance(200, 100);
        waited += 200;
      }
      waits.push(waited);
    }
    // 1 s, 2 s, 4 s (each ± 20 %): the counter was never reset by a bare CONNACK.
    expect(waits[0]).toBeLessThanOrEqual(1_400);
    expect(waits[1]).toBeGreaterThanOrEqual(1_600);
    expect(waits[2]).toBeGreaterThanOrEqual(3_200);
    void d;
  }, 30_000);
});
