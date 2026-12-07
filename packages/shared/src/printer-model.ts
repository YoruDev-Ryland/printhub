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
  feedsTool: z.number().int().min(0).nullable(),
  active: z.boolean(),
});
export type FilamentSlot = z.infer<typeof FilamentSlotSchema>;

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
    bed: TempSchema.nullable(),
    chamber: TempSchema.nullable(),
    job: JobProgressSchema.nullable(),
    error: PrinterErrorSchema.nullable(),
    fans: z.array(FanSchema),
    /** Print speed factor in percent (10-300); null when unknown. */
    speedFactorPct: z.number().min(0).nullable(),
    /** Chamber light on/off; null when the printer has none or it is unknown. */
    light: z.boolean().nullable(),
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
