import type { FilamentSlot, Tool } from './printer-model.js';

/** Bambu numbers AMS HT units from 128. */
const AMS_HT_FIRST_UNIT = 128;

/**
 * Human label for a slot: "AMS 1 · slot 3", "AMS HT 1", "External (Left)", "Toolhead 2".
 * The position inside an AMS unit comes from the slot id ("ams<unit>-<tray>", tray 0-based).
 * `tools` is only needed to name the nozzle an external spool feeds on a multi-tool printer.
 */
export function slotLabel(slot: FilamentSlot, tools: readonly Tool[] = []): string {
  const { kind, unit } = slot.source;
  switch (kind) {
    case 'ams': {
      if (unit >= AMS_HT_FIRST_UNIT) return `AMS HT ${unit - AMS_HT_FIRST_UNIT + 1}`;
      const tray = /-(\d+)$/.exec(slot.id);
      return tray ? `AMS ${unit + 1} · slot ${Number(tray[1]) + 1}` : `AMS ${unit + 1}`;
    }
    case 'toolhead':
      return `Toolhead ${unit + 1}`;
    case 'external': {
      const side = tools.length > 1 && slot.feedsTool !== null ? tools.find((t) => t.index === slot.feedsTool) : undefined;
      return side ? `External (${toolLabel(side)})` : 'External';
    }
  }
}

export function toolLabel(tool: Tool): string {
  return tool.label;
}
