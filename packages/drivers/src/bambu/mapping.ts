import { AUTH_ERROR_CODE, MAX_FILAMENT_UNITS, MAX_HOTENDS, type Fan, type FilamentSlot, type FilamentUnit, type Hotend, type JobProgress, type PrinterError, type PrinterSnapshot, type Temp, type Tool } from '@printhub/shared';
import { offlineSnapshot } from '../driver.js';
import { formatHms, formatPrintError, hmsLookup } from './hms.js';
import { activeExtruder, decodePackedTemp, extruderCount, type BambuModel, type BambuPrint } from './report.js';

/** Everything the driver knows about a Bambu printer, as plain data. toSnapshot() turns it into a PrinterSnapshot. */
export interface BambuView {
  print: BambuPrint;
  model: BambuModel;
  /** `product_name` from get_version, if received. */
  productName: string | null;
  /** First 3 characters of the serial, never the whole serial. */
  serialPrefix: string;
  /** "H2C 01.02.03.00" */
  firmware: string | null;
  lastActive: number;
  link: 'online' | 'auth' | 'tls';
  /** isSigningRequired(print) OR a command was refused this session. */
  signingRequired: boolean;
  bedClear: boolean;
  /** The operator confirmed the finished print's bed is clear: show `idle` instead of `finished` until the next print. */
  finishAcknowledged: boolean;
  latencyMs: number | null;
}

export const SPEED_LEVELS: Record<1 | 2 | 3 | 4, number> = { 1: 50, 2: 100, 3: 124, 4: 166 };

const CANCELLED_PRINT_ERROR = 50348044; // 0300_400C "task was canceled": a user action, not a failure
const READ_ONLY_REASON = 'Needs Bambu Developer Mode';
const CAMERA_HINT = 'Turn on "LAN Only Liveview" on the printer\'s screen to see its camera';
const AUTH_ERROR: PrinterError = {
  code: AUTH_ERROR_CODE,
  message: 'The printer rejected the access code',
  action: "Check the access code on the printer's screen (Settings → LAN Only) and update it in the printer settings",
};
const TLS_ERROR: PrinterError = {
  code: 'TLS',
  message: "The printer's certificate could not be verified",
  action: 'Turn off "Verify certificate" in the printer settings if this printer is on a network you trust',
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const round1 = (n: number): number => Math.round(n * 10) / 10;
/** A finite number from a number or a numeric string. */
const numeric = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const int = (v: unknown): number | null => {
  const n = numeric(v);
  return n === null || n < 0 ? null : Math.round(n);
};

function tempFrom(packed: unknown, fallbackCurrent: unknown, fallbackTarget: unknown): Temp | null {
  const p = decodePackedTemp(packed);
  if (p) return { current: p.current, target: p.target };
  const cur = numeric(fallbackCurrent);
  return cur === null ? null : { current: round1(cur), target: numeric(fallbackTarget) || null };
}

const amsSlotId = (ams: number, slot: number): string => `ams${ams}-${slot}`;

function buildSlots(print: BambuPrint): FilamentSlot[] {
  const slots: FilamentSlot[] = [];
  const trayFields = (t: Obj) => {
    const material = str(t.tray_type) || null;
    const color = str(t.tray_color);
    const remain = numeric(t.remain);
    const empty = !material || color === '00000000'; // no spool, or the printer's "nothing loaded" colour sentinel
    return {
      material: empty ? null : material,
      colorHex: !empty && color !== null && /^[0-9a-f]{6}/i.test(color) ? `#${color.slice(0, 6).toLowerCase()}` : null,
      remainingPct: !empty && remain !== null && remain >= 0 ? clamp(remain, 0, 100) : null,
      brand: empty ? null : str(t.tray_sub_brands)?.trim().slice(0, 64) || null,
    };
  };
  for (const unit of arr(obj(print.ams).ams)) {
    const u = obj(unit);
    const unitId = int(u.id);
    if (unitId === null) continue;
    const info = typeof u.info === 'string' && /^[0-9a-f]+$/i.test(u.info) ? parseInt(u.info, 16) : null;
    const bits = info === null ? 0xe : (info >> 8) & 0xf;
    for (const tray of arr(u.tray)) {
      const t = obj(tray);
      const trayId = int(t.id);
      if (trayId === null) continue;
      slots.push({
        id: amsSlotId(unitId, trayId),
        source: { kind: 'ams', unit: unitId },
        ...trayFields(t),
        feedsTool: bits === 0xe ? null : bits,
        active: false,
      });
    }
  }
  for (const v of arr(print.vir_slot).slice().sort((a, b) => (int(obj(b).id) ?? 0) - (int(obj(a).id) ?? 0))) { // 255 (ext-0) first
    const t = obj(v);
    const id = int(t.id);
    if (id !== 254 && id !== 255) continue;
    const ext = id === 255 ? 0 : 1;
    slots.push({ id: `ext-${ext}`, source: { kind: 'external', unit: ext }, ...trayFields(t), feedsTool: ext, active: false });
  }
  return slots;
}

/** A number within [lo, hi], else null. */
const inRange = (v: unknown, lo: number, hi: number): number | null => {
  const n = numeric(v);
  return n !== null && n >= lo && n <= hi ? n : null;
};

/**
 * Each AMS unit's own readings. `humidity_raw` is percent; `humidity` is the printer's 1-5 index, where 1 is wet
 * and 5 is dry, turned round here so 1 is dry.
 */
function buildUnits(print: BambuPrint): FilamentUnit[] {
  return arr(obj(print.ams).ams).flatMap((unit) => {
    const u = obj(unit);
    const id = int(u.id);
    if (id === null) return [];
    const pct = inRange(u.humidity_raw, 1, 100);
    const level = inRange(u.humidity, 1, 5);
    const temp = inRange(u.temp, -20, 100);
    return [{
      unit: id,
      humidityPct: pct === null ? null : Math.round(pct),
      humidityLevel: level === null || !Number.isInteger(level) ? null : 6 - level,
      tempC: temp === null ? null : round1(temp),
    }];
  }).slice(0, MAX_FILAMENT_UNITS);
}

/** Nozzle positions below this id are tools; from it up, hotend rack positions. */
const RACK_FIRST_ID = 16;

/**
 * Hotends with a serial number, from `device.nozzle`. Reports are merged, so an entry can outlive its hotend;
 * the `exist` bitmask (bit = position id) says which positions are occupied now. A hotend seen in two places
 * counts once, as mounted.
 */
function buildHotends(print: BambuPrint): Hotend[] {
  const nozzle = obj(obj(print.device).nozzle);
  const exist = numeric(nozzle.exist);
  const occupied = (id: number) => exist === null || (id < 53 && Math.floor(exist / 2 ** id) % 2 === 1);
  const bySerial = new Map<string, Hotend>();
  for (const entry of arr(nozzle.info)) {
    const e = obj(entry);
    const id = int(e.id);
    const serial = str(e.sn)?.trim() ?? '';
    if (id === null || !occupied(id) || serial === '' || serial === 'N/A' || serial.length > 64) continue;
    const runtime = int(e.p_t);
    const diameter = numeric(e.diameter);
    const color = str(e.color_m);
    const type = str(e.type)?.trim() || null;
    const filament = str(e.fila_id)?.trim() || null;
    const hotend: Hotend = {
      serial,
      mountedOn: id < RACK_FIRST_ID ? id : null,
      typeCode: type && type.length <= 16 ? type : null,
      diameterMm: diameter !== null && diameter > 0 ? diameter : null,
      runtimeS: runtime,
      filamentId: filament && filament.length <= 32 ? filament : null,
      colorHex: color && /^[0-9a-f]{6}/i.test(color) && !/^0{8}$/.test(color) ? `#${color.slice(0, 6).toLowerCase()}` : null,
      raw: { tm: numeric(e.tm), wear: numeric(e.wear), stat: numeric(e.stat) },
    };
    const seen = bySerial.get(serial);
    if (!seen || (seen.mountedOn === null && hotend.mountedOn !== null)) bySerial.set(serial, hotend);
  }
  return [...bySerial.values()].slice(0, MAX_HOTENDS);
}

/** `snow` = (ams << 8) | slot; 0xFFFF = nothing loaded; ams 254/255 = the external spool. */
function slotIdFromSnow(snow: unknown, known: Set<string>): string | null {
  const n = numeric(snow);
  if (n === null || !Number.isInteger(n) || n < 0 || n === 0xffff) return null;
  const ams = n >> 8;
  const id = ams === 255 ? 'ext-0' : ams === 254 ? 'ext-1' : amsSlotId(ams, n & 0xff);
  return known.has(id) ? id : null;
}

function buildTools(print: BambuPrint, slots: FilamentSlot[], lastActive: number): Tool[] {
  const device = obj(print.device);
  const extruders = arr(obj(device.extruder).info)
    .filter(isObj)
    .map((e) => ({ e, id: int(e.id) }))
    .filter((x): x is { e: Obj; id: number } => x.id !== null)
    .sort((a, b) => a.id - b.id);
  const nozzles = arr(obj(device.nozzle).info).filter(isObj);
  const active = activeExtruder(obj(device.extruder).state, lastActive);
  const known = new Set(slots.map((s) => s.id));
  const dual = extruderCount(print) >= 2;
  const labels = ['Right', 'Left'];

  if (extruders.length === 0) {
    // No per-extruder block (older firmware): one tool from the top-level nozzle temperatures.
    const t = tempFrom(undefined, print.nozzle_temper, print.nozzle_target_temper);
    return t ? [{ index: 0, label: 'Nozzle', nozzleDiameterMm: null, temp: t, active: true, slotId: null }] : [];
  }
  return extruders.map(({ e, id }) => {
    const d = nozzles.find((n) => n.id === id)?.diameter;
    const diameter = typeof d === 'string' ? Number(d) : d;
    return {
      index: id,
      label: dual ? (labels[id] ?? `Nozzle ${id + 1}`) : 'Nozzle',
      nozzleDiameterMm: typeof diameter === 'number' && Number.isFinite(diameter) && diameter > 0 ? diameter : null,
      temp: tempFrom(e.temp, undefined, undefined) ?? { current: 0, target: null },
      active: id === active,
      slotId: slotIdFromSnow(e.snow, known),
    };
  });
}

function fans(print: BambuPrint): Fan[] {
  // Raw 0-15 PWM steps, as a string.
  const pct = (raw: unknown): number | null => {
    const n = numeric(raw);
    return n === null ? null : clamp(Math.round((n / 15) * 100), 0, 100);
  };
  const defs: [string, string, unknown][] = [
    ['part', 'Part cooling', print.cooling_fan_speed],
    ['aux', 'Auxiliary', print.big_fan1_speed],
    ['chamber', 'Chamber', print.big_fan2_speed],
  ];
  return defs.flatMap(([id, label, raw]) => {
    const p = pct(raw);
    return p === null ? [] : [{ id, label, pct: p }];
  });
}

function job(print: BambuPrint): JobProgress {
  const remaining = numeric(print.mc_remaining_time);
  return {
    fileName: str(print.subtask_name) || str(print.gcode_file) || '',
    progressPct: clamp(numeric(print.mc_percent) ?? 0, 0, 100),
    layer: int(print.layer_num),
    totalLayers: int(print.total_layer_num),
    zMm: null,
    elapsedS: null, // not reported by the printer
    remainingS: remaining === null || remaining < 0 ? null : Math.round(remaining * 60),
    filamentUsedG: null,
  };
}

/**
 * The HMS entry to show: the most severe one. Severity is `code >> 16`: 1 fatal, 2 serious, 3 common,
 * 4 info; any other value ranks below info. Ties keep the printer's order.
 */
function mostSevereHms(hms: unknown): { attr: number; code: number } | null {
  let best: { attr: number; code: number; rank: number } | null = null;
  for (const e of arr(hms)) {
    if (!isObj(e)) continue;
    const attr = numeric(e.attr);
    const code = numeric(e.code);
    if (attr === null || code === null) continue;
    const severity = code >>> 16;
    const rank = severity >= 1 && severity <= 4 ? severity : 5;
    if (!best || rank < best.rank) best = { attr, code, rank };
  }
  return best;
}

function errorFor(print: BambuPrint, serialPrefix: string): PrinterError | null {
  const looked = (code: string): Pick<PrinterError, 'message' | 'action'> =>
    hmsLookup(code, serialPrefix) ?? { message: `Printer error ${code}`, action: null };
  const worst = mostSevereHms(print.hms);
  if (worst) {
    const text = formatHms(worst.attr, worst.code);
    return { code: `HMS_${text}`, ...looked(text) };
  }
  const pe = numeric(print.print_error);
  if (pe !== null && pe !== 0 && pe !== CANCELLED_PRINT_ERROR) {
    const text = formatPrintError(pe);
    return { code: `ERR_${text}`, ...looked(text) };
  }
  return null;
}

export function toSnapshot(printerId: string, v: BambuView): PrinterSnapshot {
  const model = v.model === 'other' ? v.productName : `Bambu Lab ${v.model}`;
  const info = { firmware: v.firmware, latencyMs: v.latencyMs === null ? null : Math.max(0, Math.round(v.latencyMs)), model };
  if (v.link !== 'online') return { ...offlineSnapshot(printerId), error: v.link === 'auth' ? AUTH_ERROR : TLS_ERROR, info };

  const p = v.print;
  const slots = buildSlots(p);
  const tools = buildTools(p, slots, v.lastActive);
  const loaded = new Set(tools.map((t) => t.slotId));
  for (const s of slots) s.active = loaded.has(s.id);

  const printError = numeric(p.print_error);
  let state: PrinterSnapshot['state'];
  switch (p.gcode_state) {
    case 'PREPARE':
    case 'SLICING':
    case 'RUNNING':
    case 'INIT':
      state = 'printing';
      break;
    case 'PAUSE':
      state = 'paused';
      break;
    case 'FINISH':
      state = v.finishAcknowledged ? 'idle' : 'finished';
      break;
    case 'FAILED':
      state = printError === CANCELLED_PRINT_ERROR ? 'idle' : 'error';
      break;
    default: // IDLE, missing or unknown
      state = 'idle';
  }
  const error = errorFor(p, v.serialPrefix) ?? (state === 'error' ? { code: 'PRINT_FAILED', message: 'The print failed', action: null } : null);

  const chamberLight = arr(p.lights_report).filter(isObj).find((l) => l.node === 'chamber_light');
  const device = obj(p.device);
  const bed = tempFrom(obj(obj(device.bed).info).temp, p.bed_temper, p.bed_target_temper);
  const chamber = tempFrom(obj(obj(device.ctc).info).temp, p.chamber_temper, null);
  const rtsp = str(obj(p.ipcam).rtsp_url);
  const speedLvl = numeric(p.spd_lvl);
  const speed = numeric(p.spd_mag) ?? (speedLvl !== null ? (SPEED_LEVELS[speedLvl as 1 | 2 | 3 | 4] ?? null) : null);
  const open = !v.signingRequired;

  return {
    printerId,
    state,
    bedClear: v.bedClear,
    tools,
    slots,
    filamentUnits: buildUnits(p),
    hotends: buildHotends(p),
    bed,
    chamber,
    job: state === 'printing' || state === 'paused' ? job(p) : null,
    error,
    fans: fans(p),
    speedFactorPct: speed,
    light: chamberLight ? chamberLight.mode === 'on' : null,
    info,
    capabilities: {
      cameras: rtsp !== null && rtsp !== 'disable' ? [{ id: 'main', label: 'Camera' }] : [],
      cameraHint: rtsp === 'disable' ? CAMERA_HINT : null,
      chamberTemp: chamber !== null,
      light: chamberLight !== undefined,
      speedProfiles: true,
      commands: {
        pauseResume: open,
        cancel: open,
        estop: open,
        setTemps: open,
        upload: open,
        start: open,
        setFan: open,
        setSpeed: open,
        setLight: true,
      },
      readOnlyReason: v.signingRequired ? READ_ONLY_REASON : null,
    },
    updatedAt: new Date().toISOString(),
  };
}
