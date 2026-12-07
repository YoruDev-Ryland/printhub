import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionOptions } from 'node:tls';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import { decodePackedTemp } from '../src/bambu/report.js';
import { FakeBambu, type FakeBambuOptions } from './support/index.js';

let fake: FakeBambu | undefined;
const clients: MqttClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.endAsync(true);
  await fake?.stop();
  fake = undefined;
});

type ClientOpts = IClientOptions & ConnectionOptions;
type Msg = Record<string, any>;
const SERIAL: Record<string, string> = { H2C: '31B00000000001', P2S: '22E00000000001' };

async function start(opts: FakeBambuOptions): Promise<FakeBambu> {
  fake = await FakeBambu.start(opts);
  return fake;
}

async function connect(f: FakeBambu, over: Partial<ClientOpts> = {}, model: 'H2C' | 'P2S' = 'H2C') {
  const serial = SERIAL[model]!;
  const c = mqtt.connect({
    host: '127.0.0.1',
    port: f.port,
    protocol: 'mqtts',
    username: 'bblp',
    password: '12345678',
    ca: f.caPem,
    servername: serial,
    checkServerIdentity: () => undefined,
    reconnectPeriod: 0,
    ...over,
  } as ClientOpts);
  clients.push(c);
  const inbox: Msg[] = [];
  const waiters: (() => void)[] = [];
  c.on('message', (_t, payload) => {
    inbox.push(JSON.parse(payload.toString()) as Msg);
    waiters.splice(0).forEach((w) => w());
  });
  await new Promise<void>((resolve, reject) => {
    c.once('connect', () => resolve());
    c.once('error', reject);
  });
  await c.subscribeAsync(`device/${serial}/report`);
  const next = async (pred: (m: Msg) => boolean, ms = 3000): Promise<Msg> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0]!;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timeout waiting for message');
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, left);
      });
    }
  };
  const send = (body: Msg): Promise<unknown> => c.publishAsync(`device/${serial}/request`, JSON.stringify(body));
  return { c, inbox, next, send };
}

describe('FakeBambu', () => {
  it('wrong access code is refused', async () => {
    const f = await start({ model: 'H2C' });
    await expect(connect(f, { password: 'nope' })).rejects.toMatchObject({ code: 5 });
    await expect(connect(f, { username: 'someone' })).rejects.toMatchObject({ code: 5 });
    expect(f.connections).toBe(0);
    const ok = await connect(f);
    expect(ok.c.connected).toBe(true);
    expect(f.connections).toBe(1);
  });

  it('pushall returns the full fixture', async () => {
    const f = await start({ model: 'P2S' });
    const { next, send } = await connect(f, {}, 'P2S');
    await send({ pushing: { sequence_id: '0', command: 'pushall' } });
    const m = await next((x) => x.print?.msg === 0);
    expect(m.print.command).toBe('push_status');
    expect(m.print.gcode_state).toBe('RUNNING');
    expect(m.print.device.extruder.info).toHaveLength(1);
    expect(f.received.at(-1)).toMatchObject({ topic: 'device/22E00000000001/request' });
  });

  it('answers get_version with the fixture', async () => {
    const f = await start({ model: 'H2C' });
    const { next, send } = await connect(f);
    await send({ info: { sequence_id: '7', command: 'get_version' } });
    const m = await next((x) => x.info?.command === 'get_version');
    expect(m.info.module.find((x: Msg) => x.name === 'ota').product_name).toBe('Bambu Lab H2C');
  });

  it('pause sets PAUSE and replies success', async () => {
    const f = await start({ model: 'P2S' });
    const { next, send } = await connect(f, {}, 'P2S');
    await send({ print: { sequence_id: '12', command: 'pause', param: '' } });
    const reply = await next((x) => x.print?.command === 'pause');
    expect(reply.print).toMatchObject({ sequence_id: '12', result: 'success' });
    expect((await next((x) => x.print?.gcode_state !== undefined)).print.gcode_state).toBe('PAUSE');
    await send({ print: { sequence_id: '13', command: 'resume', param: '' } });
    expect((await next((x) => x.print?.gcode_state === 'RUNNING')).print.gcode_state).toBe('RUNNING');
  });

  it('applies temperature, fan, speed and light commands', async () => {
    const f = await start({ model: 'H2C' });
    const { next, send } = await connect(f);
    await send({ print: { sequence_id: '1', command: 'gcode_line', param: 'M140 S60\n' } });
    expect((await next((x) => x.print?.bed_target_temper === 60)).print.bed_target_temper).toBe(60);
    await send({ print: { sequence_id: '2', command: 'set_nozzle_temp', extruder_index: 1, target_temp: 220 } });
    const d = await next((x) => x.print?.device?.extruder?.info !== undefined);
    const e1 = d.print.device.extruder.info.find((e: Msg) => e.id === 1);
    expect(decodePackedTemp(e1.temp)).toMatchObject({ target: 220 });
    await send({ print: { sequence_id: '3', command: 'print_speed', param: '3' } });
    expect((await next((x) => x.print?.spd_lvl === 3)).print.spd_lvl).toBe(3);
    await send({ system: { sequence_id: '4', command: 'ledctrl', led_node: 'chamber_light', led_mode: 'on' } });
    const l = await next((x) => x.print?.lights_report !== undefined);
    expect(l.print.lights_report).toContainEqual({ node: 'chamber_light', mode: 'on' });
  });

  it('with signing required, pause replies failed "mqtt message verify failed" and ledctrl succeeds', async () => {
    const f = await start({ model: 'H2C', signingRequired: true });
    const { next, send } = await connect(f);
    await send({ print: { sequence_id: '5', command: 'pause', param: '' } });
    const r = await next((x) => x.print?.command === 'pause');
    expect(r.print).toMatchObject({ sequence_id: '5', result: 'failed', reason: 'mqtt message verify failed' });
    await send({ system: { sequence_id: '6', command: 'ledctrl', led_node: 'chamber_light', led_mode: 'off' } });
    const ok = await next((x) => x.system?.command === 'ledctrl');
    expect(ok.system).toMatchObject({ sequence_id: '6', result: 'success' });
    await send({ pushing: { sequence_id: '0', command: 'pushall' } });
    const full = await next((x) => x.print?.msg === 0);
    expect((BigInt('0x' + full.print.fun) & 0x20000000n) !== 0n).toBe(true);
  });

  it('without signing the reported fun has bit 0x20000000 cleared', async () => {
    const f = await start({ model: 'H2C' });
    const { next, send } = await connect(f);
    await send({ pushing: { sequence_id: '0', command: 'pushall' } });
    const full = await next((x) => x.print?.msg === 0);
    expect((BigInt('0x' + full.print.fun) & 0x20000000n) !== 0n).toBe(false);
  });

  it('silent mode never replies', async () => {
    const f = await start({ model: 'H2C', replyToCommands: 'silent' });
    const { next, send } = await connect(f);
    await send({ print: { sequence_id: '9', command: 'pause', param: '' } });
    await expect(next((x) => x.print?.command === 'pause', 400)).rejects.toThrow('timeout');
    expect(f.received).toHaveLength(1);
  });

  it('publishes a delta every second while printing, and silence() stops it', async () => {
    const f = await start({ model: 'P2S' });
    const { next } = await connect(f, {}, 'P2S');
    const d = await next((x) => x.print?.mc_percent !== undefined, 2500);
    expect(d.print).toHaveProperty('mc_remaining_time');
    expect(d.print.device.extruder.info[0]).toHaveProperty('temp');
    f.silence();
    await expect(next((x) => x.print !== undefined, 1500)).rejects.toThrow('timeout');
  }, 10_000);

  it('setState merges and pushes a delta; dropClients closes sockets', async () => {
    const f = await start({ model: 'H2C' });
    const a = await connect(f);
    f.setState({ mc_percent: 42 });
    expect((await a.next((x) => x.print?.mc_percent === 42)).print.mc_percent).toBe(42);
    const closed = new Promise<void>((r) => a.c.once('close', () => r()));
    f.dropClients();
    await closed;
  });

  it('refuses a TLS 1.3-only client', async () => {
    const f = await start({ model: 'P2S' });
    await expect(connect(f, { minVersion: 'TLSv1.3' }, 'P2S')).rejects.toBeDefined();
    expect(f.connections).toBe(0);
  });

  it('serves a certificate whose CN is the model serial, even if serial is overridden', async () => {
    const f = await start({ model: 'H2C', serial: 'OTHER000000001' });
    const strict = mqtt.connect({
      host: '127.0.0.1', port: f.port, protocol: 'mqtts', username: 'bblp', password: '12345678',
      ca: f.caPem, reconnectPeriod: 0,
      checkServerIdentity: (_h: string, cert: { subject: { CN: string } }) => {
        expect(cert.subject.CN).toBe('31B00000000001');
        return undefined;
      },
    } as ClientOpts);
    clients.push(strict);
    await new Promise<void>((res, rej) => { strict.once('connect', () => res()); strict.once('error', rej); });
  });
});
