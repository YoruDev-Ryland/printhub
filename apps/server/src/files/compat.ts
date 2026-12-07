import {
  slotFeedsTool,
  slotLabel,
  stateLabel,
  toolLabel,
  toolOf,
  type CheckResult,
  type CompatIssue,
  type FilamentSlot,
  type PrinterSnapshot,
  type SlicedFileMeta,
  type SlicedFilament,
  type SlicedPlate,
} from '@printhub/shared';
import { bambuModelIds, bambuModelName, normalizeModel } from './models.js';

export interface CheckInput {
  meta: SlicedFileMeta;
  plate: number;
  printer: {
    driver: string;
    /** The owner-set model, else the driver's `info.model`; null = unknown. */
    model: string | null;
    snapshot: PrinterSnapshot;
  };
  /** The caller's choice (Bambu only); validated. Omitted = the proposed mapping. */
  mapping?: (string | null)[];
  isOwner: boolean;
  canConfirmBedClear: boolean;
}

const NOZZLE_TOLERANCE_MM = 0.01;
/** Added to every pair: the snapshot has no tray_info_idx, so a product match never applies. */
const NO_PRODUCT_MATCH = 10_000;
/** Colour distance when either colour is unknown; also the ΔE76 clamp. */
const MAX_COLOUR_DISTANCE = 1000;

const FORMAT_BLOCKS: Record<string, { kind: SlicedFileMeta['kind']; message: string }> = {
  bambu: { kind: 'gcode.3mf', message: 'Bambu printers need a .gcode.3mf file from Bambu Studio or OrcaSlicer' },
  moonraker: { kind: 'gcode', message: 'This printer needs a .gcode file' },
};

const feeds = (slot: FilamentSlot, tool: number, snapshot: PrinterSnapshot): boolean => slotFeedsTool(slot, tool, snapshot.tools);

/**
 * The full pre-print check. Blocks can never be overridden; warnings only by an owner.
 * Pure: the caller resolves the printer's model and snapshot.
 */
export function checkPrint(input: CheckInput): CheckResult {
  const { meta, printer, isOwner, canConfirmBedClear } = input;
  const { snapshot, driver } = printer;
  const plate = meta.plates.find((p) => p.index === input.plate);
  if (!plate) throw new Error(`No plate ${input.plate}`);

  const blocks: CompatIssue[] = [];
  const warnings: CompatIssue[] = [];
  const block = (code: string, message: string) => blocks.push({ code, message });
  const warn = (code: string, message: string) => warnings.push({ code, message });

  // 1. State and capability. An offline printer's capabilities and tools are unknown: its state says it all.
  const offline = snapshot.state === 'offline';
  if (snapshot.state !== 'idle' && snapshot.state !== 'finished') {
    block('not_ready', `The printer is ${stateLabel(snapshot).toLowerCase()}`);
  }
  if (!offline && !snapshot.capabilities.commands.start) {
    block('cannot_start', snapshot.capabilities.readOnlyReason ?? "This printer can't start prints from Printhub");
  }
  if (!snapshot.bedClear && !canConfirmBedClear) block('bed_not_clear', 'Confirm the bed is clear first');

  // 2. Format.
  const format = FORMAT_BLOCKS[driver];
  if (format && meta.kind !== format.kind) block('format', format.message);

  // 3. Model.
  checkModel(meta, printer.model, block, warn);

  // 4-6 need the printer's tools and slots.
  const used = [...plate.filaments].sort((a, b) => a.id - b.id);
  const fixed = driver !== 'bambu';
  const mapping: (string | null)[] = Array.from({ length: meta.projectFilamentCount }, () => null);
  if (!offline) {
    // 4. Tools.
    const toolsUsed = [...new Set(used.map(toolOf))];
    const maxTool = Math.max(-1, ...toolsUsed);
    if (maxTool >= snapshot.tools.length) {
      block('tools', `The file uses ${maxTool + 1} toolheads; this printer has ${snapshot.tools.length}`);
    }

    // 5. Nozzles.
    for (const t of toolsUsed.sort((a, b) => a - b)) {
      const tool = snapshot.tools.find((x) => x.index === t);
      const sliced = plate.nozzleDiametersMm[t];
      const installed = tool?.nozzleDiameterMm;
      if (tool && sliced !== undefined && installed != null && Math.abs(sliced - installed) > NOZZLE_TOLERANCE_MM) {
        warn('nozzle', `Sliced for a ${sliced} mm nozzle, but ${toolLabel(tool)} has a ${installed} mm nozzle`);
      }
    }

    // 6. Mapping.
    const chosen = fixed
      ? fixedMapping(plate, meta.projectFilamentCount, snapshot)
      : (input.mapping ?? proposeMapping(plate, meta.projectFilamentCount, snapshot));
    // A filament on a tool the printer doesn't have is covered by the tools block.
    for (const f of used.filter((x) => toolOf(x) < snapshot.tools.length)) {
      const slotId = chosen[f.id - 1] ?? null;
      const slot = slotId === null ? undefined : snapshot.slots.find((s) => s.id === slotId);
      if (!slot || !feeds(slot, toolOf(f), snapshot)) {
        block('unmapped', `Choose a slot for filament ${f.id}`);
        continue;
      }
      if (f.id - 1 < mapping.length) mapping[f.id - 1] = slot.id;
      const label = slotLabel(slot, snapshot.tools);
      // A fixed toolhead slot with no material (Moonraker) means "unknown", not "empty": nothing to say.
      if (slot.material === null) {
        if (fixed) continue;
        warn('empty_slot', `Filament ${f.id} is mapped to ${label}, which is empty`);
      } else if (f.material !== null && slot.material.toUpperCase() !== f.material) {
        warn('material', `Filament ${f.id} is ${f.material}, but ${label} has ${slot.material.toUpperCase()}`);
      }
    }
  }

  return {
    blocks,
    warnings,
    mapping,
    mappingEditable: !fixed,
    needsBedClearConfirm: !offline && !snapshot.bedClear,
    canOverrideWarnings: isOwner,
    needsApproval: false,
  };
}

function checkModel(
  meta: SlicedFileMeta,
  printerModel: string | null,
  block: (code: string, message: string) => void,
  warn: (code: string, message: string) => void,
): void {
  // Named from the id when there is one: the id is what gets compared, so the message names what the id means.
  const fileModel = (meta.printerModelId ? bambuModelName(meta.printerModelId) : undefined) ?? meta.printerModel;
  if (printerModel === null) {
    warn('printer_model_unknown', "Printhub doesn't know this printer's model, so it can't check the file. Set it in the printer's settings");
    return;
  }
  if (fileModel === null) {
    warn('file_model_unknown', "The file doesn't say which printer it was sliced for");
    return;
  }
  const ids = bambuModelIds(printerModel);
  const match =
    ids && meta.printerModelId !== null
      ? ids.includes(meta.printerModelId)
      : normalizeModel(fileModel) === normalizeModel(printerModel);
  if (!match) block('model', `Sliced for ${fileModel}, but this printer is a ${printerModel}`);
}

/** Moonraker and sim: each tool prints from the slot loaded in it. */
function fixedMapping(plate: SlicedPlate, projectFilamentCount: number, snapshot: PrinterSnapshot): (string | null)[] {
  const mapping: (string | null)[] = Array.from({ length: projectFilamentCount }, () => null);
  for (const f of plate.filaments) {
    if (f.id - 1 < mapping.length) mapping[f.id - 1] = snapshot.tools.find((t) => t.index === toolOf(f))?.slotId ?? null;
  }
  return mapping;
}

/**
 * Bambu's default filament → slot mapping, as Bambu Studio does it: same type only, nearest colour (ΔE76), one slot per
 * filament by greedy global minimum, ties to the fuller spool; then a filament may share a slot whose colour and
 * type are identical to its own. Unmatched filaments stay null.
 */
export function proposeMapping(plate: SlicedPlate, projectFilamentCount: number, snapshot: PrinterSnapshot): (string | null)[] {
  const mapping: (string | null)[] = Array.from({ length: projectFilamentCount }, () => null);
  const filaments = plate.filaments.filter((f) => f.id - 1 < projectFilamentCount);
  const sameType = (f: SlicedFilament, s: FilamentSlot) =>
    s.material !== null && (f.material === null || s.material.toUpperCase() === f.material);

  const pairs = filaments.flatMap((f) =>
    snapshot.slots
      .filter((s) => sameType(f, s) && feeds(s, toolOf(f), snapshot))
      .map((s) => ({ f, s, d: colourDistance(f.colorHex, s.colorHex) + NO_PRODUCT_MATCH })),
  );
  pairs.sort((a, b) => a.d - b.d || (b.s.remainingPct ?? -1) - (a.s.remainingPct ?? -1));

  const usedSlots = new Set<string>();
  for (const { f, s } of pairs) {
    if (mapping[f.id - 1] !== null || usedSlots.has(s.id)) continue;
    mapping[f.id - 1] = s.id;
    usedSlots.add(s.id);
  }
  // Second pass: share an already-used slot that holds exactly this colour and type.
  for (const { f, s } of pairs) {
    if (mapping[f.id - 1] !== null || !usedSlots.has(s.id)) continue;
    if (f.colorHex !== null && s.colorHex !== null && f.colorHex.toLowerCase() === s.colorHex.toLowerCase()) {
      mapping[f.id - 1] = s.id;
    }
  }
  return mapping;
}

/** CIE ΔE76 between two '#rrggbb' colours, clamped to 0-1000; 1000 when either is unknown. */
function colourDistance(a: string | null, b: string | null): number {
  if (a === null || b === null) return MAX_COLOUR_DISTANCE;
  const [l1, a1, b1] = toLab(a);
  const [l2, a2, b2] = toLab(b);
  return Math.min(MAX_COLOUR_DISTANCE, Math.hypot(l1 - l2, a1 - a2, b1 - b2));
}

/** sRGB hex → CIE L*a*b* (D65). */
function toLab(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1, 7), 16);
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const r = lin((n >> 16) & 0xff);
  const g = lin((n >> 8) & 0xff);
  const b = lin(n & 0xff);
  const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
