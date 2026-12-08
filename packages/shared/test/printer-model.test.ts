import { describe, expect, it } from 'vitest';
import { PrinterSnapshotSchema, type PrinterSnapshot } from '../src/index.js';

const temp = (c: number, t: number | null = null) => ({ current: c, target: t });
const caps = {
  cameras: [{ id: 'main', label: 'Chamber' }],
  cameraHint: null,
  chamberTemp: true,
  light: true,
  speedProfiles: true,
  commands: { pauseResume: true, cancel: true, estop: true, setTemps: true, upload: true, start: true, setFan: true, setSpeed: true, setLight: true },
  readOnlyReason: null,
};
const base = {
  state: 'idle' as const,
  bedClear: true,
  bed: temp(24),
  chamber: null,
  job: null,
  error: null,
  capabilities: caps,
  fans: [{ id: 'part', label: 'Part', pct: 40 }],
  speedFactorPct: 100,
  light: true,
  filamentUnits: [],
  hotends: [],
  info: { firmware: 'v1', latencyMs: 12, model: null },
  updatedAt: '2026-12-04T10:00:00.000Z',
};

function klipper4(): PrinterSnapshot {
  return {
    ...base,
    printerId: 'p-klipper',
    tools: [0, 1, 2, 3].map((i) => ({
      index: i, label: `T${i}`, nozzleDiameterMm: 0.4, temp: temp(25), active: i === 0, slotId: `tool-${i}`,
    })),
    slots: [0, 1, 2, 3].map((i) => ({
      id: `tool-${i}`, source: { kind: 'toolhead' as const, unit: i }, material: 'PLA',
      colorHex: '#ff9000', remainingPct: null, brand: null, feedsTool: i, active: i === 0,
    })),
  };
}

function h2c(): PrinterSnapshot {
  const slots = [0, 1].flatMap((unit) =>
    [0, 1, 2, 3].map((n) => ({
      id: `ams-${unit}-${n}`, source: { kind: 'ams' as const, unit }, material: 'PETG',
      colorHex: '#1A2B3C', remainingPct: 80, brand: null, feedsTool: unit, active: unit === 0 && n === 0,
    })),
  );
  return {
    ...base,
    printerId: 'p-h2c',
    state: 'printing',
    bedClear: false,
    chamber: temp(35, 40),
    tools: [0, 1].map((i) => ({
      index: i, label: i === 0 ? 'Right' : 'Left', nozzleDiameterMm: 0.4, temp: temp(220, 220), active: i === 0, slotId: `ams-${i}-0`,
    })),
    slots,
    job: { fileName: 'benchy.3mf', progressPct: 42.5, layer: 100, totalLayers: 240, zMm: 20, elapsedS: 1800, remainingS: 2400, filamentUsedG: 12.3 },
  };
}

describe('PrinterSnapshotSchema', () => {
  it('accepts a 4-tool Klipper snapshot', () => {
    expect(PrinterSnapshotSchema.parse(klipper4()).tools).toHaveLength(4);
  });
  it('accepts a 2-AMS (8 slot) snapshot', () => {
    const s = PrinterSnapshotSchema.parse(h2c());
    expect(s.slots).toHaveLength(8);
    expect(new Set(s.slots.map((x) => x.source.unit))).toEqual(new Set([0, 1]));
  });
  it('accepts a single-nozzle 1-AMS snapshot with read-only reason', () => {
    const s = h2c();
    s.tools = [s.tools[0]!];
    s.slots = s.slots.slice(0, 4);
    s.capabilities = { ...caps, readOnlyReason: 'Needs Bambu Developer Mode' };
    expect(PrinterSnapshotSchema.parse(s).slots).toHaveLength(4);
  });
  it('accepts a job with unknown elapsed time (null)', () => {
    const s = h2c();
    s.job!.elapsedS = null;
    expect(PrinterSnapshotSchema.parse(s).job!.elapsedS).toBeNull();
  });
  it('rejects progressPct outside 0..100', () => {
    for (const p of [-1, 100.5]) {
      const s = h2c();
      s.job!.progressPct = p;
      expect(PrinterSnapshotSchema.safeParse(s).success).toBe(false);
    }
  });
  it('rejects malformed colorHex', () => {
    for (const c of ['ff9000', '#fff', '#gggggg']) {
      const s = klipper4();
      s.slots[0]!.colorHex = c;
      expect(PrinterSnapshotSchema.safeParse(s).success).toBe(false);
    }
  });
  it('rejects a tool slotId that references no slot', () => {
    const s = klipper4();
    s.tools[1]!.slotId = 'nope';
    const r = PrinterSnapshotSchema.safeParse(s);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]!.path).toEqual(['tools', 1, 'slotId']);
  });
  it('rejects a fan pct above 100', () => {
    const s = klipper4();
    s.fans[0]!.pct = 101;
    expect(PrinterSnapshotSchema.safeParse(s).success).toBe(false);
  });
  it('rejects an invalid state', () => {
    expect(PrinterSnapshotSchema.safeParse({ ...klipper4(), state: 'melting' }).success).toBe(false);
  });
});
