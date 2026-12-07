import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ParseError, parseSlicedFile } from '../src/files/parse/index.js';
import {
  buildH2cTwoPlate3mf,
  buildHugeSliceInfoZip,
  buildRawSliceInfo3mf,
  buildNotAZip,
  buildP2sSinglePlate3mf,
  buildTraversalZip,
  buildUnsliced3mf,
} from './support/sliced-fixtures.js';

const UNSLICED =
  "This 3MF isn't sliced. Slice it in Bambu Studio or OrcaSlicer and export the sliced file (.gcode.3mf)";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ph-3mf-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('3MF parsing', () => {
  it('parses an H2C 3MF', async () => {
    const path = await buildH2cTwoPlate3mf(dir);
    const { meta, thumbnails } = await parseSlicedFile(path, 'part.gcode.3mf');
    expect(meta.kind).toBe('gcode.3mf');
    expect(meta.printerModel).toBe('Bambu Lab H2C');
    expect(meta.printerModelId).toBe('O1C2');
    expect(meta.slicer).toBe('BambuStudio 02.05.00.66');
    expect(meta.projectFilamentCount).toBe(4);
    expect(meta.plates.map((p) => p.index)).toEqual([1, 2]);
    const p1 = meta.plates[0]!;
    expect(p1.estimatedS).toBe(5123);
    expect(p1.weightG).toBe(42.1);
    expect(p1.nozzleDiametersMm).toEqual([0.4, 0.4]);
    expect(p1.filaments).toEqual([
      { id: 1, material: 'PLA', colorHex: '#ffffff', grams: 9.58, tool: 1, trayInfoIdx: 'GFA00' },
      { id: 2, material: 'PETG', colorHex: '#00ae42', grams: 32.52, tool: 0, trayInfoIdx: 'GFG00' },
    ]);
    expect(meta.plates.map((p) => p.thumbnail)).toEqual(['png', 'png']);
    expect([...thumbnails.keys()]).toEqual([1, 2]);
    expect(thumbnails.get(1)!.data.subarray(1, 4).toString()).toBe('PNG');
  });

  it('parses a single-nozzle P2S 3MF with tool 0', async () => {
    const path = await buildP2sSinglePlate3mf(dir);
    const { meta } = await parseSlicedFile(path, 'p2s.gcode.3mf');
    expect(meta.printerModelId).toBe('N7');
    expect(meta.plates[0]!.estimatedS).toBe(1800);
    expect(meta.plates[0]!.filaments.map((f) => f.tool)).toEqual([0]);
    expect(meta.projectFilamentCount).toBe(1);
  });

  it('rejects an unsliced 3MF with the exact copy', async () => {
    const path = await buildUnsliced3mf(dir);
    await expect(parseSlicedFile(path, 'x.3mf')).rejects.toThrow(new ParseError(UNSLICED));
  });

  it('rejects a non-zip .3mf', async () => {
    const path = await buildNotAZip(dir);
    await expect(parseSlicedFile(path, 'fake.3mf')).rejects.toThrow(new ParseError(UNSLICED));
  });

  // yauzl itself refuses such names, so the file is rejected and nothing is extracted.
  it('an entry named ../../evil is never written anywhere', async () => {
    const path = await buildTraversalZip(dir);
    const before = (await readdir(dir)).sort();
    await expect(parseSlicedFile(path, 'evil.gcode.3mf')).rejects.toBeInstanceOf(ParseError); // yauzl itself refuses the name
    expect((await readdir(dir)).sort()).toEqual(before);
    expect(await readdir(join(dir, '..')).then((n) => n.includes('evil'))).toBe(false);
  });

  it('an oversized slice_info fails fast', async () => {
    const path = await buildHugeSliceInfoZip(dir);
    const t = Date.now();
    await expect(parseSlicedFile(path, 'huge.gcode.3mf')).rejects.toThrow(new ParseError(UNSLICED));
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('hostile unterminated XML scans in linear time', async () => {
    for (const junk of ['<header_item ', '<plate>', '<metadata a="b" ', 'a'.repeat(12) + ' ']) {
      const path = await buildRawSliceInfo3mf(dir, junk.repeat(Math.ceil(500_000 / junk.length)));
      const t = Date.now();
      await expect(parseSlicedFile(path, 'x.gcode.3mf')).rejects.toBeInstanceOf(ParseError);
      expect(Date.now() - t).toBeLessThan(1000);
    }
  });

  it('a truncated zip is a plain ParseError', async () => {
    const path = await buildH2cTwoPlate3mf(dir);
    const buf = await readFile(path);
    await writeFile(path, buf.subarray(0, buf.length - 40));
    await expect(parseSlicedFile(path, 'x.gcode.3mf')).rejects.toBeInstanceOf(ParseError);
  });

  it('an entry whose data disagrees with its declared size is rejected', async () => {
    const path = await buildH2cTwoPlate3mf(dir);
    const buf = await readFile(path);
    const name = Buffer.from('Metadata/slice_info.config');
    for (let i = 0; i + 46 + name.length <= buf.length; i++) {
      if (buf.readUInt32LE(i) === 0x02014b50 && buf.subarray(i + 46, i + 46 + name.length).equals(name)) {
        buf.writeUInt32LE(buf.readUInt32LE(i + 24) - 10, i + 24);
      }
    }
    await writeFile(path, buf);
    await expect(parseSlicedFile(path, 'x.gcode.3mf')).rejects.toBeInstanceOf(ParseError);
  });

  it('a huge 3dmodel.model does not reject a valid file, and an oversized thumbnail is skipped', async () => {
    const path = await buildH2cTwoPlate3mf(dir, { modelBytes: 9 * 1024 * 1024, plate1PngBytes: 9 * 1024 * 1024 });
    const { meta, thumbnails } = await parseSlicedFile(path, 'x.gcode.3mf');
    expect(meta.plates).toHaveLength(2);
    expect(meta.plates[0]!.thumbnail).toBeNull();
    expect(meta.plates[1]!.thumbnail).toBe('png');
    expect([...thumbnails.keys()]).toEqual([2]);
  });

  it('a missing file propagates the I/O error', async () => {
    await expect(parseSlicedFile(join(dir, 'nope.gcode.3mf'), 'x.gcode.3mf')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
