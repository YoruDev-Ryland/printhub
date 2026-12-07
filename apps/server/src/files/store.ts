import { writeFile } from 'node:fs/promises';
import { createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FileKind } from '@printhub/shared';
import type { ParsedFile } from './parse/index.js';

const filesRoot = (dataDir: string) => join(dataDir, 'files');
const tmpDir = (dataDir: string) => join(filesRoot(dataDir), '.tmp');

export function fileDir(dataDir: string, fileId: string): string {
  return join(filesRoot(dataDir), fileId);
}

export function filePath(dataDir: string, fileId: string, kind: FileKind): string {
  return join(fileDir(dataDir, fileId), kind === 'gcode' ? 'file.gcode' : 'file.gcode.3mf');
}

export function thumbPath(dataDir: string, fileId: string, plate: number, type: 'png' | 'jpg'): string {
  return join(fileDir(dataDir, fileId), `plate-${plate}.${type}`);
}

/** A fresh path for an upload in flight; creates its directory. */
export function tempUploadPath(dataDir: string): string {
  mkdirSync(tmpDir(dataDir), { recursive: true });
  return join(tmpDir(dataDir), randomUUID());
}

/** rm -rf of the file's directory; a missing one is fine. */
export function removeFile(dataDir: string, fileId: string): void {
  rmSync(fileDir(dataDir, fileId), { recursive: true, force: true });
}

/** At startup: uploads that were in flight when the hub stopped are garbage. */
export function sweepTemp(dataDir: string): void {
  let names: string[];
  try {
    names = readdirSync(tmpDir(dataDir));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  for (const n of names) rmSync(join(tmpDir(dataDir), n), { recursive: true, force: true });
}

/** Disk operations that can fail with ENOSPC, behind an object so tests can inject that failure. */
export const storeIo = {
  tempPath: tempUploadPath,
  writeStream: (path: string) => createWriteStream(path),
  /** Writes one timelapse frame. */
  writeFrame: (path: string, jpeg: Buffer): Promise<void> => writeFile(path, jpeg),
  /** Moves the upload into the file's directory and writes its thumbnails next to it. */
  install(dataDir: string, fileId: string, kind: FileKind, tempPath: string, thumbnails: ParsedFile['thumbnails']): void {
    mkdirSync(fileDir(dataDir, fileId), { recursive: true });
    renameSync(tempPath, filePath(dataDir, fileId, kind));
    for (const [plate, t] of thumbnails) writeFileSync(thumbPath(dataDir, fileId, plate, t.type), t.data);
  },
};
