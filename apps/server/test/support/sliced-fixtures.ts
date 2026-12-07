import { createWriteStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { ZipFile } from 'yazl';

/** A valid w x h solid-colour RGB PNG. */
export function makePng(width: number, height: number, rgb: [number, number, number] = [200, 30, 30]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function writeZip(path: string, entries: { name: string; data: Buffer | string }[]): Promise<string> {
  const zip = new ZipFile();
  for (const e of entries) {
    zip.addBuffer(Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data), e.name, { compress: false });
  }
  const out = createWriteStream(path);
  const done = new Promise<void>((resolve, reject) => {
    out.on('close', resolve);
    out.on('error', reject);
  });
  zip.outputStream.pipe(out);
  zip.end();
  await done;
  return path;
}

interface PlateSpec {
  index: number;
  prediction: string;
  weight: string;
  filamentMaps: string;
  nozzleDiameters: string;
  modelId: string;
  filaments: { id: number; type: string; color: string; usedG: string; trayInfoIdx: string }[];
}

function sliceInfo(plates: PlateSpec[]): string {
  const body = plates
    .map(
      (p) => `  <plate>
    <metadata key="index" value="${p.index}"/>
    <metadata key="printer_model_id" value="${p.modelId}"/>
    <metadata key="nozzle_diameters" value="${p.nozzleDiameters}"/>
    <metadata key="prediction" value="${p.prediction}"/>
    <metadata key="weight" value="${p.weight}"/>
    <metadata key="filament_maps" value="${p.filamentMaps}"/>
    <object identify_id="123" name="Cube &amp; co" skipped="false"/>
${p.filaments
  .map(
    (f) =>
      `    <filament id="${f.id}" tray_info_idx="${f.trayInfoIdx}" type="${f.type}" color="${f.color}" used_m="1.00" used_g="${f.usedG}" group_id="0" nozzle_diameter="0.40"/>`,
  )
  .join('\n')}
  </plate>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <header>
    <header_item key="X-BBL-Client-Type" value="slicer"/>
    <header_item key="X-BBL-Client-Version" value="02.05.00.66"/>
  </header>
${body}
</config>
`;
}

/** H2C, two sliced plates, 4 project filaments; plate 1 uses filaments 1 (left) and 2 (right). */
export async function buildH2cTwoPlate3mf(
  dir: string,
  opts: { modelBytes?: number; plate1PngBytes?: number } = {},
): Promise<string> {
  const settings = {
    printer_model: 'Bambu Lab H2C',
    nozzle_diameter: ['0.4', '0.4'],
    filament_colour: ['#FFFFFF', '#00AE42', '#000000', '#FF0000'],
    filament_type: ['PLA', 'PETG', 'PLA', 'ABS'],
  };
  const plate = (index: number, prediction: string, weight: string, usedG: [string, string]): PlateSpec => ({
    index,
    prediction,
    weight,
    filamentMaps: '1 2',
    nozzleDiameters: '0.4,0.4',
    modelId: 'O1C2',
    filaments: [
      { id: 1, type: 'PLA', color: '#FFFFFF', usedG: usedG[0], trayInfoIdx: 'GFA00' },
      { id: 2, type: 'PETG', color: '#00AE42', usedG: usedG[1], trayInfoIdx: 'GFG00' },
    ],
  });
  return writeZip(join(dir, 'h2c.gcode.3mf'), [
    {
      name: '3D/3dmodel.model',
      data: '<model><metadata name="Application">BambuStudio-02.05.00.66</metadata></model>' + ' '.repeat(opts.modelBytes ?? 0),
    },
    { name: 'Metadata/slice_info.config', data: sliceInfo([plate(1, '5123', '42.10', ['9.58', '32.52']), plate(2, '600', '5.00', ['2.00', '3.00'])]) },
    { name: 'Metadata/project_settings.config', data: JSON.stringify(settings) },
    { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
    { name: 'Metadata/plate_2.gcode', data: 'G28\n' },
    {
      name: 'Metadata/plate_1.png',
      data: opts.plate1PngBytes ? Buffer.concat([makePng(2, 2), Buffer.alloc(opts.plate1PngBytes)]) : makePng(2, 2, [255, 0, 0]),
    },
    { name: 'Metadata/plate_2.png', data: makePng(2, 2, [0, 255, 0]) },
  ]);
}

/** P2S, one sliced plate, single nozzle. */
export async function buildP2sSinglePlate3mf(dir: string): Promise<string> {
  const plate: PlateSpec = {
    index: 1,
    prediction: '1800.00',
    weight: '12.50',
    filamentMaps: '1',
    nozzleDiameters: '0.4',
    modelId: 'N7',
    filaments: [{ id: 1, type: 'PLA', color: '#112233', usedG: '12.50', trayInfoIdx: 'GFA00' }],
  };
  return writeZip(join(dir, 'p2s.gcode.3mf'), [
    { name: 'Metadata/slice_info.config', data: sliceInfo([plate]) },
    { name: 'Metadata/project_settings.config', data: JSON.stringify({ printer_model: 'Bambu Lab P2S', filament_colour: ['#112233'] }) },
    { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
    { name: 'Metadata/plate_1.png', data: makePng(2, 2) },
  ]);
}

/** A project that was never sliced: header-only slice_info and no plate gcode. */
export async function buildUnsliced3mf(dir: string): Promise<string> {
  return writeZip(join(dir, 'unsliced.3mf'), [
    { name: '3D/3dmodel.model', data: '<model/>' },
    { name: 'Metadata/slice_info.config', data: sliceInfo([]) },
    { name: 'Metadata/project_settings.config', data: '{}' },
  ]);
}

/** A 3MF holding an entry named `../../evil` (yazl refuses that name, so the bytes are patched). */
export async function buildTraversalZip(dir: string): Promise<string> {
  const plate: PlateSpec = {
    index: 1,
    prediction: '60',
    weight: '1.00',
    filamentMaps: '1',
    nozzleDiameters: '0.4',
    modelId: 'N7',
    filaments: [{ id: 1, type: 'PLA', color: '#112233', usedG: '1.00', trayInfoIdx: 'GFA00' }],
  };
  const path = await writeZip(join(dir, 'evil.gcode.3mf'), [
    { name: 'xx/xx/evil', data: 'pwned' },
    { name: 'Metadata/slice_info.config', data: sliceInfo([plate]) },
    { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
  ]);
  const buf = await readFile(path);
  const from = Buffer.from('xx/xx/evil');
  const to = Buffer.from('../../evil');
  for (let i = buf.indexOf(from); i !== -1; i = buf.indexOf(from, i + 1)) to.copy(buf, i);
  await writeFile(path, buf);
  return path;
}

/** A ZIP whose central directory claims `slice_info.config` is 3 GB. */
export async function buildHugeSliceInfoZip(dir: string): Promise<string> {
  const path = await writeZip(join(dir, 'huge.gcode.3mf'), [
    { name: 'Metadata/slice_info.config', data: sliceInfo([]) },
    { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
  ]);
  const buf = await readFile(path);
  const name = Buffer.from('Metadata/slice_info.config');
  for (let i = 0; i + 46 + name.length <= buf.length; i++) {
    if (buf.readUInt32LE(i) === 0x02014b50 && buf.subarray(i + 46, i + 46 + name.length).equals(name)) {
      buf.writeUInt32LE(3 * 1024 ** 3, i + 24); // uncompressed size
    }
  }
  await writeFile(path, buf);
  return path;
}

/** Orca G-code for a Creator 5 Pro: 4 extruders, tools 1 and 3 used, a 140x110 PNG and a small PNG thumbnail. */
export async function buildOrcaCreator5Gcode(dir: string): Promise<string> {
  const block = (w: number, h: number, png: Buffer): string => {
    const b64 = png.toString('base64');
    const lines = b64.match(/.{1,78}/g) ?? [];
    return `; THUMBNAIL_BLOCK_START\n;\n; thumbnail begin ${w}x${h} ${b64.length}\n${lines.map((l) => `; ${l}`).join('\n')}\n; thumbnail end\n;\n; THUMBNAIL_BLOCK_END\n`;
  };
  const text = [
    '; HEADER_BLOCK_START',
    '; generated by OrcaSlicer 2.3.1 on 2026-12-01 at 10:00:00',
    '; total layer number: 100',
    '; filament: 2,4',
    '; HEADER_BLOCK_END',
    '',
    block(48, 48, makePng(4, 4)),
    block(140, 110, makePng(8, 6)),
    '; EXECUTABLE_BLOCK_START',
    'G28',
    'T1',
    'G1 X10 Y10',
    'T3',
    'G1 X20 Y20',
    '; EXECUTABLE_BLOCK_END',
    '; CONFIG_BLOCK_START',
    '; filament_type = PLA;PETG;ABS;TPU',
    '; filament_colour = #FF0000;#00FF00;#0000FF;#FFFFFF',
    '; nozzle_diameter = 0.4,0.4,0.4,0.4',
    '; printer_model = Flashforge Creator 5 Pro',
    '; printer_settings_id = Flashforge Creator 5 Pro 0.4 nozzle',
    '; CONFIG_BLOCK_END',
    '; filament used [mm] = 0.00, 1200.50, 0.00, 800.00',
    '; filament used [g] = 0.00, 3.60, 0.00, 2.40',
    '; total filament used [g] = 6.00',
    '; estimated printing time (normal mode) = 1h 2m 3s',
    '',
  ].join('\n');
  const path = join(dir, 'creator5.gcode');
  await writeFile(path, text);
  return path;
}

export async function buildBareGcode(dir: string): Promise<string> {
  const path = join(dir, 'bare.gcode');
  await writeFile(path, 'G28\nG1 X0\n');
  return path;
}

export async function buildNotAZip(dir: string): Promise<string> {
  const path = join(dir, 'fake.3mf');
  await writeFile(path, 'this is not a zip file at all');
  return path;
}

/** A zip whose slice_info.config is the given raw text (with one plate gcode present). */
export async function buildRawSliceInfo3mf(dir: string, sliceInfoText: string): Promise<string> {
  return writeZip(join(dir, 'raw.gcode.3mf'), [
    { name: 'Metadata/slice_info.config', data: sliceInfoText },
    { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
  ]);
}
