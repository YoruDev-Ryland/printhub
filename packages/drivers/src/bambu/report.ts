export type BambuPrint = Record<string, unknown>;
export type BambuModel = 'H2C' | 'P2S' | 'other';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasId = (v: unknown): v is Obj & { id: unknown } => isObj(v) && 'id' in v;

const replacedPart = (prev: Obj, next: Obj): boolean =>
  typeof prev.sn === 'string' && typeof next.sn === 'string' && prev.sn !== next.sn;

function mergeValue(prev: unknown, delta: unknown): unknown {
  if (isObj(prev) && isObj(delta)) return mergeObjects(prev, delta);
  if (
    Array.isArray(prev) &&
    Array.isArray(delta) &&
    prev.every(hasId) &&
    delta.length > 0 &&
    delta.every(hasId)
  ) {
    const out: unknown[] = prev.slice();
    for (const el of delta) {
      const i = out.findIndex((p) => (p as Obj).id === el.id);
      // A different serial number at the same id is a different part (a swapped hotend): nothing carries over.
      if (i >= 0) out[i] = replacedPart(out[i] as Obj, el) ? el : mergeValue(out[i], el);
      else out.push(el);
    }
    return out;
  }
  return delta;
}

/** Keys that could reach an object's prototype; printer JSON never legitimately carries them. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function mergeObjects(prev: Obj, delta: Obj): Obj {
  const out: Obj = { ...prev };
  for (const [k, v] of Object.entries(delta)) {
    if (UNSAFE_KEYS.has(k)) continue;
    out[k] = k === 'hms' ? v : k in prev ? mergeValue(prev[k], v) : v;
  }
  return out;
}

/** Deep-merge a (possibly partial) report into the previous state; returns a new object. */
export function mergeReport(prev: BambuPrint, delta: BambuPrint): BambuPrint {
  return mergeObjects(prev, delta);
}

/** Packed temperature: current = low 16 bits, target = high 16 bits (0 → null). */
export function decodePackedTemp(v: unknown): { current: number; target: number | null } | null {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return null;
  const target = Math.floor(v / 0x10000) & 0xffff;
  return { current: v & 0xffff, target: target === 0 ? null : target };
}

/** Active extruder = (state >> 4) & 0xF; 15 (switching) or invalid keeps `last`. */
export function activeExtruder(state: unknown, last: number): number {
  if (typeof state !== 'number' || !Number.isInteger(state) || state < 0) return last;
  const id = (state >> 4) & 0xf;
  return id === 0xf ? last : id;
}

export function extruderCount(print: BambuPrint): number {
  const device = print.device;
  const ext = isObj(device) ? device.extruder : undefined;
  const state = isObj(ext) ? ext.state : undefined;
  if (typeof state !== 'number' || !Number.isInteger(state)) return 1;
  return Math.max(1, state & 0xf);
}

export function modelFrom(productName: string | null, serial: string): BambuModel {
  const name = productName?.trim().toUpperCase() ?? '';
  if (name.endsWith(' H2C') || name === 'H2C') return 'H2C';
  if (name.endsWith(' P2S') || name === 'P2S') return 'P2S';
  const prefix = serial.slice(0, 3).toUpperCase();
  if (prefix === '31B') return 'H2C';
  if (prefix === '22E') return 'P2S';
  return 'other';
}

export function firmwareFrom(getVersion: unknown): { productName: string | null; firmware: string | null } {
  const info = isObj(getVersion) ? getVersion.info : undefined;
  const modules = isObj(info) && Array.isArray(info.module) ? info.module : [];
  const ota = modules.find((m): m is Obj => isObj(m) && m.name === 'ota');
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
  return { productName: str(ota?.product_name), firmware: str(ota?.sw_ver) };
}

const hexBits = (v: unknown): bigint | null => (typeof v === 'string' && /^[0-9a-fA-F]+$/.test(v) ? BigInt('0x' + v) : null);

/**
 * The printer can take uploads to internal storage through the port-6000 tunnel: `fun` bit 31 (`is_support_brtc`)
 * and `fun2` bit 0 (`is_support_print_with_emmc`) are both set. A missing flag means no.
 */
export function supportsInternalStorage(print: BambuPrint): boolean {
  const fun = hexBits(print.fun);
  const fun2 = hexBits(print.fun2);
  return fun !== null && fun2 !== null && (fun & 0x80000000n) !== 0n && (fun2 & 1n) !== 0n;
}

/** `fun` is a hex string; bit 0x20000000 set means commands must be signed (no Developer Mode). */
export function isSigningRequired(print: BambuPrint): boolean {
  const fun = print.fun;
  if (typeof fun !== 'string' || !/^[0-9a-fA-F]+$/.test(fun)) return false;
  return (BigInt('0x' + fun) & 0x20000000n) !== 0n;
}
