import { describe, expect, it } from 'vitest';
import { slotFeedsTool, toolOf, type FilamentSlot, type Tool } from '../src/index.js';

const tool = (index: number): Tool => ({ index, label: `T${index}`, nozzleDiameterMm: 0.4, temp: { current: 0, target: null }, active: false, slotId: null });
const slot = (feedsTool: number | null): FilamentSlot => ({
  id: 's',
  source: { kind: 'ams', unit: 0 },
  material: 'PLA',
  colorHex: null,
  remainingPct: null,
  brand: null,
  feedsTool,
  active: false,
});

describe('filament feed', () => {
  it('toolOf: a filament without a tool prints on the first', () => {
    expect(toolOf({ tool: null })).toBe(0);
    expect(toolOf({ tool: 1 })).toBe(1);
  });

  it('a bound slot feeds only its tool; an unbound one feeds tool 0 of a single-tool printer only', () => {
    expect(slotFeedsTool(slot(1), 1, [tool(0), tool(1)])).toBe(true);
    expect(slotFeedsTool(slot(1), 0, [tool(0), tool(1)])).toBe(false);
    expect(slotFeedsTool(slot(null), 0, [tool(0)])).toBe(true);
    expect(slotFeedsTool(slot(null), 0, [tool(0), tool(1)])).toBe(false);
    expect(slotFeedsTool(slot(null), 1, [tool(0)])).toBe(false);
  });
});
