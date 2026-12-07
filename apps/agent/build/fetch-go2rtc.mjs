// Step 2 of `npm run build:exe`: downloads the pinned go2rtc for this platform (and, on Windows, the pinned
// WinSW service wrapper) and checks each file against the SHA-256 committed below. A mismatch fails the
// build. Downloads are cached in dist/.cache (and re-verified on every use).
//
// The checksums were computed from the official GitHub release assets:
//   go2rtc https://github.com/AlexxIT/go2rtc/releases/tag/v1.10.0
//   WinSW  https://github.com/winsw/winsw/releases/tag/v2.14.2
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateRawSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CACHE = join(root, 'dist', '.cache');

/** Same version as the hub's compose files and Dockerfile (src/go2rtc.ts GO2RTC_VERSION). */
export const GO2RTC_VERSION = '1.10.0';
export const WINSW_VERSION = '2.14.2';

const GO2RTC = `https://github.com/AlexxIT/go2rtc/releases/download/v${GO2RTC_VERSION}`;
const WINSW = `https://github.com/winsw/winsw/releases/download/v${WINSW_VERSION}`;

/** go2rtc asset per `${process.platform}-${process.arch}`: how it is packed and the binary inside. */
const GO2RTC_ASSETS = {
  'linux-x64': { asset: 'go2rtc_linux_amd64', sha256: '4446615151954aa0dd107f69f93cbc643058d891c685c02ac93c385c67c5b922', pack: 'raw' },
  'linux-arm64': { asset: 'go2rtc_linux_arm64', sha256: '60cf1bd3fa7fe6fbcbcba94fc61fc628a7576b14e4b485609b68160c86900b58', pack: 'raw' },
  'darwin-x64': { asset: 'go2rtc_darwin_amd64.tar.gz', sha256: 'a3beaa83b66c66f53e8558e345928486bc44c211723be4933db7606d36480d59', pack: 'tgz', inner: 'go2rtc_darwin_amd64' },
  'darwin-arm64': { asset: 'go2rtc_darwin_arm64.tar.gz', sha256: '637090072bef360f373de716e5db8764f609282b871e2efaf942d2e5504fac2b', pack: 'tgz', inner: 'go2rtc_darwin_arm64' },
  'win32-x64': { asset: 'go2rtc_win64.zip', sha256: '59a5db8a77f6c364ec0ff604d42d3bc39455d7bdde344569753d62750bd20a8b', pack: 'zip', inner: 'go2rtc_windows_amd64.exe' },
  'win32-arm64': { asset: 'go2rtc_win_arm64.zip', sha256: '0e5daf970a17f146e8a5a31466e06e47f7d3f63a09bb5b1caf2a8427b0c2f911', pack: 'zip', inner: 'go2rtc_windows_arm64.exe' },
};

const GO2RTC_LICENSE = {
  url: `https://raw.githubusercontent.com/AlexxIT/go2rtc/v${GO2RTC_VERSION}/LICENSE`,
  sha256: 'b0dcf4855af5a72b4dfbd9117c207b330f4cc35658576a0b5351d6e2becac546',
};

const WINSW_ASSETS = {
  x64: { asset: 'WinSW-x64.exe', sha256: '77bc980a0ad882ada588d7682ad4281fcdf4a540e6dd599e35d3a28d1f622448' },
  arm64: { asset: 'WinSW-arm64.exe', sha256: '064557d9dc462d74b4e95cda12e0ceceb4be88a8d964723137b703433302a903' },
};
const WINSW_LICENSE = {
  url: `https://raw.githubusercontent.com/winsw/winsw/v${WINSW_VERSION}/LICENSE.txt`,
  sha256: '1cdf703c10a70e5973bf3acf2a5eeabe7746237155b92db2034aeae26fdf7802',
};

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Downloads `url` (or reuses the cached copy) and verifies its SHA-256. */
export async function fetchVerified(url, expected, cacheName) {
  const cached = join(CACHE, cacheName);
  let buf = await readFile(cached).catch(() => null);
  if (!buf || sha256(buf) !== expected) {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`download failed: ${url} (HTTP ${res.status})`);
    buf = Buffer.from(await res.arrayBuffer());
    const actual = sha256(buf);
    if (actual !== expected) throw new Error(`checksum mismatch for ${url}: expected ${expected}, got ${actual}`);
    await mkdir(CACHE, { recursive: true });
    await writeFile(cached, buf);
  }
  return buf;
}

/** The one file named `name` from a .tar.gz. */
export function fromTarGz(buf, name) {
  const tar = gunzipSync(buf);
  for (let off = 0; off + 512 <= tar.length; ) {
    const entry = tar.toString('utf8', off, off + 100).replace(/\0.*$/s, '');
    if (!entry) break;
    const size = parseInt(tar.toString('utf8', off + 124, off + 136).replace(/\0.*$/s, '').trim(), 8);
    if (entry === name || entry.endsWith(`/${name}`)) return tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${name} not found in the archive`);
}

/** The one file named `name` from a .zip (stored or deflated), via the central directory. */
export function fromZip(buf, name) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const entry = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (entry === name) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data);
      throw new Error(`unsupported zip compression method ${method}`);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`${name} not found in the archive`);
}

/**
 * Fetches the vendored files for `platform`-`arch` and returns them as `{ name: Buffer }`:
 * go2rtc[.exe] and its licence, plus WinSW and its licence on Windows.
 */
export async function fetchVendored(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const g = GO2RTC_ASSETS[key];
  if (!g) throw new Error(`no pinned go2rtc for ${key}; supported: ${Object.keys(GO2RTC_ASSETS).join(', ')}`);
  const packed = await fetchVerified(`${GO2RTC}/${g.asset}`, g.sha256, `go2rtc-${GO2RTC_VERSION}-${g.asset}`);
  const exe = platform === 'win32' ? 'go2rtc.exe' : 'go2rtc';
  const files = {
    [exe]: g.pack === 'raw' ? packed : g.pack === 'tgz' ? fromTarGz(packed, g.inner) : fromZip(packed, g.inner),
    'go2rtc-LICENSE.txt': await fetchVerified(GO2RTC_LICENSE.url, GO2RTC_LICENSE.sha256, `go2rtc-${GO2RTC_VERSION}-LICENSE`),
  };
  if (platform === 'win32') {
    const w = WINSW_ASSETS[arch];
    if (!w) throw new Error(`no pinned WinSW for ${arch}`);
    files[w.asset] = await fetchVerified(`${WINSW}/${w.asset}`, w.sha256, `winsw-${WINSW_VERSION}-${w.asset}`);
    files['WinSW-LICENSE.txt'] = await fetchVerified(WINSW_LICENSE.url, WINSW_LICENSE.sha256, `winsw-${WINSW_VERSION}-LICENSE.txt`);
  }
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = await fetchVendored();
  for (const [name, buf] of Object.entries(files)) console.log(`${name}: ${buf.length} bytes, verified`);
}
