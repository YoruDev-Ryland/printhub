import type { Hotend } from './printer-model.js';

/** How many runtime samples per hotend the hotends API returns, oldest first. */
export const HOTEND_HISTORY_POINTS = 120;

export interface HotendSample {
  /** Epoch ms. */
  at: number;
  runtimeS: number;
}

/** A hotend this printer has reported, as last seen, with its recorded runtime. */
export interface HotendView extends Hotend {
  firstSeenAt: number;
  lastSeenAt: number;
  history: HotendSample[];
}

const MATERIALS: Record<string, string> = { '00': 'stainless steel', '01': 'hardened steel', '05': 'tungsten carbide' };

/**
 * A readable name for a Bambu hotend type code such as "HS01": the second letter is the flow (H or E high flow,
 * U TPU high flow, otherwise standard), the last two digits the nozzle material. Null for an unknown code.
 */
export function hotendTypeLabel(code: string | null): string | null {
  if (!code || !/^[A-Z][A-Z]\d\d$/.test(code)) return null;
  if (code[1] === 'U') return 'TPU high flow';
  const material = MATERIALS[code.slice(2, 4)];
  const flow = code[1] === 'H' || code[1] === 'E' ? 'High flow' : 'Standard';
  return material ? `${flow}, ${material}` : flow;
}
