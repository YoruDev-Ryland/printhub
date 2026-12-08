import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bambuConfigSchema, bambuSecretsSchema } from '../src/bambu/config.js';
import {
  activeExtruder,
  decodePackedTemp,
  extruderCount,
  firmwareFrom,
  isSigningRequired,
  mergeReport,
  modelFrom,
  type BambuPrint,
} from '../src/bambu/report.js';

const load = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/bambu/${name}.json`, import.meta.url), 'utf8'));
const h2c = (load('h2c-pushall') as { print: BambuPrint }).print;
const p2s = (load('p2s-pushall') as { print: BambuPrint }).print;

type Ams = { ams: { id: string; tray: { id: string; remain?: number; tray_type?: string }[] }[] };
const units = (p: BambuPrint) => (p.ams as Ams).ams;

describe('mergeReport', () => {
  it('merges a tray delta by id without dropping other trays or fields', () => {
    const merged = mergeReport(h2c, { ams: { ams: [{ id: '1', tray: [{ id: '2', remain: 5 }] }] } });
    const u1 = units(merged).find((u) => u.id === '1')!;
    expect(u1.tray).toHaveLength(4);
    expect(u1.tray.find((t) => t.id === '2')).toMatchObject({ remain: 5, tray_type: 'PETG' });
    expect(units(merged).find((u) => u.id === '0')).toEqual(units(h2c).find((u) => u.id === '0'));
    expect(units(h2c).find((u) => u.id === '1')!.tray[2]!.remain).toBe(77);
  });

  it('a hotend with a different serial at the same position replaces the old entry; the same serial merges', () => {
    const base = { device: { nozzle: { exist: 1, info: [{ id: 0, sn: 'OLD', p_t: 9000, fila_id: 'GFG00', diameter: 0.4 }] } } };
    const swapped = mergeReport(base, { device: { nozzle: { info: [{ id: 0, sn: 'NEW', diameter: 0.6 }] } } });
    expect((swapped.device as { nozzle: { info: unknown[] } }).nozzle.info).toEqual([{ id: 0, sn: 'NEW', diameter: 0.6 }]);
    const same = mergeReport(base, { device: { nozzle: { info: [{ id: 0, sn: 'OLD', p_t: 9060 }] } } });
    expect((same.device as { nozzle: { info: unknown[] } }).nozzle.info).toEqual([{ id: 0, sn: 'OLD', p_t: 9060, fila_id: 'GFG00', diameter: 0.4 }]);
  });

  it('appends an element with a new id', () => {
    const merged = mergeReport(h2c, { ams: { ams: [{ id: '2', tray: [] }] } });
    expect(units(merged).map((u) => u.id)).toEqual(['0', '1', '2']);
  });

  it('an empty hms array clears errors', () => {
    const withErr = mergeReport(h2c, { hms: [{ attr: 1, code: 2 }] });
    expect(withErr.hms).toHaveLength(1);
    expect(mergeReport(withErr, { hms: [] }).hms).toEqual([]);
  });

  it('ignores __proto__, constructor and prototype keys from the printer', () => {
    const delta = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":1},"nested":{"__proto__":{"polluted":true}},"ok":1}') as BambuPrint;
    const m = mergeReport({ nested: { a: 1 } }, delta);
    expect(Object.getPrototypeOf(m)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(m.nested)).toBe(Object.prototype);
    expect((m as { polluted?: unknown }).polluted).toBeUndefined();
    expect((m.nested as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.keys(m).sort()).toEqual(['nested', 'ok']);
    expect(m.nested).toEqual({ a: 1 });
  });

  it('replaces scalars and plain arrays', () => {
    const m = mergeReport({ a: 1, l: [1, 2, 3], o: { x: 1, y: 2 } }, { a: 2, l: [9], o: { y: 3 } });
    expect(m).toEqual({ a: 2, l: [9], o: { x: 1, y: 3 } });
  });
});

describe('decoding', () => {
  it('decodes packed temps', () => {
    expect(decodePackedTemp(16711934)).toEqual({ current: 254, target: 255 });
    expect(decodePackedTemp(44)).toEqual({ current: 44, target: null });
    expect(decodePackedTemp(4587590)).toEqual({ current: 70, target: 70 });
    expect(decodePackedTemp('x')).toBeNull();
  });

  it('activeExtruder keeps the last value while switching', () => {
    expect(activeExtruder(0x12, 0)).toBe(1);
    expect(activeExtruder(0xf2, 1)).toBe(1);
    expect(activeExtruder(undefined, 0)).toBe(0);
  });

  it('extruderCount', () => {
    expect(extruderCount(h2c)).toBe(2);
    expect(extruderCount(p2s)).toBe(1);
    expect(extruderCount({})).toBe(1);
  });

  it('modelFrom', () => {
    expect(modelFrom('Bambu Lab H2C', '00M00000000001')).toBe('H2C');
    expect(modelFrom(null, '22E00000000001')).toBe('P2S');
    expect(modelFrom(null, '31B00000000001')).toBe('H2C');
    expect(modelFrom(null, '00M00000000001')).toBe('other');
  });

  it('firmwareFrom reads the ota module', () => {
    const gv = load('h2c-get-version') as { info: { module: { name: string; sw_ver: string }[] } };
    const sw = gv.info.module.find((m) => m.name === 'ota')!.sw_ver;
    expect(firmwareFrom(gv)).toEqual({ productName: 'Bambu Lab H2C', firmware: sw });
    expect(firmwareFrom(null)).toEqual({ productName: null, firmware: null });
  });

  it('isSigningRequired', () => {
    expect(isSigningRequired({ fun: '20000000' })).toBe(true);
    expect(isSigningRequired({ fun: '0' })).toBe(false);
    expect(isSigningRequired({})).toBe(false);
  });
});

describe('bambuConfigSchema host', () => {
  it.each(['192.168.1.20', 'printer.local', 'p2s', 'voron_2.lan', '_p2s', 'printer.lan.'])('accepts %s', (host) => {
    expect(bambuConfigSchema.safeParse({ host }).success).toBe(true);
  });
  it.each(['p2s#input=x', 'p2s?a=b', 'user@p2s', 'p 2s', 'http://p2s', 'p2s:8883', 'p2s/x', '-p2s', '.p2s', ''])('rejects %j', (host) => {
    const r = bambuConfigSchema.safeParse({ host });
    expect(r.success).toBe(false);
    if (!r.success && host !== '') expect(r.error.issues[0]!.message).toBe('host only: a hostname or IP address, no scheme, port or path');
  });
});

describe('bambuSecretsSchema', () => {
  it('rejects a 7-character access code', () => {
    expect(bambuSecretsSchema.safeParse({ serial: '31B00000000001', accessCode: '1234567' }).success).toBe(false);
    expect(bambuSecretsSchema.safeParse({ serial: '31B00000000001', accessCode: '12345678' }).success).toBe(true);
  });
});
