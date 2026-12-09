import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { storeIo } from '../files/store.js';

const FRAME_NAME = /^(\d{6})\.jpg$/;

export function timelapseDir(dataDir: string, jobId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(jobId)) throw new Error('invalid job id');
  return join(dataDir, 'timelapses', jobId);
}

export function framesDir(dataDir: string, jobId: string): string {
  return join(timelapseDir(dataDir, jobId), 'frames');
}

export function videoPath(dataDir: string, jobId: string): string {
  return join(timelapseDir(dataDir, jobId), 'timelapse.mp4');
}

export function posterPath(dataDir: string, jobId: string): string {
  return join(timelapseDir(dataDir, jobId), 'poster.jpg');
}

/** The frame file names in a folder, in order; a missing folder has none. */
export async function listFrames(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((n) => FRAME_NAME.test(n)).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

/** One more than the highest frame number in the folder; 1 when there are none. */
export async function nextFrameIndex(dir: string): Promise<number> {
  const names = await listFrames(dir);
  const last = names[names.length - 1];
  return last === undefined ? 1 : Number(FRAME_NAME.exec(last)![1]) + 1;
}

export async function writeFrame(dir: string, index: number, jpeg: Buffer): Promise<void> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, frameName(index));
  try {
    await storeIo.writeFrame(file, jpeg);
  } catch (e) {
    // A write that fails midway leaves a truncated picture that would corrupt the video.
    await rm(file, { force: true }).catch(() => undefined);
    throw e;
  }
}

const frameName = (index: number): string => `${String(index).padStart(6, '0')}.jpg`;

/** Renames the frames to 000001.jpg, 000002.jpg, ... in order, closing any gaps. Returns how many there are. */
export async function packFrames(dir: string): Promise<number> {
  const names = await listFrames(dir);
  for (const [i, name] of names.entries()) {
    // Names only ever move down, so a target is always free.
    if (name !== frameName(i + 1)) await rename(join(dir, name), join(dir, frameName(i + 1)));
  }
  return names.length;
}

/** Drops every other frame (the first stays) and renumbers the rest. Returns how many are left. */
export async function thinFrames(dir: string): Promise<number> {
  const names = await listFrames(dir);
  for (const [i, name] of names.entries()) if (i % 2 === 1) await rm(join(dir, name), { force: true });
  return packFrames(dir);
}

/** rm -rf of the job's timelapse folder; a missing one is fine. */
export async function removeTimelapse(dataDir: string, jobId: string): Promise<void> {
  await rm(timelapseDir(dataDir, jobId), { recursive: true, force: true });
}
