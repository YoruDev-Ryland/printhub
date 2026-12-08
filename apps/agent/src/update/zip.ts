import { inflateRawSync } from 'node:zlib';
import { crc32 } from 'node:zlib';

export interface ZipEntry {
  name: string;
  /** Unix permission bits from the archive (0 when it holds none). */
  mode: number;
  data: Buffer;
}

/** Release zips are flat: plain file names only, so nothing can land outside the folder they are extracted to. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_ENTRIES = 64;

class ZipError extends Error {}

/**
 * Reads a release zip (as build/sea.mjs writes them: stored or deflated, no zip64, flat names) from its central
 * directory. Throws on anything else, a name that is not a plain file name, or a CRC or size that does not match.
 * `maxUnpacked` bounds the total unpacked size.
 */
export function readZip(buf: Buffer, maxUnpacked: number): ZipEntry[] {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || eocd + 22 > buf.length) throw new ZipError('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let p = buf.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES || p + cdSize > eocd) throw new ZipError('unexpected zip layout');
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ZipError('damaged zip directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const packed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const external = buf.readUInt32LE(p + 38);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) throw new ZipError('encrypted zip entries are not supported');
    if (!SAFE_NAME.test(name) || names.has(name)) throw new ZipError(`unexpected file name in the zip: ${JSON.stringify(name.slice(0, 64))}`);
    names.add(name);
    total += size;
    if (total > maxUnpacked) throw new ZipError('the zip unpacks to more than expected');
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new ZipError('damaged zip entry');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + packed > buf.length) throw new ZipError('truncated zip entry');
    const raw = buf.subarray(start, start + packed);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
    else throw new ZipError(`unsupported zip compression (${method})`);
    if (data.length !== size || crc32(data) !== crc) throw new ZipError(`${name} in the zip is damaged`);
    entries.push({ name, mode: (external >>> 16) & 0o777, data });
  }
  return entries;
}
