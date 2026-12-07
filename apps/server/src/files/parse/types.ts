import type { SlicedFileMeta } from '@printhub/shared';

export interface ParsedFile {
  meta: SlicedFileMeta;
  /** Plate index → image bytes, already decoded. */
  thumbnails: Map<number, { type: 'png' | 'jpg'; data: Buffer }>;
}

/** Thrown for files Printhub can't use; the message is user-facing upload copy. */
export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParseError';
  }
}

export const UNSUPPORTED_UPLOAD = 'Upload a sliced file: .gcode or .gcode.3mf';
export const UNSLICED_3MF =
  "This 3MF isn't sliced. Slice it in Bambu Studio or OrcaSlicer and export the sliced file (.gcode.3mf)";
