export type SimProfileId = 'creator5pro' | 'h2c' | 'p2s';

export interface SimSlotDef {
  id: string;
  kind: 'ams' | 'toolhead';
  unit: number;
  material: string;
  colorHex: string;
  remainingPct: number;
  feedsTool: number;
}

export interface SimProfile {
  id: SimProfileId;
  nozzleDiameterMm: number;
  toolLabels: string[];
  /** Slot each tool is currently fed from (index = tool index). */
  toolSlotIds: string[];
  slots: SimSlotDef[];
  chamber: boolean;
  cameras: { id: string; label: string }[];
  light: boolean;
  fans: { id: string; label: string }[];
  firmware: string;
  /** Reported as info.model. */
  model: string;
  speedProfiles: boolean;
  /** Tools that extrude during the simulated job. */
  jobTools: number[];
  job: { fileName: string; totalLayers: number; durationS: number; filamentG: number };
  /** Wording for runout errors. */
  slotNoun: 'AMS slot' | 'toolhead';
}

/**
 * go2rtc source for the sim cameras: ffmpeg's virtual test pattern, 1280x720, as MJPEG.
 * Syntax per go2rtc `ffmpeg:virtual?video[=testsrc|testsrc2]&size=...#video=<codec>`.
 * MJPEG, not H.264: go2rtc's ffmpeg H.264 output is pushed through go2rtc's own RTSP server, which Printhub
 * keeps disabled ("exec: rtsp module disabled"); the MJPEG output is a pipe. Verified against go2rtc 1.10.0.
 * Real printer cameras (Moonraker webcams) are MJPEG too, so the sims exercise the same path.
 */
export const SIM_CAMERA_SOURCE = 'ffmpeg:virtual?video=testsrc2&size=1280x720#video=mjpeg';

/** Typical print temperatures per material: nozzle / bed. */
export const MATERIAL_TEMPS: Record<string, { nozzle: number; bed: number }> = {
  PLA: { nozzle: 220, bed: 60 },
  PETG: { nozzle: 250, bed: 80 },
};

const amsSlots = (unit: number, defs: [string, string, number][], feeds: number): SimSlotDef[] =>
  defs.map(([material, colorHex, remainingPct], i) => ({
    id: `ams${unit}-${i}`,
    kind: 'ams',
    unit,
    material,
    colorHex,
    remainingPct,
    feedsTool: feeds,
  }));

const creatorColours: [string, string, number][] = [
  ['PLA', '#e8e8e8', 82],
  ['PLA', '#d9381e', 64],
  ['PETG', '#1f6feb', 91],
  ['PLA', '#202020', 47],
];

export const SIM_PROFILES: Record<SimProfileId, SimProfile> = {
  creator5pro: {
    id: 'creator5pro',
    nozzleDiameterMm: 0.4,
    toolLabels: ['T0', 'T1', 'T2', 'T3'],
    toolSlotIds: ['t0', 't1', 't2', 't3'],
    slots: creatorColours.map(([material, colorHex, remainingPct], i) => ({
      id: `t${i}`,
      kind: 'toolhead',
      unit: i,
      material,
      colorHex,
      remainingPct,
      feedsTool: i,
    })),
    chamber: true,
    cameras: [
      { id: 'chamber', label: 'Chamber' },
      { id: 'toolheads', label: 'Toolheads' },
    ],
    light: true,
    fans: [{ id: 'part', label: 'Part' }, { id: 'aux', label: 'Aux' }],
    firmware: 'Sim Kalico',
    model: 'Flashforge Creator 5 Pro',
    speedProfiles: false,
    jobTools: [0, 1],
    job: { fileName: 'dual-colour-bracket.gcode', totalLayers: 240, durationS: 240, filamentG: 38 },
    slotNoun: 'toolhead',
  },
  h2c: {
    id: 'h2c',
    nozzleDiameterMm: 0.4,
    /** Same numbering as the Bambu driver: extruder 0 is the right nozzle. */
    toolLabels: ['Right', 'Left'],
    toolSlotIds: ['ams0-0', 'ams1-0'],
    slots: [
      ...amsSlots(
        0,
        [
          ['PLA', '#f5f5f5', 88],
          ['PLA', '#ff7a1a', 72],
          ['PETG', '#2ecc71', 55],
          ['PLA', '#111111', 93],
        ],
        0,
      ),
      ...amsSlots(
        1,
        [
          ['PLA', '#3a86ff', 66],
          ['PLA', '#ffd60a', 80],
          ['PETG', '#9b5de5', 38],
          ['PLA', '#8d99ae', 71],
        ],
        1,
      ),
    ],
    chamber: true,
    cameras: [{ id: 'chamber', label: 'Chamber' }],
    light: true,
    fans: [{ id: 'part', label: 'Part' }, { id: 'aux', label: 'Aux' }, { id: 'chamber', label: 'Chamber' }],
    firmware: 'Sim Bambu',
    model: 'Bambu Lab H2C',
    speedProfiles: true,
    jobTools: [0, 1],
    job: { fileName: 'benchy-two-tone.3mf', totalLayers: 300, durationS: 300, filamentG: 52 },
    slotNoun: 'AMS slot',
  },
  p2s: {
    id: 'p2s',
    nozzleDiameterMm: 0.4,
    toolLabels: ['Nozzle'],
    toolSlotIds: ['ams0-2'],
    slots: amsSlots(
      0,
      [
        ['PLA', '#f5f5f5', 90],
        ['PLA', '#d62828', 74],
        ['PETG', '#f77f00', 58],
        ['PLA', '#222222', 85],
      ],
      0,
    ),
    chamber: false,
    cameras: [{ id: 'chamber', label: 'Chamber' }],
    light: true,
    fans: [{ id: 'part', label: 'Part' }, { id: 'aux', label: 'Aux' }],
    firmware: 'Sim Bambu',
    model: 'Bambu Lab P2S',
    speedProfiles: true,
    jobTools: [0],
    job: { fileName: 'cable-organiser.3mf', totalLayers: 180, durationS: 180, filamentG: 21 },
    slotNoun: 'AMS slot',
  },
};
