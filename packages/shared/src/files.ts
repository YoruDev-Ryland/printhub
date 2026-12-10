import { z } from 'zod';

export const FileKindSchema = z.enum(['gcode', 'gcode.3mf']);
export type FileKind = z.infer<typeof FileKindSchema>;

export const SlicedFilamentSchema = z.object({
  /** 1-based project filament id (slicer numbering). */
  id: z.number().int().min(1),
  /** Upper-case type, e.g. "PLA". */
  material: z.string().nullable(),
  colorHex: z.string().regex(/^#[0-9a-f]{6}$/).nullable(),
  grams: z.number().min(0).nullable(),
  /** Printer tool index that prints it; Bambu dual: filament_maps 2 -> 0 (right), 1 -> 1 (left). */
  tool: z.number().int().min(0).nullable(),
  /** Bambu filament product id (e.g. GFA00), for mapping. */
  trayInfoIdx: z.string().nullable(),
});
export type SlicedFilament = z.infer<typeof SlicedFilamentSchema>;

export const SlicedPlateSchema = z.object({
  index: z.number().int().min(1),
  estimatedS: z.number().min(0).nullable(),
  weightG: z.number().min(0).nullable(),
  /** Only filaments used on this plate. */
  filaments: z.array(SlicedFilamentSchema),
  /** Per printer tool, index = tool. */
  nozzleDiametersMm: z.array(z.number().positive()),
  thumbnail: z.enum(['png', 'jpg']).nullable(),
});
export type SlicedPlate = z.infer<typeof SlicedPlateSchema>;

export const SlicedFileMetaSchema = z.object({
  kind: FileKindSchema,
  /** "Bambu Lab H2C", "Flashforge Creator 5 Pro" */
  printerModel: z.string().nullable(),
  /** Bambu model_id, e.g. "O1C2" */
  printerModelId: z.string().nullable(),
  /** "OrcaSlicer 2.3.1", "BambuStudio 02.05.00.66" */
  slicer: z.string().nullable(),
  projectFilamentCount: z.number().int().min(0),
  plates: z.array(SlicedPlateSchema).min(1),
});
export type SlicedFileMeta = z.infer<typeof SlicedFileMetaSchema>;

export interface FileSummary {
  id: string;
  name: string;
  sizeBytes: number;
  createdAt: number;
  meta: SlicedFileMeta;
  /** Who uploaded it; null when the list is older than shared files. */
  owner?: { id: string; username: string };
  /** The caller uploaded it. */
  mine?: boolean;
  /** The caller may delete it: their own file, or any file for a site admin. */
  canDelete?: boolean;
  /** How many prints of this exact file (by content, whoever uploaded it) Printhub has started. */
  printCount?: number;
  /** Epoch ms of the latest of those prints. */
  lastPrintedAt?: number | null;
}

/** What `GET /api/files/storage` answers: how much room uploads and timelapses take on the Printhub server. */
export interface StorageView {
  files: { bytes: number; count: number };
  timelapses: { bytes: number; count: number };
  /** Uploads per person, largest first. */
  byUser: { userId: string; username: string; bytes: number; count: number }[];
  /** The disk Printhub keeps its data on; null when the server cannot tell. */
  disk: { freeBytes: number; totalBytes: number } | null;
}

export const CompatIssueSchema = z.object({ code: z.string(), message: z.string() });
export type CompatIssue = z.infer<typeof CompatIssueSchema>;

export interface CheckResult {
  blocks: CompatIssue[];
  warnings: CompatIssue[];
  /** One entry per project filament id 1..projectFilamentCount: the slot id, or null (unused or unmapped). */
  mapping: (string | null)[];
  /** False when the mapping is fixed by the printer (Moonraker tools); the UI shows it read-only. */
  mappingEditable: boolean;
  needsBedClearConfirm: boolean;
  /** The caller is an owner of the printer. */
  canOverrideWarnings: boolean;
  /** A print by this caller on this printer would wait for an owner's approval. */
  needsApproval: boolean;
}

export const PrintRequestBodySchema = z
  .object({
    fileId: z.string().min(1).max(64),
    plate: z.number().int().min(1).max(64),
    /** Omitted = the proposed mapping. */
    mapping: z.array(z.string().max(64).nullable()).max(64).optional(),
    bedLeveling: z.boolean().default(true),
    /** Omitted = the printer's setting decides. */
    timelapse: z.boolean().optional(),
    confirmBedClear: z.boolean().default(false),
    acceptWarnings: z.boolean().default(false),
  })
  .strict();
export type PrintRequestBody = z.infer<typeof PrintRequestBodySchema>;
