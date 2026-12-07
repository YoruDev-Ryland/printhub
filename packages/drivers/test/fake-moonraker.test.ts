import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { FakeMoonraker } from './support/index.js';

let fake: FakeMoonraker | undefined;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await fake?.stop();
  fake = undefined;
});

interface Msg { id?: number; method?: string; params?: unknown; result?: any; error?: { code: number; message: string } }

async function connect(f: FakeMoonraker, headers?: Record<string, string>) {
  const ws = new WebSocket(`ws://127.0.0.1:${f.port}/websocket`, { headers });
  sockets.push(ws);
  const inbox: Msg[] = [];
  const waiters: (() => void)[] = [];
  ws.on('message', (d) => {
    inbox.push(JSON.parse(d.toString()) as Msg);
    waiters.splice(0).forEach((w) => w());
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  let nextId = 1;
  const next = async (pred: (m: Msg) => boolean): Promise<Msg> => {
    for (;;) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0]!;
      await new Promise<void>((r) => waiters.push(r));
    }
  };
  const call = async (method: string, params?: unknown): Promise<Msg> => {
    const id = nextId++;
    ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
    return next((m) => m.id === id);
  };
  return { ws, call, next, inbox };
}

describe('FakeMoonraker', () => {
  it('pushes notify_status_update diffs to a subscriber', async () => {
    fake = await FakeMoonraker.start();
    const c = await connect(fake);
    const sub = await c.call('printer.objects.subscribe', { objects: { print_stats: null } });
    expect(sub.result.status.print_stats.state).toBe('standby');
    expect(typeof sub.result.eventtime).toBe('number');
    fake.setStatus({ print_stats: { state: 'printing' }, heater_bed: { target: 60 } });
    const n = await c.next((m) => m.method === 'notify_status_update');
    const [status, t] = n.params as [Record<string, unknown>, number];
    expect(status).toEqual({ print_stats: { state: 'printing' } }); // heater_bed not subscribed
    expect(typeof t).toBe('number');
  });

  it('like Moonraker, accepts the upgrade without a valid key but answers requests with -32602 Unauthorized', async () => {
    fake = await FakeMoonraker.start({ apiKey: 'secret' });
    const bad = await connect(fake, { 'X-Api-Key': 'nope' });
    expect((await bad.call('server.info')).error).toEqual({ code: -32602, message: 'Unauthorized' });
    const none = await connect(fake);
    expect((await none.call('printer.objects.list')).error).toEqual({ code: -32602, message: 'Unauthorized' });
    const c = await connect(fake, { 'X-Api-Key': 'secret' });
    expect((await c.call('server.info')).result.klippy_state).toBe('ready');
    expect(fake.connectionCount).toBe(3);
  });

  it('rejectUnauthorizedUpgrade simulates a proxy that refuses the upgrade with 401', async () => {
    fake = await FakeMoonraker.start({ apiKey: 'secret', rejectUnauthorizedUpgrade: true });
    await expect(connect(fake, { 'X-Api-Key': 'nope' })).rejects.toThrow(/401/);
    await expect(connect(fake)).rejects.toThrow(/401/);
    const c = await connect(fake, { 'X-Api-Key': 'secret' });
    expect((await c.call('server.info')).result.klippy_state).toBe('ready');
  });

  it('klippy_connected and object/print requests follow the Klippy state', async () => {
    fake = await FakeMoonraker.start();
    const c = await connect(fake);
    const info = async () => (await c.call('server.info')).result as { klippy_connected: boolean; klippy_state: string };
    expect(await info()).toMatchObject({ klippy_connected: true, klippy_state: 'ready' });
    for (const state of ['startup', 'error'] as const) {
      fake.setKlippy(state);
      expect(await info()).toMatchObject({ klippy_connected: false, klippy_state: state });
      for (const m of ['printer.objects.list', 'printer.objects.query', 'printer.objects.subscribe', 'printer.print.pause', 'printer.gcode.script']) {
        expect((await c.call(m, { objects: { print_stats: null }, script: 'M117' })).error, m).toEqual({ code: 503, message: 'Klippy Host not connected' });
      }
    }
    fake.setKlippy('shutdown', 'MCU lost');
    expect(await info()).toMatchObject({ klippy_connected: true, klippy_state: 'shutdown' });
    // Klipper's API server keeps answering status queries in shutdown, but refuses print commands with the shutdown reason.
    expect((await c.call('printer.objects.query', { objects: { print_stats: ['state'] } })).result.status.print_stats.state).toBe('standby');
    expect((await c.call('printer.print.resume')).error).toEqual({ code: 400, message: 'MCU lost' });
    fake.setKlippy('ready');
    fake.setStatus({ print_stats: { state: 'printing' } });
    expect((await c.call('printer.print.pause')).result).toBe('ok');
  });

  it('answers info, objects, config, metadata and webcams', async () => {
    const cam = { name: 'cam', uid: 'u1', service: 'mjpegstreamer', stream_url: '/s', snapshot_url: '/p', enabled: true };
    fake = await FakeMoonraker.start({ webcams: [cam] });
    fake.setFileMetadata('a.gcode', { estimated_time: 60 });
    const c = await connect(fake);
    expect((await c.call('printer.info')).result.state).toBe('ready');
    const list = (await c.call('printer.objects.list')).result.objects as string[];
    expect(list).toEqual(expect.arrayContaining(['extruder', 'extruder3', 'heater_bed', 'temperature_sensor chamber', 'output_pin caselight']));
    const q = await c.call('printer.objects.query', { objects: { configfile: ['settings'] } });
    expect(q.result.status.configfile.settings.extruder2.nozzle_diameter).toBe(0.4);
    expect((await c.call('server.files.metadata', { filename: 'a.gcode' })).result).toMatchObject({ filename: 'a.gcode', estimated_time: 60 });
    expect((await c.call('server.files.metadata', { filename: 'zzz' })).error?.code).toBe(-32601); // Moonraker maps 404 to -32601
    expect((await c.call('server.webcams.list')).result.webcams).toEqual([cam]);
  });

  it('print control, gcode and emergency stop change status; unknown methods give -32601', async () => {
    fake = await FakeMoonraker.start();
    const c = await connect(fake);
    // Like Klipper, pause/resume/cancel refuse a print that is not in the matching state.
    expect((await c.call('printer.print.pause')).error?.code).toBe(400);
    expect((await c.call('printer.print.resume')).error?.code).toBe(400);
    expect((await c.call('printer.print.cancel')).error?.code).toBe(400);
    fake.setStatus({ print_stats: { state: 'printing' } });
    await c.call('printer.print.pause');
    const q = async () => (await c.call('printer.objects.query', { objects: { print_stats: ['state'], fan: null, gcode_move: ['speed_factor'], 'output_pin caselight': null, extruder1: ['target'] } })).result.status;
    expect((await q()).print_stats.state).toBe('paused');
    await c.call('printer.print.resume');
    expect((await q()).print_stats.state).toBe('printing');
    await c.call('printer.gcode.script', { script: 'M106 S128\nM107\nM106 S128\nM220 S150\nSET_PIN PIN=caselight VALUE=1\nSET_HEATER_TEMPERATURE HEATER=extruder1 TARGET=215' });
    const s = await q();
    expect(s.fan.speed).toBeCloseTo(128 / 255);
    expect(s.gcode_move.speed_factor).toBe(1.5);
    expect(s['output_pin caselight'].value).toBe(1);
    expect(s.extruder1.target).toBe(215);
    expect(fake.calls.map((x) => x.method)).toContain('printer.gcode.script');
    expect((await c.call('nope.nothing')).error?.code).toBe(-32601);
    await c.call('printer.print.cancel');
    expect((await q()).print_stats.state).toBe('cancelled');
    await c.call('printer.emergency_stop');
    expect((await c.call('server.info')).result.klippy_state).toBe('shutdown');
  });

  it('setKlippy notifies, dropConnections closes, setUnresponsive stays silent', async () => {
    fake = await FakeMoonraker.start();
    const c = await connect(fake);
    fake.setKlippy('shutdown', 'MCU lost');
    await c.next((m) => m.method === 'notify_klippy_shutdown');
    fake.setKlippy('ready');
    await c.next((m) => m.method === 'notify_klippy_ready');
    fake.setUnresponsive(true);
    c.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'server.info', id: 99 }));
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.calls.filter((x) => x.method === 'server.info')).toHaveLength(1);
    expect(c.inbox.some((m) => m.id === 99)).toBe(false); // recorded, never answered
    const closed = new Promise<void>((r) => c.ws.once('close', () => r()));
    fake.dropConnections();
    await closed;
  });
});
