import type { Fan, FilamentSlot, JobProgress, PrinterError, PrinterSnapshot, Temp, Tool } from '@printhub/shared';
import { offlineSnapshot } from '../driver.js';

/** Everything the driver knows about a Klipper printer, as plain data. toSnapshot() turns it into a PrinterSnapshot. */
export interface KlipperView {
  klippy: { state: string; message: string | null };
  status: Record<string, Record<string, unknown>>;
  extruders: string[]; // ['extruder','extruder1',...]
  nozzleDiameters: (number | null)[];
  fileMeta: { estimatedTimeS: number | null; layerCount: number | null; gramsPerMm?: number | null } | null;
  chamberObject: string | null;
  lightPin: string | null;
  bedClear: boolean;
  /** The operator confirmed the finished print's bed is clear: show `idle` instead of `finished` until the next print. */
  finishAcknowledged: boolean;
  firmware: string | null;
  latencyMs: number | null;
}

const KLIPPY_ACTION = 'Restart the firmware from Fluidd or Mainsail';
/** Grams in a millimetre of 1.75 mm filament at 1.25 g/cm³ (between PLA and PETG): used when the file doesn't say. */
export const TYPICAL_GRAMS_PER_MM = 0.003;
const JOB_STATES = new Set(['printing', 'paused', 'complete', 'error']);

/** A finite number, or null for Klipper's "unknown" sentinels (-1, null, missing, NaN). */
export function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v !== -1 ? v : null;
}
const int = (v: unknown): number | null => {
  const n = num(v);
  return n === null || n < 0 ? null : Math.round(n);
};
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const round1 = (n: number): number => Math.round(n * 10) / 10;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function temp(obj: Record<string, unknown> | undefined, hasTarget = true): Temp {
  return { current: round1(num(obj?.temperature) ?? 0), target: hasTarget ? num(obj?.target) : null };
}

function job(v: KlipperView): JobProgress | null {
  const ps = v.status.print_stats ?? {};
  const fileName = str(ps.filename) ?? '';
  if (!fileName || !JOB_STATES.has(String(ps.state))) return null;
  const progress = clamp(num(v.status.virtual_sdcard?.progress) ?? 0, 0, 1);
  const elapsedS = Math.max(0, num(ps.print_duration) ?? 0);
  const info = (ps.info ?? {}) as Record<string, unknown>;
  const pos = v.status.gcode_move?.gcode_position;
  const usedMm = num(ps.filament_used);
  const remainingS = progress > 0.01 ? Math.max(0, Math.round(elapsedS / progress - elapsedS)) : (v.fileMeta?.estimatedTimeS ?? null);
  return {
    fileName,
    progressPct: round1(progress * 100),
    layer: int(info.current_layer),
    totalLayers: int(info.total_layer) ?? v.fileMeta?.layerCount ?? null,
    zMm: Array.isArray(pos) ? num(pos[2]) : null,
    elapsedS: Math.round(elapsedS),
    remainingS,
    filamentUsedG: usedMm === null ? null : round1(usedMm * (v.fileMeta?.gramsPerMm ?? TYPICAL_GRAMS_PER_MM)),
  };
}

function fans(status: KlipperView['status']): Fan[] {
  const pct = (o: Record<string, unknown> | undefined): number => Math.round(clamp((num(o?.speed) ?? 0) * 100, 0, 100));
  const out: Fan[] = [];
  if (status.fan) out.push({ id: 'part', label: 'Part cooling', pct: pct(status.fan) });
  for (const [name, obj] of Object.entries(status)) {
    if (!name.startsWith('fan_generic ')) continue;
    const id = name.slice('fan_generic '.length);
    out.push({ id, label: id, pct: pct(obj) });
  }
  return out;
}

export function toSnapshot(printerId: string, v: KlipperView, cameras: { id: string; label: string }[]): PrinterSnapshot {
  const info = { firmware: v.firmware, latencyMs: v.latencyMs === null ? null : Math.max(0, Math.round(v.latencyMs)), model: null };
  const klippy = v.klippy.state;
  if (klippy !== 'ready' && klippy !== 'shutdown' && klippy !== 'error') {
    return { ...offlineSnapshot(printerId), info }; // startup / disconnected: Klipper isn't there to report anything
  }

  const s = v.status;
  const ps = s.print_stats ?? {};
  const activeExtruder = str(s.toolhead?.extruder);
  const tools: Tool[] = v.extruders.map((name, i) => {
    const d = v.nozzleDiameters[i];
    return {
      index: i,
      label: `T${i}`,
      nozzleDiameterMm: typeof d === 'number' && d > 0 ? d : null,
      temp: temp(s[name]),
      active: activeExtruder === name,
      slotId: `tool-${i}`,
    };
  });
  const slots: FilamentSlot[] = tools.map((t) => ({
    id: `tool-${t.index}`,
    source: { kind: 'toolhead', unit: t.index },
    material: null,
    colorHex: null,
    remainingPct: null,
    brand: null,
    feedsTool: t.index,
    active: t.active,
  }));

  let state: PrinterSnapshot['state'];
  let error: PrinterError | null = null;
  if (klippy !== 'ready') {
    state = 'error';
    error = { code: `KLIPPY_${klippy.toUpperCase()}`, message: v.klippy.message || `Klipper ${klippy}`, action: KLIPPY_ACTION };
  } else {
    switch (ps.state) {
      case 'printing':
        state = 'printing';
        break;
      case 'paused':
        state = 'paused';
        break;
      case 'complete':
        state = v.finishAcknowledged ? 'idle' : 'finished';
        break;
      case 'error':
        state = 'error';
        error = { code: 'PRINT_ERROR', message: str(ps.message) || 'Print error', action: null };
        break;
      default: // standby, cancelled, or missing
        state = 'idle';
    }
  }

  const ready = klippy === 'ready';
  const lightObj = v.lightPin ? s[`output_pin ${v.lightPin}`] : undefined;
  const lightValue = num(lightObj?.value);
  const speedFactor = num(s.gcode_move?.speed_factor);
  const chamberObj = v.chamberObject ? s[v.chamberObject] : undefined;

  return {
    printerId,
    state,
    bedClear: v.bedClear,
    tools,
    slots,
    filamentUnits: [],
    hotends: [],
    bed: s.heater_bed ? temp(s.heater_bed) : null,
    chamber: chamberObj ? temp(chamberObj, v.chamberObject!.startsWith('heater_generic ')) : null,
    job: state === 'idle' ? null : job(v),
    error,
    fans: fans(s),
    speedFactorPct: speedFactor === null ? null : Math.round(speedFactor * 100),
    light: v.lightPin && lightValue !== null ? lightValue > 0 : null,
    info,
    capabilities: {
      cameras,
      cameraHint: null,
      chamberTemp: v.chamberObject !== null,
      light: v.lightPin !== null,
      speedProfiles: false,
      commands: {
        pauseResume: ready,
        cancel: ready,
        estop: ready,
        setTemps: ready,
        upload: ready,
        start: ready,
        setFan: ready && s.fan !== undefined,
        setSpeed: ready,
        setLight: ready && v.lightPin !== null,
      },
      readOnlyReason: null,
    },
    updatedAt: new Date().toISOString(),
  };
}
