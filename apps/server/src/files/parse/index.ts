import { parse3mf } from './threemf.js';
import { parseGcode } from './gcode.js';
import { ParseError, UNSUPPORTED_UPLOAD, type ParsedFile } from './types.js';

export { ParseError, type ParsedFile } from './types.js';
export { parse3mf, parseGcode };

/** Chooses the parser by the uploaded file's original name. */
export async function parseSlicedFile(path: string, originalName: string): Promise<ParsedFile> {
  const name = originalName.toLowerCase();
  if (name.endsWith('.3mf')) return parse3mf(path);
  if (name.endsWith('.gcode') || name.endsWith('.gco') || name.endsWith('.g')) return parseGcode(path);
  throw new ParseError(UNSUPPORTED_UPLOAD);
}
