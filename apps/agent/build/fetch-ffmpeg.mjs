// Step 2b of `npm run build:exe`: downloads the pinned LGPL ffmpeg for this platform (BtbN/FFmpeg-Builds, a
// "lgpl" build: no GPL-only components) and checks the archive against the SHA-256 committed below. A
// mismatch fails the build. Only ffmpeg[.exe] and the licence are kept, as ffmpeg[.exe] and ffmpeg-LICENSE.txt,
// to be placed next to go2rtc (src/go2rtc.ts detectFfmpeg looks there first).
//
// The "latest" assets of BtbN are mutable, so this pins a dated release:
//   https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45
// (the release branch builds there are n8.1 and n9.1; n7.1 builds are no longer published). BtbN deletes its
// daily releases after about two weeks and keeps only the last one of each month for about two years, so the
// pin must be a month-end release: a daily one starts answering 404 and every build fails. To update, pick a
// newer month-end release, download each asset once and replace the tag, names and SHA-256s (GitHub also
// lists them under `gh release view <tag> -R BtbN/FFmpeg-Builds --json assets`).
//
// No Windows arm64 build (the agent defers Windows arm64 too); macOS uses ffmpeg from PATH (`brew install ffmpeg`).
//
//   node build/fetch-ffmpeg.mjs [--platform linux-x64] [--out <dir>]   fetch, verify, write into dist (default)
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchVerified, fromZip } from './fetch-go2rtc.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export const FFMPEG_TAG = 'autobuild-2026-11-30-12-45';
export const FFMPEG_VERSION = 'n8.1.3-1018-g945159fc5b';
const BASE = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${FFMPEG_TAG}`;

/** Asset per `${process.platform}-${process.arch}`. The archive holds `<dir>/bin/ffmpeg[.exe]` and `<dir>/LICENSE.txt`. */
export const FFMPEG_ASSETS = {
  'linux-x64': { asset: `ffmpeg-${FFMPEG_VERSION}-linux64-lgpl-8.1.tar.xz`, sha256: '254dbd9798cfd2248168239121a3385f06c6d41919051ebe11a5317c2ac2af5e', pack: 'txz' },
  'linux-arm64': { asset: `ffmpeg-${FFMPEG_VERSION}-linuxarm64-lgpl-8.1.tar.xz`, sha256: '7bb6b61d7b6883f65ad77a674872e2884cbac6de4537bea9d7c99c99642c207c', pack: 'txz' },
  'win32-x64': { asset: `ffmpeg-${FFMPEG_VERSION}-win64-lgpl-8.1.zip`, sha256: 'a38f0e8a61686838186ac51e7b81afe3e23a5950b5e9346b38114689da8e02bc', pack: 'zip' },
};

/** One file from a .tar.xz, through the system `tar` (on every CI runner and Linux distro; node has no xz). */
function fromTarXz(buf, member) {
  return execFileSync('tar', ['-xJOf', '-', member], { input: buf, maxBuffer: 1024 ** 3 });
}

/**
 * The pinned ffmpeg for `platform`-`arch` as `{ name: Buffer }` (ffmpeg[.exe] and ffmpeg-LICENSE.txt), or null when
 * none is bundled for it (macOS, Windows arm64: ffmpeg comes from PATH there). Throws on a checksum mismatch.
 */
export async function fetchFfmpeg(platform = process.platform, arch = process.arch) {
  const a = FFMPEG_ASSETS[`${platform}-${arch}`];
  if (!a) return null;
  const packed = await fetchVerified(`${BASE}/${a.asset}`, a.sha256, `ffmpeg-${FFMPEG_TAG}-${a.asset}`);
  const dir = a.asset.replace(/\.(tar\.xz|zip)$/, '');
  const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const pick = (member) => (a.pack === 'zip' ? fromZip(packed, member) : fromTarXz(packed, member));
  return { [exe]: pick(`${dir}/bin/${exe}`), 'ffmpeg-LICENSE.txt': pick(`${dir}/LICENSE.txt`) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name) => {
    const i = process.argv.indexOf(`--${name}`);
    return i < 0 ? undefined : process.argv[i + 1];
  };
  const key = arg('platform') ?? `${process.platform}-${process.arch}`;
  const [platform, arch] = key.split('-');
  const out = arg('out') ?? join(root, 'dist');
  const files = await fetchFfmpeg(platform, arch);
  if (!files) {
    console.log(`no ffmpeg bundled for ${key} (it comes from PATH); supported: ${Object.keys(FFMPEG_ASSETS).join(', ')}`);
  } else {
    await mkdir(out, { recursive: true });
    for (const [name, buf] of Object.entries(files)) {
      await writeFile(join(out, name), buf);
      if (!name.endsWith('.txt')) await chmod(join(out, name), 0o755);
      console.log(`${name}: ${buf.length} bytes, verified (${FFMPEG_TAG})`);
    }
  }
}
