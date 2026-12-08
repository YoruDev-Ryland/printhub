// `npm -w @printhub/agent run build:exe`: builds the agent as a Node single executable application for the
// platform it runs on, following the Node 24 SEA procedure
// (https://nodejs.org/docs/latest-v24.x/api/single-executable-applications.html):
//   1. bundle src/main.ts into one CommonJS file (bundle.mjs)
//   2. node --experimental-sea-config → sea-prep.blob
//   3. copy the node binary; macOS: remove its signature
//      The binary is the official nodejs.org build of the running Node version, downloaded and checked
//      against that release's SHASUMS256.txt: a distro node (dynamically linked to libnode/libuv, stripped)
//      is neither self-contained nor injectable.
//   4. postject the blob as NODE_SEA_BLOB (macOS: into the NODE_SEA segment)
//   5. macOS: re-sign ad hoc
// then adds the checksum-verified go2rtc (WinSW on Windows, ffmpeg on Windows x64 and Linux; fetch-ffmpeg.mjs) from fetch-go2rtc.mjs and zips it all:
//   dist/printhub-agent-<platform>-<arch>[.exe], dist/go2rtc[.exe], dist/printhub-agent-<platform>-<arch>.zip
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { inject } from 'postject';
import { bundle } from './bundle.mjs';
import { fetchFfmpeg } from './fetch-ffmpeg.mjs';
import { CACHE, fetchVendored, fetchVerified, fromTarGz } from './fetch-go2rtc.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
// CI's update test: `--build-version <x.y.z> --test-release-key <base64> --dist <dir>` makes a throwaway build
// (see bundle.mjs). Release builds use none of them.
const BUILD_VERSION = arg('build-version') ?? '';
const TEST_RELEASE_KEY = arg('test-release-key') ?? '';
const DIST = arg('dist') ?? join(root, 'dist');
const PLATFORM_NAMES = { win32: 'windows', darwin: 'macos', linux: 'linux' };

// `--target <platform>-<arch>` (e.g. win32-x64) cross-builds: the SEA blob holds only the bundled script (no code
// cache, no snapshot), so the blob made by this machine's Node is injected into the target's official node binary.
// macOS targets still need a Mac (codesign).
const [TARGET_PLATFORM, TARGET_ARCH] = arg('target') !== undefined ? (arg('target') ?? '').split('-') : [process.platform, process.arch];
const platform = PLATFORM_NAMES[TARGET_PLATFORM];
if (!platform || !TARGET_ARCH) throw new Error(`unsupported target ${TARGET_PLATFORM}-${TARGET_ARCH}`);
if (TARGET_PLATFORM === 'darwin' && process.platform !== 'darwin') throw new Error('macOS builds need a Mac (codesign)');
const exeSuffix = TARGET_PLATFORM === 'win32' ? '.exe' : '';
const target = `printhub-agent-${platform}-${TARGET_ARCH}`;
const exe = join(DIST, `${target}${exeSuffix}`);

/** A plain zip (deflate, Unix modes kept so the binaries stay executable after unzip). */
function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  const DOS_DATE = (1 << 5) | 1; // 1980-01-01, for reproducible archives
  for (const { name, data, mode } of entries) {
    const fileName = Buffer.from(name, 'utf8');
    const body = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    local.writeUInt16LE(0, 28);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the external attributes carry the mode
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(0, 12);
    dir.writeUInt16LE(DOS_DATE, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(body.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(fileName.length, 28);
    dir.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38);
    dir.writeUInt32LE(offset, 42);
    parts.push(local, fileName, body);
    central.push(dir, fileName);
    offset += local.length + fileName.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });

/** The official node binary for this Node version and a platform (cached in dist/.cache). */
async function officialNode(targetPlatform = TARGET_PLATFORM, targetArch = TARGET_ARCH) {
  const version = process.version;
  const base = `https://nodejs.org/dist/${version}`;
  const res = await fetch(`${base}/SHASUMS256.txt`);
  if (!res.ok) throw new Error(`cannot fetch ${base}/SHASUMS256.txt (HTTP ${res.status})`);
  const sums = new Map((await res.text()).trim().split('\n').map((l) => l.trim().split(/\s+/).reverse()));
  const os = targetPlatform === 'win32' ? 'win' : targetPlatform;
  const asset = targetPlatform === 'win32' ? `win-${targetArch}/node.exe` : `node-${version}-${os}-${targetArch}.tar.gz`;
  const sha = sums.get(asset);
  if (!sha) throw new Error(`${asset} is not in ${base}/SHASUMS256.txt`);
  const buf = await fetchVerified(`${base}/${asset}`, sha, `node-${version}-${asset.replace('/', '-')}`);
  const suffix = targetPlatform === 'win32' ? '.exe' : '';
  const binary = targetPlatform === 'win32' ? buf : fromTarGz(buf, `node-${version}-${os}-${targetArch}/bin/node`);
  const file = join(CACHE, `node-${version}-${os}-${targetArch}${suffix}`);
  await writeFile(file, binary);
  await chmod(file, 0o755);
  return file;
}

await mkdir(DIST, { recursive: true });
const main = await bundle({ version: BUILD_VERSION, testReleaseKey: TEST_RELEASE_KEY, outfile: join(DIST, 'bundle', 'main.cjs') });
const node = await officialNode();
// The blob is made by a node that runs here: the target's binary when building for this machine.
const blobNode = TARGET_PLATFORM === process.platform && TARGET_ARCH === process.arch ? node : await officialNode(process.platform, process.arch);

// 2. the SEA blob
const seaDir = join(DIST, '.sea');
await rm(seaDir, { recursive: true, force: true });
await mkdir(seaDir, { recursive: true });
const blob = join(seaDir, 'sea-prep.blob');
const seaConfig = join(seaDir, 'sea-config.json');
await writeFile(seaConfig, JSON.stringify({ main, output: blob, disableExperimentalSEAWarning: true }, null, 2));
run(blobNode, ['--experimental-sea-config', seaConfig]);

// 3.–5. inject it into a copy of the official node binary
await rm(exe, { force: true });
await copyFile(node, exe);
await chmod(exe, 0o755);
if (TARGET_PLATFORM === 'darwin') run('codesign', ['--remove-signature', exe]);
await inject(exe, 'NODE_SEA_BLOB', await readFile(blob), {
  sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ...(TARGET_PLATFORM === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}),
});
if (TARGET_PLATFORM === 'darwin') run('codesign', ['--sign', '-', exe]);

// go2rtc (and WinSW) next to the executable, where the agent and `install` look for them
// plus the pinned LGPL ffmpeg where one is bundled (Windows x64, Linux; macOS uses ffmpeg from PATH)
const vendored = { ...(await fetchVendored(TARGET_PLATFORM, TARGET_ARCH)), ...((await fetchFfmpeg(TARGET_PLATFORM, TARGET_ARCH)) ?? {}) };
for (const [name, data] of Object.entries(vendored)) {
  await writeFile(join(DIST, name), data);
  if (!name.endsWith('.txt')) await chmod(join(DIST, name), 0o755);
}

// The zip: the executable is named printhub-agent[.exe] inside, next to everything it needs.
const entries = [
  { name: `printhub-agent${exeSuffix}`, data: await readFile(exe), mode: 0o755 },
  ...Object.entries(vendored).map(([name, data]) => ({ name, data, mode: name.endsWith('.txt') ? 0o644 : 0o755 })),
];
const zipFile = join(DIST, `${target}.zip`);
await writeFile(zipFile, zip(entries));
console.log(`built ${exe}\nbuilt ${zipFile} (${entries.map((e) => e.name).join(', ')})`);
