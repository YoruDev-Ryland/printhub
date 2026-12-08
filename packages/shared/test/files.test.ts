import { describe, expect, it } from 'vitest';
import { PrintRequestBodySchema, PrinterInfoSchema, slotLabel, type FilamentSlot, type Tool } from '../src/index.js';

const slot = (over: Partial<FilamentSlot> & Pick<FilamentSlot, 'id' | 'source'>): FilamentSlot => ({
  material: 'PLA',
  colorHex: '#ffffff',
  remainingPct: 50,
  brand: null,
  feedsTool: null,
  active: false,
  ...over,
});
const tool = (index: number, label: string): Tool => ({
  index,
  label,
  nozzleDiameterMm: 0.4,
  temp: { current: 20, target: null },
  active: false,
  slotId: null,
});

describe('PrintRequestBodySchema', () => {
  it('rejects unknown keys', () => {
    expect(PrintRequestBodySchema.safeParse({ fileId: 'f', plate: 1, extra: true }).success).toBe(false);
  });
  it('defaults bedLeveling true, confirmBedClear and acceptWarnings false', () => {
    expect(PrintRequestBodySchema.parse({ fileId: 'f', plate: 1 })).toEqual({
      fileId: 'f',
      plate: 1,
      bedLeveling: true,
      confirmBedClear: false,
      acceptWarnings: false,
    });
  });
});

describe('slotLabel', () => {
  it('labels AMS slots by 1-based unit and position', () => {
    expect(slotLabel(slot({ id: 'ams0-2', source: { kind: 'ams', unit: 0 } }))).toBe('AMS 1 · slot 3');
    expect(slotLabel(slot({ id: 'ams1-0', source: { kind: 'ams', unit: 1 } }))).toBe('AMS 2 · slot 1');
  });
  it('labels an AMS HT unit', () => {
    expect(slotLabel(slot({ id: 'ams128-0', source: { kind: 'ams', unit: 128 } }))).toBe('AMS HT 1');
  });
  it('names the nozzle side of an external spool on a two-tool printer', () => {
    const tools = [tool(0, 'Right'), tool(1, 'Left')];
    const ext = slot({ id: 'ext-1', source: { kind: 'external', unit: 1 }, feedsTool: 1 });
    expect(slotLabel(ext, tools)).toBe('External (Left)');
  });
  it('says just External on a one-tool printer', () => {
    const ext = slot({ id: 'ext-0', source: { kind: 'external', unit: 0 }, feedsTool: 0 });
    expect(slotLabel(ext, [tool(0, 'Nozzle')])).toBe('External');
  });
  it('labels toolhead slots', () => {
    expect(slotLabel(slot({ id: 't1', source: { kind: 'toolhead', unit: 1 } }))).toBe('Toolhead 2');
  });
});

describe('PrinterInfoSchema', () => {
  it('defaults model to null when absent', () => {
    expect(PrinterInfoSchema.parse({ firmware: null, latencyMs: null }).model).toBeNull();
  });
});
