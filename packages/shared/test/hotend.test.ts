import { describe, expect, it } from 'vitest';
import { hotendTypeLabel } from '../src/index.js';

describe('hotendTypeLabel', () => {
  it('reads flow from the second letter and material from the last two digits', () => {
    expect(hotendTypeLabel('HS01')).toBe('Standard, hardened steel');
    expect(hotendTypeLabel('HS00')).toBe('Standard, stainless steel');
    expect(hotendTypeLabel('HH01')).toBe('High flow, hardened steel');
    expect(hotendTypeLabel('HE05')).toBe('High flow, tungsten carbide');
    expect(hotendTypeLabel('HU01')).toBe('TPU high flow');
  });

  it('unknown material → the flow alone; malformed or missing → null', () => {
    expect(hotendTypeLabel('HS09')).toBe('Standard');
    expect(hotendTypeLabel('hs01')).toBeNull();
    expect(hotendTypeLabel('HS1')).toBeNull();
    expect(hotendTypeLabel(null)).toBeNull();
  });
});
