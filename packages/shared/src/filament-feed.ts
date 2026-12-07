import type { FilamentSlot, Tool } from './printer-model.js';
import type { SlicedFilament } from './files.js';

/** The printer tool a sliced filament prints on. A G-code without tool information prints on the first tool. */
export const toolOf = (f: Pick<SlicedFilament, 'tool'>): number => f.tool ?? 0;

/**
 * Does `slot` feed tool `tool`? A slot with no binding feeds the only tool of a single-tool printer. Shared by the
 * hub's pre-print check and the web's slot picker, so both offer and accept the same slots.
 */
export function slotFeedsTool(slot: FilamentSlot, tool: number, tools: readonly Tool[]): boolean {
  return slot.feedsTool === null ? tools.length === 1 && tool === 0 : slot.feedsTool === tool;
}
