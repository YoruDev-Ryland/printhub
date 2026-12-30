import { BED_MESH_MAX_SIDE, MAX_PRINT_OBJECTS, MAX_SENSORS, type BedMesh, type Fan, type FilamentSlot, type JobProgress, type Motion, type PrintObject, type PrinterError, type PrinterSnapshot, type Sensor, type Temp, type Tool } from '@printhub/shared';
import { offlineSnapshot } from '../driver.js';

/** Everything the driver knows about a Klipper printer, as plain data. toSnapshot() turns it into a PrinterSnapshot. */
export interface KlipperView {
  klippy: { state: string; message: string | null };
  status: Record<string, Record<string, unknown>>;
  extruders: string[]; // ['extruder','extruder1',...]
  nozzleDiameters: (number | null)[];
  fileMeta: { estimatedTimeS: number | null; layerCount: number | null; gramsPerMm?: number | null } | null;
  chamberObject: string | null;
  /** The Klipper object of the light: an `output_pin …` or a `led …`. */
  lightObject: string | null;
  /** Names of the printer's visible macros. */
  macros?: string[];
  bedClear: boolean;
  /** The operator confirmed the finished print's bed is clear: show `idle` instead of `finished` until the next print. */
  finishAcknowledged: boolean;
  firmware: string | null;
  latencyMs: number | null;
}

/** The Klipper object only Snapmaker's firmware has: the filament in each toolhead and the settings of the next print. */
export const SNAPMAKER_FILAMENT_OBJECT = 'print_task_config';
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

const SENSOR_PREFIXES = ['temperature_sensor ', 'temperature_fan '];

function sensors(status: KlipperView['status'], chamberObject: string | null): Sensor[] {
  const out: Sensor[] = [];
  for (const [name, obj] of Object.entries(status)) {
    const prefix = SENSOR_PREFIXES.find((p) => name.startsWith(p));
    const tempC = num(obj.temperature);
    if (!prefix || name === chamberObject || tempC === null) continue;
    const id = name.slice(prefix.length);
    if (id.startsWith('_')) continue; // the printer's own internals, hidden on its other screens too
    out.push({ id: id.slice(0, 64), label: id.replace(/_/g, ' ').slice(0, 64), tempC: round1(tempC) });
  }
  return out.slice(0, MAX_SENSORS);
}

const named = (v: unknown): string | null => {
  const s = str(v)?.trim();
  return s && s.toUpperCase() !== 'NONE' ? s : null;
};

/**
 * What a Snapmaker says is loaded in each toolhead (`print_task_config`: read from the spool's tag, or picked on its
 * screen). A toolhead without filament is left empty, although the printer remembers what was in it last.
 */
function snapmakerFilaments(status: KlipperView['status']): Map<number, { material: string | null; colorHex: string | null; brand: string | null }> {
  const out = new Map<number, { material: string | null; colorHex: string | null; brand: string | null }>();
  const cfg = status[SNAPMAKER_FILAMENT_OBJECT];
  if (!cfg || !Array.isArray(cfg.filament_type)) return out;
  const at = (field: unknown, i: number): unknown => (Array.isArray(field) ? field[i] : undefined);
  cfg.filament_type.forEach((type: unknown, i) => {
    const material = named(type)?.slice(0, 32) ?? null;
    if (material === null || at(cfg.filament_exist, i) === false) return;
    const color = HEX.exec(str(at(cfg.filament_color_rgba, i)) ?? '');
    out.set(i, { material, colorHex: color ? `#${color[1]!.toLowerCase()}` : null, brand: named(at(cfg.filament_vendor, i))?.slice(0, 64) ?? null });
  });
  return out;
}

/** Whether the light is on, or null when the printer hasn't said. A `led` is on when any channel of any of its lamps is. */
function lightState(v: KlipperView): boolean | null {
  const obj = v.lightObject ? v.status[v.lightObject] : undefined;
  if (!obj) return null;
  if (v.lightObject!.startsWith('led ')) {
    const lamps = obj.color_data;
    return Array.isArray(lamps) ? lamps.flat().some((c) => (num(c) ?? 0) > 0) : null;
  }
  const value = num(obj.value);
  return value === null ? null : value > 0;
}

/** The corners of a part's outline as [minX, minY, maxX, maxY], or null when the printer gave no usable outline. */
function box(polygon: unknown): PrintObject['box'] {
  if (!Array.isArray(polygon)) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of polygon) {
    const x = Array.isArray(p) ? num(p[0]) : null;
    const y = Array.isArray(p) ? num(p[1]) : null;
    if (x === null || y === null) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return Number.isFinite(minX) && Number.isFinite(minY) ? [round1(minX), round1(minY), round1(maxX), round1(maxY)] : null;
}

/** The parts of the running print as Klipper's exclude_object reports them. */
function printObjects(status: KlipperView['status']): PrintObject[] {
  const eo = status.exclude_object;
  if (!eo || !Array.isArray(eo.objects)) return [];
  const excluded = new Set(Array.isArray(eo.excluded_objects) ? eo.excluded_objects.map(String) : []);
  const current = str(eo.current_object);
  const out: PrintObject[] = [];
  for (const o of eo.objects as unknown[]) {
    const name = typeof o === 'object' && o !== null ? str((o as Record<string, unknown>).name) : null;
    if (!name || name.length > 128) continue;
    out.push({ name, excluded: excluded.has(name), current: current === name, box: box((o as Record<string, unknown>).polygon) });
  }
  return out.slice(0, MAX_PRINT_OBJECTS);
}

const HEX = /^#?([0-9a-f]{6})(?:[0-9a-f]{2})?$/i;

/**
 * What the printer's own spool records (AFC lanes) say is loaded on each tool. Only material and colour are taken:
 * their weights are not counted down reliably, so the hub keeps its own count.
 */
function lanesByTool(status: KlipperView['status']): Map<number, { material: string | null; colorHex: string | null }> {
  const out = new Map<number, { material: string | null; colorHex: string | null }>();
  for (const [name, lane] of Object.entries(status)) {
    if (!name.startsWith('AFC_lane ')) continue;
    const mapped = Array.isArray(lane.map) ? lane.map[0] : lane.map;
    const m = /^T(\d+)$/.exec(typeof mapped === 'string' ? mapped : '') ?? /(\d+)$/.exec(name);
    if (!m) continue;
    const color = HEX.exec(str(lane.color) ?? '');
    const material = str(lane.material)?.trim() || null;
    out.set(Number(m[1]), { material: material?.slice(0, 32) ?? null, colorHex: color ? `#${color[1]!.toLowerCase()}` : null });
  }
  return out;
}

function triple(v: unknown): [number, number, number] | null {
  if (!Array.isArray(v) || v.length < 3) return null;
  const [x, y, z] = v.slice(0, 3).map((n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null));
  return x === null || y === null || z === null ? null : [x!, y!, z!];
}

/** Where the toolhead is. The position is left out while a print runs: it would change with every move. */
function motion(status: KlipperView['status'], moving: boolean): Motion | undefined {
  const th = status.toolhead;
  if (!th || th.homed_axes === undefined) return undefined;
  const homed = typeof th.homed_axes === 'string' ? th.homed_axes.toLowerCase() : '';
  return {
    position: moving ? null : triple(th.position),
    homed: { x: homed.includes('x'), y: homed.includes('y'), z: homed.includes('z') },
    min: triple(th.axis_minimum),
    max: triple(th.axis_maximum),
  };
}

function pair(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length < 2) return null;
  const [x, y] = v;
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

/** The loaded height map as probed, or undefined when there is none (or it is not a clean grid). */
function bedMesh(status: KlipperView['status']): BedMesh | undefined {
  const bm = status.bed_mesh;
  if (!bm) return undefined;
  const rows = bm.probed_matrix;
  const min = pair(bm.mesh_min);
  const max = pair(bm.mesh_max);
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > BED_MESH_MAX_SIDE || !min || !max) return undefined;
  const width = Array.isArray(rows[0]) ? rows[0].length : 0;
  if (width < 2 || width > BED_MESH_MAX_SIDE) return undefined;
  const points: number[][] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== width) return undefined;
    if (!row.every((n) => typeof n === 'number' && Number.isFinite(n))) return undefined;
    points.push((row as number[]).map((n) => Math.round(n * 10000) / 10000));
  }
  const profile = typeof bm.profile_name === 'string' && bm.profile_name.trim() ? bm.profile_name.trim().slice(0, 64) : null;
  return { profile, min, max, points };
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
  const lanes = lanesByTool(s);
  const loaded = snapmakerFilaments(s);
  const slots: FilamentSlot[] = tools.map((t) => ({
    id: `tool-${t.index}`,
    source: { kind: 'toolhead', unit: t.index },
    material: (loaded.get(t.index) ?? lanes.get(t.index))?.material ?? null,
    colorHex: (loaded.get(t.index) ?? lanes.get(t.index))?.colorHex ?? null,
    remainingPct: null,
    brand: loaded.get(t.index)?.brand ?? null,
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
    light: lightState(v),
    macros: ready ? (v.macros ?? []) : [],
    objects: state === 'printing' || state === 'paused' ? printObjects(s) : [],
    sensors: sensors(s, v.chamberObject),
    motion: motion(s, state === 'printing' || state === 'paused'),
    bedMesh: bedMesh(s),
    info,
    capabilities: {
      cameras,
      cameraHint: null,
      chamberTemp: v.chamberObject !== null,
      light: v.lightObject !== null,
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
        setLight: ready && v.lightObject !== null,
        gcode: ready,
        excludeObject: ready && s.exclude_object !== undefined,
        jog: ready && s.toolhead?.homed_axes !== undefined && (state === 'idle' || state === 'finished'),
      },
      readOnlyReason: null,
    },
    updatedAt: new Date().toISOString(),
  };
}
