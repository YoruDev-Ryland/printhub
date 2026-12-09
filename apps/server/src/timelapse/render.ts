import { spawn } from 'node:child_process';
import { copyFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, notInArray, or } from 'drizzle-orm';
import { JOB_ACTIVE } from '@printhub/shared';
import type { Db } from '../db/client.js';
import { jobs } from '../db/schema.js';
import { framesDir, listFrames, packFrames, posterPath, removeTimelapse, timelapseDir, videoPath } from './store.js';

export type FfmpegRunner = (bin: string, args: string[], opts: { cwd: string; signal: AbortSignal }) => Promise<void>;

interface Logger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

const RENDER_TIMEOUT_MS = 15 * 60_000;
const KILL_GRACE_MS = 5_000;
const TMP_NAME = 'timelapse.mp4.tmp';

/** The video plays this many frames a second when there are enough of them. */
export const FULL_FPS = 30;
/** With fewer frames they are shown longer, down to this many a second, so a short print still lasts a while. */
export const SLOWEST_FPS = 10;
/** The length a short print's video is stretched towards. */
export const SHORT_VIDEO_S = 8;

/** How many frames a second a video of this many frames shows. */
export function playbackFps(frames: number): number {
  return Math.min(FULL_FPS, Math.max(SLOWEST_FPS, Math.round(frames / SHORT_VIDEO_S)));
}

const ffmpegArgs = (frames: number): string[] => [
  '-y',
  '-nostdin',
  '-loglevel', 'error',
  '-framerate', String(playbackFps(frames)),
  '-i', 'frames/%06d.jpg',
  // The file itself is always 30 fps (slower input repeats frames), which every player handles.
  '-r', String(FULL_FPS),
  '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
  '-c:v', 'libx264',
  '-pix_fmt', 'yuv420p',
  '-preset', 'veryfast',
  '-crf', '23',
  '-movflags', '+faststart',
  '-an',
  '-threads', '2',
  // The .tmp suffix hides the container from ffmpeg, so name it.
  '-f', 'mp4',
  TMP_NAME,
];

/**
 * Runs ffmpeg to completion; rejects on a non-zero exit or a spawn failure. On abort it stops ffmpeg
 * (SIGKILL after a short grace) and rejects only once the process has exited.
 */
export const spawnFfmpeg: FfmpegRunner = (bin, args, { cwd, signal }) =>
  new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ['ignore', 'ignore', 'ignore'] });
    let killTimer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const done = () => {
      clearTimeout(killTimer);
      signal.removeEventListener('abort', onAbort);
    };
    child.on('error', (e) => {
      // A spawn failure never reaches 'close'; once running, 'close' follows and settles.
      if ((e as NodeJS.ErrnoException).syscall?.startsWith('spawn')) {
        done();
        reject(e);
      }
    });
    child.on('close', (code) => {
      done();
      if (signal.aborted) reject(new Error('ffmpeg stopped'));
      else if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}`));
    });
  });

/** An error message that is safe to log: absolute paths (the data dir, the binary, ...) are masked. */
const describe = (e: unknown): string =>
  String((e as Error)?.message ?? e).replace(/(?:[A-Za-z]:)?[\\/][^\s'"`:]+/g, '<path>').slice(0, 200);

/** Assembles captured frames into an MP4, one job at a time in the order they were queued. */
export class TimelapseRenderer {
  private readonly db: Db;
  private readonly dataDir: string;
  private readonly ffmpeg: string;
  private readonly run: FfmpegRunner;
  private readonly log: Logger;
  private readonly timeoutMs: number;
  private readonly queue: string[] = [];
  private current: Promise<void> | null = null;
  private currentId: string | null = null;
  private currentAbort: AbortController | null = null;
  private running: Promise<void> = Promise.resolve();
  /** The job being rendered was removed (or the hub is closing): it ends without publishing anything. */
  private abandoned = false;
  private stopped = false;

  constructor(opts: { db: Db; dataDir: string; ffmpeg: string; run?: FfmpegRunner; log: Logger; timeoutMs?: number }) {
    this.db = opts.db;
    this.dataDir = opts.dataDir;
    this.ffmpeg = opts.ffmpeg;
    this.run = opts.run ?? spawnFfmpeg;
    this.log = opts.log;
    this.timeoutMs = opts.timeoutMs ?? RENDER_TIMEOUT_MS;
  }

  enqueue(jobId: string): void {
    if (this.stopped || jobId === this.currentId || this.queue.includes(jobId)) return;
    // A timelapse deleted since it was recovered or announced stays deleted.
    try {
      const row = this.db.select({ s: jobs.timelapseStatus }).from(jobs).where(eq(jobs.id, jobId)).get();
      if (!row || row.s === null) return;
    } catch (e) {
      this.log.error({ jobId, error: describe(e) }, 'timelapse status not read');
      return;
    }
    this.queue.push(jobId);
    this.setStatus(jobId, 'rendering');
    this.current ??= this.drain().catch((e: unknown) => this.log.error({ error: describe(e) }, 'timelapse queue failed'));
  }

  /**
   * At hub start: renders again the jobs that were rendering, ended while still capturing, or failed
   * with frames left over (one more attempt per start).
   */
  async recover(): Promise<void> {
    let rows: { id: string; timelapseStatus: string | null }[];
    try {
      rows = this.db
        .select({ id: jobs.id, timelapseStatus: jobs.timelapseStatus })
        .from(jobs)
        .where(
          or(
            eq(jobs.timelapseStatus, 'rendering'),
            and(eq(jobs.timelapseStatus, 'capturing'), notInArray(jobs.status, [...JOB_ACTIVE])),
            eq(jobs.timelapseStatus, 'failed'),
          ),
        )
        .all();
    } catch (e) {
      this.log.error({ error: describe(e) }, 'timelapse recovery failed');
      return;
    }
    await Promise.all(
      rows.map(async (r) => {
        try {
          if (r.timelapseStatus !== 'failed' || (await listFrames(framesDir(this.dataDir, r.id))).length > 0) this.enqueue(r.id);
        } catch (e) {
          this.log.warn({ jobId: r.id, error: describe(e) }, 'timelapse recovery check failed');
        }
      }),
    );
  }

  /**
   * Forgets jobs whose files are about to be deleted: queued ones are skipped and a running render is
   * aborted. Resolves once that render has ended, so deleting the files afterwards is safe.
   */
  async drop(jobIds: readonly string[]): Promise<void> {
    for (const id of jobIds) {
      const i = this.queue.indexOf(id);
      if (i >= 0) this.queue.splice(i, 1);
    }
    if (this.currentId !== null && jobIds.includes(this.currentId)) await this.abort();
  }

  /** Aborts the running render and forgets the queue; their rows stay `rendering`, so the next start renders them again. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.queue.length = 0;
    await this.abort();
  }

  private async abort(): Promise<void> {
    if (this.currentId === null) return;
    this.abandoned = true;
    this.currentAbort?.abort();
    await this.running;
  }

  /** Resolves when nothing is queued or rendering. */
  async idle(): Promise<void> {
    while (this.current) await this.current;
  }

  private async drain(): Promise<void> {
    try {
      for (let id = this.queue.shift(); id !== undefined; id = this.queue.shift()) {
        this.currentId = id;
        this.abandoned = false;
        try {
          this.running = this.render(id);
          await this.running;
        } catch (e) {
          this.log.error({ jobId: id, error: describe(e) }, 'timelapse render crashed');
        }
      }
    } finally {
      this.currentId = null;
      this.currentAbort = null;
      this.abandoned = false;
      this.current = null;
    }
  }

  /** Records a status; a failing write (full disk) is logged, never thrown. */
  private setStatus(jobId: string, status: 'rendering' | 'ready' | 'failed' | 'none', extra: { frames?: number; bytes?: number | null } = {}): void {
    try {
      this.writeStatus(jobId, status, extra);
    } catch (e) {
      this.log.error({ jobId, error: describe(e) }, 'timelapse status not saved');
    }
  }

  private writeStatus(jobId: string, status: string, extra: { frames?: number; bytes?: number | null }): void {
    this.db
      .update(jobs)
      .set({
        timelapseStatus: status as 'rendering' | 'ready' | 'failed' | 'none',
        ...(extra.frames !== undefined && { timelapseFrames: extra.frames }),
        ...(extra.bytes !== undefined && { timelapseBytes: extra.bytes }),
      })
      .where(eq(jobs.id, jobId))
      .run();
  }

  private async render(jobId: string): Promise<void> {
    const dir = timelapseDir(this.dataDir, jobId);
    const tmp = join(dir, TMP_NAME);
    this.currentAbort = null;
    let ctl: AbortController | undefined;
    try {
      // ffmpeg reads 000001.jpg onwards and stops at the first gap, so close any first.
      await packFrames(framesDir(this.dataDir, jobId));
      const names = await listFrames(framesDir(this.dataDir, jobId));
      if (this.abandoned) return;
      if (names.length < 2) {
        await removeTimelapse(this.dataDir, jobId);
        this.setStatus(jobId, 'none', { frames: names.length, bytes: null });
        return;
      }
      const abort = new AbortController();
      ctl = abort;
      this.currentAbort = abort;
      const timer = setTimeout(() => abort.abort(), this.timeoutMs);
      try {
        await this.run(this.ffmpeg, ffmpegArgs(names.length), { cwd: dir, signal: abort.signal });
      } finally {
        clearTimeout(timer);
      }
      if (this.abandoned) {
        await rm(tmp, { force: true });
        return;
      }
      await rename(tmp, videoPath(this.dataDir, jobId));
      await copyFile(join(framesDir(this.dataDir, jobId), names[names.length - 1]!), posterPath(this.dataDir, jobId));
      const { size } = await stat(videoPath(this.dataDir, jobId));
      await rm(framesDir(this.dataDir, jobId), { recursive: true, force: true });
      this.setStatus(jobId, 'ready', { frames: names.length, bytes: size });
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      if (this.abandoned) return;
      const err = e as NodeJS.ErrnoException;
      const reason = ctl?.signal.aborted
        ? 'timed out'
        : err.syscall?.startsWith('spawn') && err.code === 'ENOENT'
          ? 'ffmpeg not found'
          : describe(e);
      this.log.warn({ jobId, error: reason }, 'timelapse render failed');
      this.setStatus(jobId, 'failed');
    }
  }
}
