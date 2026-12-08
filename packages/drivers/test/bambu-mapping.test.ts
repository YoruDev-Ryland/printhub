import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PrinterSnapshotSchema, type PrinterSnapshot } from '@printhub/shared';
import { toSnapshot, SPEED_LEVELS, type BambuView } from '../src/bambu/mapping.js';
import { formatHms, formatPrintError, hmsLookup } from '../src/bambu/hms.js';
import type { BambuPrint } from '../src/bambu/report.js';

const load = (name: string): BambuPrint =>
  (JSON.parse(readFileSync(new URL(`./fixtures/bambu/${name}-pushall.json`, import.meta.url), 'utf8')) as { print: BambuPrint }).print;
const H2C_SERIAL = '31B00000000001';
const P2S_SERIAL = '22E00000000001';
const ACCESS_CODE = '12345678';

function view(model: 'H2C' | 'P2S', over: Partial<BambuView> = {}, print: Record<string, unknown> = {}): BambuView {
  return {
    print: { ...load(model.toLowerCase()), ...print },
    model,
    productName: null,
    serialPrefix: model === 'H2C' ? '31B' : '22E',
    firmware: `${model} 01.02.03.00`,
    lastActive: 0,
    link: 'online',
    signingRequired: false,
    bedClear: false,
    finishAcknowledged: false,
    latencyMs: 12,
    ...over,
  };
}
function snap(model: 'H2C' | 'P2S', over: Partial<BambuView> = {}, print: Record<string, unknown> = {}): PrinterSnapshot {
  const s = toSnapshot('p1', view(model, over, print));
  PrinterSnapshotSchema.parse(s);
  const json = JSON.stringify(s);
  expect(json).not.toContain(H2C_SERIAL);
  expect(json).not.toContain(P2S_SERIAL);
  expect(json).not.toContain(ACCESS_CODE);
  return s;
}

describe('hms', () => {
  it('formats codes', () => {
    expect(formatHms(0x03000100, 0x00010007)).toBe('0300_0100_0001_0007');
    expect(formatPrintError(117473286)).toBe('0700_8006');
  });
  it('looks up generic and per-model text, without actions', () => {
    const generic = hmsLookup('0300_0100_0001_0001', '31B');
    expect(generic?.message).toMatch(/heatbed/i);
    expect(generic?.action).toBeNull();
    expect(hmsLookup('0300_8042', '22E')?.message).toBe('Task paused because the door is open.');
    expect(hmsLookup('0300_8042', '31B')?.message).toBe('Task paused because the door or top cover is open.');
    expect(hmsLookup('FFFF_FFFF_FFFF_FFFF', '31B')).toBeNull();
  });
});

describe('toSnapshot', () => {
  it('reports info.model: Bambu Lab H2C / P2S, else the product name, else null', () => {
    expect(snap('H2C').info.model).toBe('Bambu Lab H2C');
    expect(snap('P2S').info.model).toBe('Bambu Lab P2S');
    expect(toSnapshot('p1', { ...view('H2C'), model: 'other', productName: 'X1 Carbon' }).info.model).toBe('X1 Carbon');
    expect(toSnapshot('p1', { ...view('H2C'), model: 'other', productName: null }).info.model).toBeNull();
  });

  it('H2C: two tools labelled Right/Left with decoded temps and the active one marked', () => {
    const s = snap('H2C');
    expect(s.tools.map((t) => [t.index, t.label, t.temp, t.nozzleDiameterMm, t.active])).toEqual([
      [0, 'Right', { current: 44, target: null }, 0.4, true],
      [1, 'Left', { current: 40, target: null }, 0.4, false],
    ]);
    expect(s.tools[0]?.slotId).toBeNull(); // snow 0xFFFF
    expect(s.tools[1]?.slotId).toBe('ext-1'); // snow 0xFEFF
    expect(s.bed).toEqual({ current: 53, target: null });
    expect(s.chamber).toEqual({ current: 35, target: null });
    expect(s.speedFactorPct).toBe(100);
    expect(s.info).toEqual({ firmware: 'H2C 01.02.03.00', latencyMs: 12, model: 'Bambu Lab H2C' });
  });

  it('H2C: slots grouped by AMS unit with feedsTool from info bits, plus ext-0 and ext-1', () => {
    const s = snap('H2C');
    expect(s.slots.map((x) => x.id)).toEqual([
      'ams0-0', 'ams0-1', 'ams0-2', 'ams0-3', 'ams1-0', 'ams1-1', 'ams1-2', 'ams1-3', 'ext-0', 'ext-1',
    ]);
    const byId = new Map(s.slots.map((x) => [x.id, x]));
    expect(byId.get('ams0-0')).toMatchObject({ source: { kind: 'ams', unit: 0 }, feedsTool: 0, material: null }); // info 0x1023
    expect(byId.get('ams1-0')).toMatchObject({ source: { kind: 'ams', unit: 1 }, feedsTool: 1, material: 'PLA', colorHex: '#ffffff', remainingPct: 60 }); // info 0x1123
    expect(byId.get('ext-0')).toMatchObject({ source: { kind: 'external', unit: 0 }, feedsTool: 0 });
    expect(byId.get('ext-1')).toMatchObject({ source: { kind: 'external', unit: 1 }, feedsTool: 1, active: true });
  });

  it('P2S: one tool labelled Nozzle, one AMS, ext-0 only', () => {
    const s = snap('P2S');
    expect(s.tools).toHaveLength(1);
    expect(s.tools[0]).toMatchObject({ label: 'Nozzle', active: true, slotId: 'ams0-3', temp: { current: 254, target: 255 } });
    expect(s.slots.map((x) => x.id)).toEqual(['ams0-0', 'ams0-1', 'ams0-2', 'ams0-3', 'ext-0']);
    expect(s.slots.find((x) => x.id === 'ams0-3')?.active).toBe(true);
    expect(s.bed).toEqual({ current: 70, target: 70 });
    expect(s.light).toBe(true);
    expect(s.capabilities.light).toBe(true);
  });

  it('remain -1 → remainingPct null; empty tray → material null and colorHex null', () => {
    const s = snap('P2S');
    expect(s.slots.find((x) => x.id === 'ams0-2')).toMatchObject({ material: 'PLA', remainingPct: null });
    const empty = snap('P2S', {}, { ams: { ams: [{ id: '0', info: '1003', tray: [{ id: '0', state: 9 }, { id: '1', tray_type: '', tray_color: '00000000', remain: 0 }, { id: '2', tray_type: 'PLA', tray_color: '00000000', remain: 50 }] }] } });
    expect(empty.slots.slice(0, 3)).toEqual([
      expect.objectContaining({ material: null, colorHex: null, remainingPct: null }),
      expect.objectContaining({ material: null, colorHex: null, remainingPct: null }),
      expect.objectContaining({ material: null, colorHex: null, remainingPct: null }),
    ]);
  });

  it('RUNNING → printing with job progress, remainingS = minutes * 60', () => {
    const s = snap('P2S');
    expect(s.state).toBe('printing');
    expect(s.job).toMatchObject({ progressPct: 64, remainingS: 62 * 60, elapsedS: null, zMm: null, filamentUsedG: null });
    expect(s.job?.fileName).not.toBe('');
    expect(s.error).toBeNull();
  });

  it('maps the other gcode states', () => {
    expect(snap('P2S', {}, { gcode_state: 'PAUSE' }).state).toBe('paused');
    expect(snap('P2S', {}, { gcode_state: 'PREPARE' }).state).toBe('printing');
    expect(snap('P2S', {}, { gcode_state: 'IDLE' }).job).toBeNull();
    expect(snap('P2S', {}, { gcode_state: 'WAT' }).state).toBe('idle');
    expect(snap('P2S', {}, { gcode_state: undefined }).state).toBe('idle');
    expect(snap('P2S', {}, { gcode_state: 'FINISH' }).state).toBe('finished');
    expect(snap('P2S', { finishAcknowledged: true }, { gcode_state: 'FINISH' }).state).toBe('idle');
  });

  it('FAILED + 50348044 → idle; FAILED + other print_error → error with ERR_ code', () => {
    const cancelled = snap('P2S', {}, { gcode_state: 'FAILED', print_error: 50348044 });
    expect(cancelled.state).toBe('idle');
    expect(cancelled.error).toBeNull();
    const failed = snap('P2S', {}, { gcode_state: 'FAILED', print_error: 117473286 });
    expect(failed.state).toBe('error');
    expect(failed.error?.code).toBe('ERR_0700_8006');
    expect(failed.error?.message).not.toMatch(/^Printer error/);
    expect(snap('H2C').state).toBe('error'); // fixture: FAILED without a code
  });

  it('hms entry → error with looked-up message', () => {
    const s = snap('P2S', {}, { hms: [{ attr: 0x03000100, code: 0x00010001 }] });
    expect(s.error).toMatchObject({ code: 'HMS_0300_0100_0001_0001', action: null });
    expect(s.error?.message).toMatch(/heatbed/i);
  });

  it('several hms entries → the most severe one (severity = code >> 16: 1 fatal … 4 info)', () => {
    // A common (3) entry first, then a fatal (1) one: the fatal one wins regardless of order.
    const s = snap('P2S', {}, { hms: [{ attr: 0x03000100, code: 0x00030008 }, { attr: 0x03000100, code: 0x00010001 }] });
    expect(s.error?.code).toBe('HMS_0300_0100_0001_0001');
    // Same severity → the first one stays.
    const t = snap('P2S', {}, { hms: [{ attr: 0x03000100, code: 0x0002000f }, { attr: 0x0f0f0f0f, code: 0x00020001 }] });
    expect(t.error?.code).toBe('HMS_0300_0100_0002_000F');
    // An unknown severity ranks below the known ones.
    const u = snap('P2S', {}, { hms: [{ attr: 0x0f0f0f0f, code: 0x0e0e0e0e }, { attr: 0x03000100, code: 0x00040001 }] });
    expect(u.error?.code).toBe('HMS_0300_0100_0004_0001');
  });

  it('unknown hms → "Printer error <code>"', () => {
    const s = snap('P2S', {}, { hms: [{ attr: 0x0f0f0f0f, code: 0x0e0e0e0e }] });
    expect(s.error).toEqual({ code: 'HMS_0F0F_0F0F_0E0E_0E0E', message: 'Printer error 0F0F_0F0F_0E0E_0E0E', action: null });
  });

  it('rtsp_url "disable" → no cameras and the camera hint', () => {
    const s = snap('P2S');
    expect(s.capabilities.cameras).toEqual([]);
    expect(s.capabilities.cameraHint).toBe('Turn on "LAN Only Liveview" on the printer\'s screen to see its camera');
    const on = snap('P2S', {}, { ipcam: { rtsp_url: 'rtsps://192.0.2.1:322/streaming/live/1' } });
    expect(on.capabilities.cameras).toEqual([{ id: 'main', label: 'Camera' }]);
    expect(on.capabilities.cameraHint).toBeNull();
  });

  it('signing required → only setLight, readOnlyReason "Needs Bambu Developer Mode"', () => {
    const s = snap('P2S', { signingRequired: true });
    expect(s.capabilities.readOnlyReason).toBe('Needs Bambu Developer Mode');
    const on = Object.entries(s.capabilities.commands).filter(([, v]) => v).map(([k]) => k);
    expect(on).toEqual(['setLight']);
    const open = snap('P2S').capabilities;
    expect(open.readOnlyReason).toBeNull();
    expect(open.commands).toMatchObject({ pauseResume: true, cancel: true, estop: true, setTemps: true, setFan: true, setSpeed: true, setLight: true, upload: true, start: true });
  });

  it('link auth/tls → offline with the error copy', () => {
    const a = snap('P2S', { link: 'auth' });
    expect(a.state).toBe('offline');
    expect(a.error).toEqual({
      code: 'AUTH',
      message: 'The printer rejected the access code',
      action: "Check the access code on the printer's screen (Settings → LAN Only) and update it in the printer settings",
    });
    expect(snap('P2S', { link: 'tls' }).error).toEqual({
      code: 'TLS',
      message: "The printer's certificate could not be verified",
      action: 'Turn off "Verify certificate" in the printer settings if this printer is on a network you trust',
    });
  });

  it('fans and speed', () => {
    const s = snap('P2S', {}, { cooling_fan_speed: '15', big_fan1_speed: '0', big_fan2_speed: undefined, spd_mag: undefined, spd_lvl: 3 });
    expect(s.fans).toEqual([{ id: 'part', label: 'Part cooling', pct: 100 }, { id: 'aux', label: 'Auxiliary', pct: 0 }]);
    expect(s.speedFactorPct).toBe(SPEED_LEVELS[3]);
    expect(snap('P2S', {}, { cooling_fan_speed: '7' }).fans[0]?.pct).toBe(47);
  });

  it('filament brand from tray_sub_brands; empty or missing → null', () => {
    const s = snap('H2C');
    expect(s.slots.find((x) => x.id === 'ams1-0')?.brand).toBe('PLA Matte');
    expect(s.slots.find((x) => x.id === 'ams1-2')?.brand).toBeNull();
    expect(s.slots.find((x) => x.id === 'ams0-0')?.brand).toBeNull();
  });

  it('AMS units: humidity in percent, level turned round so 1 is dry, temperature', () => {
    expect(snap('H2C').filamentUnits).toEqual([
      { unit: 0, humidityPct: 29, humidityLevel: 5, tempC: 44 },
      { unit: 1, humidityPct: 16, humidityLevel: 1, tempC: 38.4 },
    ]);
  });

  it('AMS units: out-of-range or missing readings → null', () => {
    const ams = { ams: [{ id: '0', humidity: '9', humidity_raw: '0', temp: 'x', tray: [] }, { id: '1', tray: [] }] };
    expect(snap('P2S', {}, { ams }).filamentUnits).toEqual([
      { unit: 0, humidityPct: null, humidityLevel: null, tempC: null },
      { unit: 1, humidityPct: null, humidityLevel: null, tempC: null },
    ]);
  });

  const hotend = (id: number, sn: string, extra: Record<string, unknown> = {}) => ({
    id, sn, type: 'HS01', diameter: 0.4, fila_id: '', color_m: '00000000', tm: 350, wear: 0, stat: 0, ...extra,
  });
  const withNozzles = (exist: number, info: unknown[]) => ({ device: { ...(load('h2c').device as object), nozzle: { exist, info } } });

  it('hotends: mounted ones by tool index, rack ones parked, runtime from p_t, colour from color_m', () => {
    const s = snap('H2C', {}, withNozzles((1 << 0) | (1 << 16) | (1 << 17), [
      hotend(0, 'HA0001', { p_t: 7200, fila_id: 'GFG00', color_m: '688197FF' }),
      hotend(16, 'HA0002', { type: 'HS00', diameter: 0.2, p_t: '90' }),
      hotend(17, 'HA0003'),
    ]));
    expect(s.hotends).toEqual([
      { serial: 'HA0001', mountedOn: 0, typeCode: 'HS01', diameterMm: 0.4, runtimeS: 7200, filamentId: 'GFG00', colorHex: '#688197', raw: { tm: 350, wear: 0, stat: 0 } },
      { serial: 'HA0002', mountedOn: null, typeCode: 'HS00', diameterMm: 0.2, runtimeS: 90, filamentId: null, colorHex: null, raw: { tm: 350, wear: 0, stat: 0 } },
      { serial: 'HA0003', mountedOn: null, typeCode: 'HS01', diameterMm: 0.4, runtimeS: null, filamentId: null, colorHex: null, raw: { tm: 350, wear: 0, stat: 0 } },
    ]);
  });

  it('hotends: positions not in the exist mask, empty or N/A serials are left out', () => {
    const s = snap('H2C', {}, withNozzles((1 << 0) | (1 << 1), [
      hotend(0, 'HA0001'),
      hotend(1, 'N/A'),
      hotend(20, 'HA0009'), // stale: its rack position is empty now
      hotend(16, ''),
    ]));
    expect(s.hotends.map((h) => h.serial)).toEqual(['HA0001']);
  });

  it('hotends: the same serial in two places (a stale rack entry) counts once, as mounted', () => {
    const s = snap('H2C', {}, withNozzles((1 << 1) | (1 << 20), [hotend(20, 'HA0005', { p_t: 100 }), hotend(1, 'HA0005', { p_t: 120 })]));
    expect(s.hotends).toEqual([expect.objectContaining({ serial: 'HA0005', mountedOn: 1, runtimeS: 120 })]);
  });

  it('hotends: no exist mask → every entry with a serial; no nozzle block → none', () => {
    expect(snap('H2C', {}, { device: { nozzle: { info: [hotend(0, 'HA0001'), hotend(16, 'HA0002')] } } }).hotends).toHaveLength(2);
    expect(snap('H2C', {}, { device: {} }).hotends).toEqual([]);
  });

  it('hotends: the fixtures (P2S single hotend, H2C rack) map and validate', () => {
    expect(snap('P2S').hotends).toEqual([expect.objectContaining({ mountedOn: 0, diameterMm: 0.4, typeCode: 'HS01' })]);
    expect(snap('H2C').hotends.length).toBeGreaterThan(0);
  });
});
