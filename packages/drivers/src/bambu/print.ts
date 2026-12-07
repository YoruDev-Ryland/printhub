import type { FilamentSlot } from '@printhub/shared';
import type { BambuModel } from './report.js';

/** `ams_mapping2` entry for a project filament that is not used. */
const UNUSED = { ams_id: 255, slot_id: 255 } as const;
/** External spools in `ams_mapping2`: main/right and deputy/left (Bambu Studio `VIRTUAL_TRAY_*_ID`). */
const EXTERNAL_MAIN = 255;
const EXTERNAL_DEPUTY = 254;
/** AMS HT units are numbered from 128 and have one slot. */
const AMS_HT_FIRST_UNIT = 128;
const MAX_ID = 2 ** 31 - 1;

/**
 * A slot's tray numbers for `project_file`, as Bambu Studio numbers them. AMS unit a, slot s: flat a*4+s; AMS HT unit a: flat a;
 * external spool: flat -1, ams_id 255 (right/main) or 254 (left/deputy), slot 0.
 */
export function trayId(slot: FilamentSlot): { flat: number; ams_id: number; slot_id: number } {
  const { kind, unit } = slot.source;
  if (kind === 'external') return { flat: -1, ams_id: unit === 1 ? EXTERNAL_DEPUTY : EXTERNAL_MAIN, slot_id: 0 };
  const tray = Number(/-(\d+)$/.exec(slot.id)?.[1] ?? 0);
  if (unit >= AMS_HT_FIRST_UNIT) return { flat: unit, ams_id: unit, slot_id: tray };
  return { flat: unit * 4 + tray, ams_id: unit, slot_id: tray };
}

/** The four task ids: the job id's first 8 hex digits mod 2³¹−1, never 0, so each job's ids are unique. */
function taskId(jobId: string): string {
  const hex = jobId.replace(/[^0-9a-f]/gi, '').slice(0, 8);
  const n = hex ? parseInt(hex, 16) % MAX_ID : 0;
  return String(n === 0 ? 1 : n);
}

/**
 * The inner object of the `{"print": …}` `project_file` command, without `sequence_id`.
 * `mapping[i]` is project filament i+1's slot, or null when the plate does not use it.
 */
export function projectFileBody(p: {
  jobId: string;
  remoteName: string;
  url: string;
  plate: number;
  displayName: string;
  mapping: (FilamentSlot | null)[];
  bedLeveling: boolean;
  dualNozzle: boolean;
  model: BambuModel;
}): Record<string, unknown> {
  const trays = p.mapping.map((slot) => {
    if (!slot) return null;
    const t = trayId(slot);
    // Single-nozzle printers report their one external spool as 254 but must be sent 255.
    return slot.source.kind === 'external' && !p.dualNozzle ? { ...t, ams_id: EXTERNAL_MAIN } : t;
  });
  const id = taskId(p.jobId);
  return {
    command: 'project_file',
    param: `Metadata/plate_${p.plate}.gcode`,
    project_id: id,
    profile_id: id,
    task_id: id,
    subtask_id: id,
    subtask_name: p.displayName.replace(/\.(gcode\.3mf|3mf|gcode)$/i, ''),
    file: p.remoteName,
    url: p.url,
    md5: 'from_sd_card',
    bed_type: 'auto',
    bed_leveling: p.bedLeveling,
    flow_cali: false,
    vibration_cali: p.model !== 'P2S',
    layer_inspect: true,
    timelapse: false,
    use_ams: p.mapping.some((s) => s?.source.kind === 'ams'),
    ams_mapping: trays.map((t) => (t ? t.flat : -1)),
    ams_mapping2: trays.map((t) => (t ? { ams_id: t.ams_id, slot_id: t.slot_id } : { ...UNUSED })),
    auto_bed_leveling: p.bedLeveling ? 2 : 0,
    nozzle_offset_cali: p.dualNozzle ? 2 : 0,
    cfg: '0',
    extrude_cali_flag: 0,
  };
}
