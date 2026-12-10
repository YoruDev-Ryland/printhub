import { z } from 'zod';

export const PrinterStateSchema = z.enum(['offline', 'idle', 'printing', 'paused', 'error', 'finished']);
export type PrinterState = z.infer<typeof PrinterStateSchema>;

export const TempSchema = z.object({ current: z.number(), target: z.number().nullable() });
export type Temp = z.infer<typeof TempSchema>;

export const ToolSchema = z.object({
  index: z.number().int().min(0),
  label: z.string(),
  nozzleDiameterMm: z.number().positive().nullable(),
  temp: TempSchema,
  active: z.boolean(),
  slotId: z.string().nullable(),
});
export type Tool = z.infer<typeof ToolSchema>;

export const FilamentSlotSchema = z.object({
  id: z.string(),
  source: z.object({
    kind: z.enum(['ams', 'external', 'toolhead']),
    unit: z.number().int().min(0),
  }),
  material: z.string().nullable(),
  colorHex: z.string().regex(/^#[0-9a-f]{6}$/i).nullable(),
  remainingPct: z.number().min(0).max(100).nullable(),
  /** Grams left on the spool and the spool's full weight, when Printhub keeps count of it; null otherwise. */
  remainingG: z.number().min(0).nullable().optional(),
  capacityG: z.number().positive().nullable().optional(),
  /** e.g. "PLA Matte"; null when unknown. */
  brand: z.string().max(64).nullable().default(null), // absent from agents older than the filament brand
  feedsTool: z.number().int().min(0).nullable(),
  active: z.boolean(),
});
export type FilamentSlot = z.infer<typeof FilamentSlotSchema>;

/** More than any printer has: AMS units per printer, and hotends it reports at once (nozzles plus a rack). */
export const MAX_FILAMENT_UNITS = 16;
export const MAX_HOTENDS = 32;

/** One AMS unit's own readings, keyed like its slots' `source.unit`. */
export const FilamentUnitSchema = z.object({
  unit: z.number().int().min(0),
  /** Relative humidity in percent; null when the unit doesn't report it. */
  humidityPct: z.number().min(0).max(100).nullable(),
  /** Coarse humidity level, 1 (dry) to 5 (wet); null when not reported. */
  humidityLevel: z.number().int().min(1).max(5).nullable(),
  tempC: z.number().nullable(),
});
export type FilamentUnit = z.infer<typeof FilamentUnitSchema>;

/** A hotend the printer reports by serial number: mounted on a nozzle position or parked in a hotend rack. */
export const HotendSchema = z.object({
  serial: z.string().min(1).max(64),
  /** Mounted on the tool with this index, or null when parked in the rack. */
  mountedOn: z.number().int().min(0).nullable(),
  /** The printer's type code, e.g. "HS01". */
  typeCode: z.string().max(16).nullable(),
  diameterMm: z.number().positive().nullable(),
  /** The hotend's own print-time counter, in seconds; null when the firmware doesn't report it. */
  runtimeS: z.number().int().min(0).nullable(),
  /** Filament preset last used in this hotend, e.g. "GFG02". */
  filamentId: z.string().max(32).nullable(),
  colorHex: z.string().regex(/^#[0-9a-f]{6}$/i).nullable(),
  /** Values the printer reports whose meaning isn't documented, kept as reported. */
  raw: z.object({ tm: z.number().nullable(), wear: z.number().nullable(), stat: z.number().nullable() }),
});
export type Hotend = z.infer<typeof HotendSchema>;

export const JobProgressSchema = z.object({
  fileName: z.string(),
  progressPct: z.number().min(0).max(100),
  layer: z.number().int().min(0).nullable(),
  totalLayers: z.number().int().min(0).nullable(),
  zMm: z.number().nullable(),
  /** null when the printer doesn't report it (Bambu). */
  elapsedS: z.number().min(0).nullable(),
  remainingS: z.number().min(0).nullable(),
  filamentUsedG: z.number().min(0).nullable(),
});
export type JobProgress = z.infer<typeof JobProgressSchema>;

export const PrinterErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  action: z.string().nullable(),
});
export type PrinterError = z.infer<typeof PrinterErrorSchema>;
/** The printer refused Printhub's credentials: the snapshot says nothing about the print itself. */
export const AUTH_ERROR_CODE = 'AUTH';

export const FanSchema = z.object({ id: z.string(), label: z.string(), pct: z.number().min(0).max(100) });
export type Fan = z.infer<typeof FanSchema>;

export const PrinterInfoSchema = z.object({
  firmware: z.string().nullable(),
  latencyMs: z.number().min(0).nullable(),
  /** "Bambu Lab H2C"; null when unknown. */
  model: z.string().nullable().default(null), // absent from agents that don't announce the print feature
});
export type PrinterInfo = z.infer<typeof PrinterInfoSchema>;

/** A temperature reading beside the heaters, e.g. the mainboard or a chamber probe. */
export const SensorSchema = z.object({ id: z.string().max(64), label: z.string().max(64), tempC: z.number() });
export type Sensor = z.infer<typeof SensorSchema>;

export const MAX_MACROS = 300;
export const MAX_PRINT_OBJECTS = 200;
export const MAX_SENSORS = 32;

/** One part on the bed of the running print, which can be left out while the rest carries on. */
export const PrintObjectSchema = z.object({
  name: z.string().min(1).max(128),
  excluded: z.boolean(),
  /** The printer is working on it right now. */
  current: z.boolean(),
  /** Where it sits on the bed, in millimetres: [minX, minY, maxX, maxY]; null when unknown. */
  box: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
});
export type PrintObject = z.infer<typeof PrintObjectSchema>;

export const AxisSchema = z.enum(['x', 'y', 'z']);
export type Axis = z.infer<typeof AxisSchema>;
/** The furthest one jog may move an axis, in millimetres. */
export const JOG_MAX_MM = 100;

const xyz = z.tuple([z.number(), z.number(), z.number()]);
/** Where the toolhead is and how far each axis travels, in millimetres. */
export const MotionSchema = z.object({
  /** [x, y, z]; null while a print runs or before the printer has reported it. */
  position: xyz.nullable(),
  homed: z.object({ x: z.boolean(), y: z.boolean(), z: z.boolean() }),
  /** The ends of each axis as [x, y, z]; null when unknown. */
  min: xyz.nullable(),
  max: xyz.nullable(),
});
export type Motion = z.infer<typeof MotionSchema>;

export const BED_MESH_MAX_SIDE = 64;
/** The bed's measured height map: how far each probed point sits above (+) or below (-) flat, in millimetres. */
export const BedMeshSchema = z.object({
  profile: z.string().max(64).nullable(),
  /** The bed positions of the first and last probed point, [x, y]. */
  min: z.tuple([z.number(), z.number()]),
  max: z.tuple([z.number(), z.number()]),
  /** Rows from the front of the bed (lowest y) to the back, each from left (lowest x) to right. */
  points: z.array(z.array(z.number()).min(2).max(BED_MESH_MAX_SIDE)).min(2).max(BED_MESH_MAX_SIDE),
});
export type BedMesh = z.infer<typeof BedMeshSchema>;

/** One line of a printer's console: a command sent to it, or what it answered. */
export const ConsoleLineSchema = z.object({
  /** Epoch ms. */
  t: z.number(),
  kind: z.enum(['command', 'response']),
  text: z.string().max(2000),
});
export type ConsoleLine = z.infer<typeof ConsoleLineSchema>;
/** How many console lines are kept per printer. */
export const CONSOLE_MAX_LINES = 300;

export const CapabilitiesSchema = z.object({
  cameras: z.array(z.object({ id: z.string(), label: z.string() })),
  /** Why a camera isn't shown, e.g. "Enable LAN Only Liveview on the printer"; null when there is nothing to say. */
  cameraHint: z.string().nullable().default(null), // absent from agents older than the camera hint
  chamberTemp: z.boolean(),
  light: z.boolean(),
  speedProfiles: z.boolean(),
  commands: z.object({
    pauseResume: z.boolean(),
    cancel: z.boolean(),
    estop: z.boolean(),
    setTemps: z.boolean(),
    upload: z.boolean(),
    start: z.boolean(),
    setFan: z.boolean(),
    setSpeed: z.boolean(),
    setLight: z.boolean(),
    // The two below are absent from agents older than the console.
    /** Free-form G-code and macros. */
    gcode: z.boolean().optional(),
    excludeObject: z.boolean().optional(),
    /** Homing and moving the axes; absent from agents older than motion controls. */
    jog: z.boolean().optional(),
  }),
  /** e.g. "Needs Bambu Developer Mode" */
  readOnlyReason: z.string().nullable(),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

export const PrinterSnapshotSchema = z
  .object({
    printerId: z.string(),
    state: PrinterStateSchema,
    bedClear: z.boolean(),
    tools: z.array(ToolSchema),
    slots: z.array(FilamentSlotSchema),
    filamentUnits: z.array(FilamentUnitSchema).max(MAX_FILAMENT_UNITS).default([]), // absent from agents older than unit readings
    hotends: z.array(HotendSchema).max(MAX_HOTENDS).default([]), // absent from agents older than hotend tracking
    bed: TempSchema.nullable(),
    chamber: TempSchema.nullable(),
    job: JobProgressSchema.nullable(),
    error: PrinterErrorSchema.nullable(),
    fans: z.array(FanSchema),
    /** Print speed factor in percent (10-300); null when unknown. */
    speedFactorPct: z.number().min(0).nullable(),
    /** Chamber light on/off; null when the printer has none or it is unknown. */
    light: z.boolean().nullable(),
    /** Names of the macros the printer offers, e.g. "LOAD_FILAMENT". Absent from agents older than the console. */
    macros: z.array(z.string().min(1).max(64)).max(MAX_MACROS).optional(),
    /** The parts of the running print, when the printer can leave single ones out. */
    objects: z.array(PrintObjectSchema).max(MAX_PRINT_OBJECTS).optional(),
    sensors: z.array(SensorSchema).max(MAX_SENSORS).optional(),
    motion: MotionSchema.optional(),
    /** The height map in use; absent when the printer has none loaded. */
    bedMesh: BedMeshSchema.optional(),
    info: PrinterInfoSchema,
    capabilities: CapabilitiesSchema,
    updatedAt: z.iso.datetime(),
  })
  .superRefine((snap, ctx) => {
    const ids = new Set(snap.slots.map((s) => s.id));
    snap.tools.forEach((tool, i) => {
      if (tool.slotId !== null && !ids.has(tool.slotId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Tool references unknown slot "${tool.slotId}"`,
          path: ['tools', i, 'slotId'],
        });
      }
    });
  });
export type PrinterSnapshot = z.infer<typeof PrinterSnapshotSchema>;

/** What `GET /api/printers/:id/console` answers. */
export interface ConsoleView {
  lines: ConsoleLine[];
}

/** A spool as a person sets it on a slot (`PUT /api/printers/:id/spools/:slotId`). Null leaves the printer's report. */
export const SpoolInputSchema = z
  .object({
    material: z.string().trim().min(1).max(32).nullable(),
    colorHex: z.string().regex(/^#[0-9a-f]{6}$/i).nullable(),
    brand: z.string().trim().min(1).max(64).nullable(),
    /** Grams of filament on the spool when full. */
    capacityG: z.number().min(1).max(100_000),
    remainingG: z.number().min(0).max(100_000),
  })
  .refine((v) => v.remainingG <= v.capacityG, { message: 'A spool cannot hold more than its full weight', path: ['remainingG'] });
export type SpoolInput = z.infer<typeof SpoolInputSchema>;
/** The full weight a new spool is assumed to have. */
export const DEFAULT_SPOOL_G = 1000;
