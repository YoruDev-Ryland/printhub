import { Readable } from 'node:stream';
import yauzl from 'yauzl';
import { SlicedFileMetaSchema, type SlicedFilament, type SlicedPlate } from '@printhub/shared';
import { ParseError, UNSLICED_3MF, type ParsedFile } from './types.js';

const MAX_ENTRIES = 5000;
const MAX_SLICE_INFO_BYTES = 4 * 1024 * 1024;
const MAX_SETTINGS_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MODEL_PREFIX_BYTES = 64 * 1024;
const MAX_IMAGES = 64;
/** Total bytes of thumbnails held in memory at once. */
const IMAGE_BUDGET_BYTES = 32 * 1024 * 1024;

interface Contents {
  sliceInfo: string | null;
  projectSettings: string | null;
  model: string | null;
  gcodePlates: Set<number>;
  images: Map<number, Buffer>;
}

type Overflow = 'fail' | 'skip' | 'prefix';

/** Reads a stream into memory. Past `cap`: `fail` rejects, `skip` resolves null, `prefix` resolves the first `cap` bytes. */
function collect(stream: Readable, cap: number, overflow: Overflow): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap) {
        stream.destroy();
        if (overflow === 'fail') done(() => reject(new ParseError(UNSLICED_3MF)));
        else if (overflow === 'skip') done(() => resolve(null));
        else {
          chunks.push(chunk);
          done(() => resolve(Buffer.concat(chunks).subarray(0, cap)));
        }
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => done(() => resolve(Buffer.concat(chunks))));
    stream.on('error', () => done(() => reject(new ParseError(UNSLICED_3MF))));
    stream.on('close', () => done(() => reject(new ParseError(UNSLICED_3MF))));
  });
}

/**
 * Reads the few entries we care about into memory. Entries are matched by name only to decide what
 * to read; nothing is ever extracted to disk.
 */
function readContents(path: string): Promise<Contents> {
  return new Promise((resolve, reject) => {
    const out: Contents = {
      sliceInfo: null,
      projectSettings: null,
      model: null,
      gcodePlates: new Set(),
      images: new Map(),
    };
    yauzl.open(path, { lazyEntries: true, validateEntrySizes: true, decodeStrings: true }, (err, zip) => {
      if (err || !zip) {
        // Zip-format errors carry no errno code; I/O errors (ENOENT, EACCES) propagate unchanged.
        const io = err && typeof (err as NodeJS.ErrnoException).code === 'string';
        reject(io ? err : new ParseError(UNSLICED_3MF));
        return;
      }
      const fail = (): void => {
        zip.close();
        reject(new ParseError(UNSLICED_3MF));
      };
      if (zip.entryCount > MAX_ENTRIES) return fail();

      let imageBytes = 0;
      type Want = { cap: number; overflow: Overflow; store: (data: Buffer) => void };
      const wanted = (entry: yauzl.Entry): Want | null => {
        const name = entry.fileName;
        if (name === 'Metadata/slice_info.config')
          return { cap: MAX_SLICE_INFO_BYTES, overflow: 'fail', store: (d) => (out.sliceInfo = d.toString('utf8')) };
        if (name === 'Metadata/project_settings.config')
          return { cap: MAX_SETTINGS_BYTES, overflow: 'fail', store: (d) => (out.projectSettings = d.toString('utf8')) };
        if (name === '3D/3dmodel.model')
          return { cap: MODEL_PREFIX_BYTES, overflow: 'prefix', store: (d) => (out.model = d.toString('utf8')) };
        const png = /^Metadata\/plate_(\d{1,4})\.png$/.exec(name);
        if (png && out.images.size < MAX_IMAGES && imageBytes + entry.uncompressedSize <= IMAGE_BUDGET_BYTES) {
          return {
            cap: MAX_IMAGE_BYTES,
            overflow: 'skip',
            store: (d) => {
              imageBytes += d.length;
              out.images.set(Number(png[1]), d);
            },
          };
        }
        return null;
      };

      zip.on('error', fail);
      zip.on('end', () => {
        zip.close();
        resolve(out);
      });
      zip.on('entry', (entry: yauzl.Entry) => {
        const gcode = /^Metadata\/plate_(\d{1,4})\.gcode$/.exec(entry.fileName);
        if (gcode) out.gcodePlates.add(Number(gcode[1]));
        const want = wanted(entry);
        if (!want) return zip.readEntry();
        if (want.overflow === 'fail' && entry.uncompressedSize > want.cap) return fail();
        if (want.overflow === 'skip' && entry.uncompressedSize > want.cap) return zip.readEntry();
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return fail();
          collect(stream, want.cap, want.overflow).then(
            (data) => {
              if (data) want.store(data);
              zip.readEntry();
            },
            () => fail(),
          );
        });
      });
      zip.readEntry();
    });
  });
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Linear attribute scan: `key="value"` pairs, either quote style. */
function attrs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[\s/]/.test(text[i]!)) i++;
    const keyStart = i;
    while (i < text.length && !/[\s=/]/.test(text[i]!)) i++;
    const key = text.slice(keyStart, i);
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (text[i] !== '=') {
      if (i === keyStart) i++;
      continue;
    }
    i++;
    while (i < text.length && /\s/.test(text[i]!)) i++;
    const q = text[i];
    if (q !== '"' && q !== "'") continue;
    const end = text.indexOf(q, i + 1);
    if (end < 0) break;
    if (key) out[key] = decodeEntities(text.slice(i + 1, end));
    i = end + 1;
  }
  return out;
}

interface RawPlate {
  meta: Record<string, string>;
  filaments: Record<string, string>[];
}

/**
 * Reads the flat shape of slice_info.config with one forward pass over its tags (no regex
 * backtracking, no entity expansion). An unterminated tag ends the scan.
 */
function readSliceInfo(xml: string): { client: Record<string, string>; plates: RawPlate[] } {
  const client: Record<string, string> = {};
  const plates: RawPlate[] = [];
  let current: RawPlate | null = null;
  let i = 0;
  while (true) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    const gt = xml.indexOf('>', lt);
    if (gt < 0) break;
    i = gt + 1;
    const body = xml.slice(lt + 1, gt);
    if (body.startsWith('?') || body.startsWith('!')) continue;
    const nameEnd = body.search(/[\s/]/);
    const name = nameEnd < 0 ? body : body.slice(0, nameEnd);
    const rest = nameEnd < 0 ? '' : body.slice(nameEnd);
    if (name === 'plate') {
      current = { meta: {}, filaments: [] };
      plates.push(current);
    } else if (name === '/plate') {
      current = null;
    } else if (name === 'metadata' && current) {
      const a = attrs(rest);
      if (a.key) current.meta[a.key] = a.value ?? '';
    } else if (name === 'filament' && current) {
      current.filaments.push(attrs(rest));
    } else if (name === 'header_item' && !current) {
      const a = attrs(rest);
      if (a.key) client[a.key] = a.value ?? '';
    }
  }
  return { client, plates };
}

const num = (v: string | undefined): number | null => {
  if (v === undefined || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

function normalizeColor(value: string | undefined): string | null {
  const m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(value ?? '');
  return m ? `#${m[1]!.toLowerCase()}` : null;
}

function readSettings(json: string | null): { printerModel: string | null; filamentColours: number } {
  if (json === null) return { printerModel: null, filamentColours: 0 };
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== 'object' || parsed === null) return { printerModel: null, filamentColours: 0 };
    const o = parsed as Record<string, unknown>;
    return {
      printerModel: typeof o.printer_model === 'string' && o.printer_model ? o.printer_model : null,
      filamentColours: Array.isArray(o.filament_colour) ? o.filament_colour.length : 0,
    };
  } catch {
    return { printerModel: null, filamentColours: 0 };
  }
}

function readSlicer(model: string | null, clientVersion: string | undefined): string | null {
  let app: string | undefined;
  const at = model ? model.indexOf('name="Application"') : -1;
  if (model && at >= 0) {
    const open = model.indexOf('>', at);
    const close = open < 0 ? -1 : model.indexOf('<', open);
    if (close > open) app = model.slice(open + 1, close).trim();
  }
  if (app) return app.replace(/-(?=\d)/, ' ');
  return clientVersion ? `BambuStudio ${clientVersion}` : null;
}

export async function parse3mf(path: string): Promise<ParsedFile> {
  const contents = await readContents(path);
  if (contents.sliceInfo === null || contents.gcodePlates.size === 0) throw new ParseError(UNSLICED_3MF);

  const { client, plates: rawPlates } = readSliceInfo(contents.sliceInfo);
  const settings = readSettings(contents.projectSettings);

  const plates: SlicedPlate[] = [];
  const thumbnails: ParsedFile['thumbnails'] = new Map();
  let maxFilamentId = 0;
  let modelId: string | null = null;

  for (const raw of rawPlates) {
    const index = num(raw.meta.index);
    if (index === null || !Number.isInteger(index) || index < 1 || !contents.gcodePlates.has(index)) continue;
    if (plates.some((p) => p.index === index)) continue;
    modelId ??= raw.meta.printer_model_id || null;

    const nozzleDiametersMm = (raw.meta.nozzle_diameters ?? '')
      .split(/[,;\s]+/)
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0);
    const dual = nozzleDiametersMm.length > 1;
    const maps = (raw.meta.filament_maps ?? '').split(/\s+/).filter(Boolean).map(Number);

    const filaments: SlicedFilament[] = [];
    for (const f of raw.filaments) {
      const id = Number(f.id);
      if (!Number.isInteger(id) || id < 1) continue;
      maxFilamentId = Math.max(maxFilamentId, id);
      // Bambu dual nozzle: filament_maps 2 = right = tool 0, 1 = left = tool 1.
      const tool = dual ? (maps[id - 1] === 1 ? 1 : 0) : 0;
      filaments.push({
        id,
        material: f.type ? f.type.toUpperCase() : null,
        colorHex: normalizeColor(f.color),
        grams: num(f.used_g),
        tool,
        trayInfoIdx: f.tray_info_idx || null,
      });
    }

    const image = contents.images.get(index);
    if (image) thumbnails.set(index, { type: 'png', data: image });
    plates.push({
      index,
      estimatedS: num(raw.meta.prediction),
      weightG: num(raw.meta.weight),
      filaments,
      nozzleDiametersMm,
      thumbnail: image ? 'png' : null,
    });
  }
  if (plates.length === 0) throw new ParseError(UNSLICED_3MF);

  const parsed = SlicedFileMetaSchema.safeParse({
    kind: 'gcode.3mf',
    printerModel: settings.printerModel,
    printerModelId: modelId,
    slicer: readSlicer(contents.model, client['X-BBL-Client-Version']),
    projectFilamentCount: settings.filamentColours > 0 ? settings.filamentColours : maxFilamentId,
    plates,
  });
  if (!parsed.success) throw new ParseError(UNSLICED_3MF);
  const meta = parsed.data;
  return { meta, thumbnails };
}
