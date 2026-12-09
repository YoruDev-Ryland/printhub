import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDb, type Db } from '../src/db/client.js';
import { jobs, printers } from '../src/db/schema.js';
import { storeIo } from '../src/files/store.js';
import { framesDir, nextFrameIndex, posterPath, removeTimelapse, timelapseDir, videoPath, writeFrame } from '../src/timelapse/store.js';
import { TimelapseRenderer, playbackFps, spawnFfmpeg, type FfmpegRunner } from '../src/timelapse/render.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const log = { warn: vi.fn(), error: vi.fn() };

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'printhub-tl-'));
  dirs.push(dataDir);
  const db: Db = openDb(':memory:');
  db.insert(printers).values({ id: 'p1', name: 'P', driver: 'sim', createdAt: 0 }).run();
  return { dataDir, db };
}

let seq = 0;
function job(db: Db, over: Partial<typeof jobs.$inferInsert> = {}): string {
  const id = over.id ?? `j${++seq}`;
  db.insert(jobs)
    .values({ id, printerId: 'p1', fileName: 'a.gcode', plate: 1, status: 'finished', createdAt: 0, timelapseStatus: 'capturing', ...over })
    .run();
  return id;
}

const statusOf = (db: Db, id: string) => db.select().from(jobs).where(eq(jobs.id, id)).get()!;

async function frames(dataDir: string, id: string, n: number) {
  mkdirSync(framesDir(dataDir, id), { recursive: true });
  for (let i = 1; i <= n; i++) await writeFrame(framesDir(dataDir, id), i, Buffer.from(`frame-${i}`));
}

const okRunner = (): FfmpegRunner =>
  vi.fn(async (_bin, _args, { cwd }) => {
    writeFileSync(join(cwd, 'timelapse.mp4.tmp'), Buffer.alloc(1234, 1));
  });

describe('timelapse store', () => {
  it('names frames with six digits and continues after the highest', async () => {
    const { dataDir } = setup();
    const dir = framesDir(dataDir, 'j');
    expect(await nextFrameIndex(dir)).toBe(1);
    mkdirSync(dir, { recursive: true });
    await writeFrame(dir, 1, Buffer.from('a'));
    await writeFrame(dir, 7, Buffer.from('b'));
    expect(readdirSync(dir).sort()).toEqual(['000001.jpg', '000007.jpg']);
    expect(await nextFrameIndex(dir)).toBe(8);
    expect(dir).toBe(join(timelapseDir(dataDir, 'j'), 'frames'));
    expect(videoPath(dataDir, 'j')).toBe(join(timelapseDir(dataDir, 'j'), 'timelapse.mp4'));
    expect(posterPath(dataDir, 'j')).toBe(join(timelapseDir(dataDir, 'j'), 'poster.jpg'));
  });

  it('writes frames through storeIo so ENOSPC can be injected', async () => {
    const { dataDir } = setup();
    const dir = framesDir(dataDir, 'j');
    mkdirSync(dir, { recursive: true });
    vi.spyOn(storeIo, 'writeFrame').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    await expect(writeFrame(dir, 1, Buffer.from('x'))).rejects.toMatchObject({ code: 'ENOSPC' });
  });

  it('removes a timelapse folder and tolerates a missing one', async () => {
    const { dataDir } = setup();
    await frames(dataDir, 'j', 2);
    await removeTimelapse(dataDir, 'j');
    expect(existsSync(timelapseDir(dataDir, 'j'))).toBe(false);
    await expect(removeTimelapse(dataDir, 'j')).resolves.toBeUndefined();
  });
});

describe('playback speed', () => {
  it('shows 30 frames a second, fewer for a short print so it still lasts about 8 s, never under 10', () => {
    expect(playbackFps(2)).toBe(10);
    expect(playbackFps(80)).toBe(10);
    expect(playbackFps(120)).toBe(15);
    expect(playbackFps(240)).toBe(30);
    expect(playbackFps(3600)).toBe(30);
  });
});

describe('TimelapseRenderer', () => {
  it('closes gaps in the frame numbers before rendering, so no frame is left out', async () => {
    const s = setup();
    const id = job(s.db);
    mkdirSync(framesDir(s.dataDir, id), { recursive: true });
    for (const i of [1, 2, 5, 9]) await writeFrame(framesDir(s.dataDir, id), i, Buffer.from(`frame-${i}`));
    let seen: string[] = [];
    const run: FfmpegRunner = vi.fn(async (_bin, _args, { cwd }) => {
      seen = readdirSync(join(cwd, 'frames')).sort();
      writeFileSync(join(cwd, 'timelapse.mp4.tmp'), Buffer.alloc(10, 1));
    });
    const r = new TimelapseRenderer({ db: s.db, dataDir: s.dataDir, ffmpeg: 'ffmpeg', run, log });
    r.enqueue(id);
    await r.idle();
    expect(seen).toEqual(['000001.jpg', '000002.jpg', '000003.jpg', '000004.jpg']);
    expect(statusOf(s.db, id).timelapseFrames).toBe(4);
    expect(readFileSync(posterPath(s.dataDir, id), 'utf8')).toBe('frame-9');
  });

  const make = (s: ReturnType<typeof setup>, run: FfmpegRunner, timeoutMs?: number) =>
    new TimelapseRenderer({ db: s.db, dataDir: s.dataDir, ffmpeg: 'ffmpeg', run, log, timeoutMs });

  it.each([0, 1])('%i frames gives none, removes the folder and skips ffmpeg', async (n) => {
    const s = setup();
    const id = job(s.db);
    await frames(s.dataDir, id, n);
    const run = okRunner();
    const r = make(s, run);
    r.enqueue(id);
    await r.idle();
    expect(run).not.toHaveBeenCalled();
    expect(statusOf(s.db, id).timelapseStatus).toBe('none');
    expect(existsSync(timelapseDir(s.dataDir, id))).toBe(false);
  });

  it('renders with the exact arguments and publishes the video and poster', async () => {
    const s = setup();
    const id = job(s.db);
    await frames(s.dataDir, id, 4);
    const run = okRunner();
    const r = make(s, run);
    r.enqueue(id);
    expect(statusOf(s.db, id).timelapseStatus).toBe('rendering');
    await r.idle();
    expect(run).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = (run as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(bin).toBe('ffmpeg');
    expect(opts.cwd).toBe(timelapseDir(s.dataDir, id));
    expect(args).toEqual([
      '-y', '-nostdin', '-loglevel', 'error', '-framerate', '10', '-i', 'frames/%06d.jpg', '-r', '30',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '23',
      '-movflags', '+faststart', '-an', '-threads', '2', '-f', 'mp4', 'timelapse.mp4.tmp',
    ]);
    const row = statusOf(s.db, id);
    expect(row.timelapseStatus).toBe('ready');
    expect(row.timelapseBytes).toBe(1234);
    expect(statSync(videoPath(s.dataDir, id)).size).toBe(1234);
    expect(readFileSync(posterPath(s.dataDir, id), 'utf8')).toBe('frame-4');
    expect(existsSync(framesDir(s.dataDir, id))).toBe(false);
    expect(existsSync(join(timelapseDir(s.dataDir, id), 'timelapse.mp4.tmp'))).toBe(false);
  });

  it('a failing runner gives failed and keeps the frames', async () => {
    const s = setup();
    const id = job(s.db);
    await frames(s.dataDir, id, 3);
    const r = make(s, vi.fn().mockRejectedValue(new Error('ffmpeg exited with code 1')));
    r.enqueue(id);
    await r.idle();
    expect(statusOf(s.db, id).timelapseStatus).toBe('failed');
    expect(readdirSync(framesDir(s.dataDir, id))).toHaveLength(3);
    expect(log.warn).toHaveBeenCalled();
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(s.dataDir);
  });

  it('a missing ffmpeg gives failed and keeps the frames', async () => {
    const s = setup();
    const id = job(s.db);
    await frames(s.dataDir, id, 3);
    const r = new TimelapseRenderer({ db: s.db, dataDir: s.dataDir, ffmpeg: '/nonexistent/ffmpeg', log });
    r.enqueue(id);
    await r.idle();
    expect(statusOf(s.db, id).timelapseStatus).toBe('failed');
    expect(readdirSync(framesDir(s.dataDir, id))).toHaveLength(3);
  });

  it('a failing job does not stop the next one, and logs no paths', async () => {
    const s = setup();
    const a = job(s.db);
    const b = job(s.db);
    await frames(s.dataDir, a, 2);
    await frames(s.dataDir, b, 2);
    log.warn.mockClear();
    const bad = `spawn ${s.dataDir}/bin/ffmpeg EACCES at /usr/lib/x`;
    let n = 0;
    const run: FfmpegRunner = async (_bin, _args, { cwd }) => {
      if (n++ === 0) throw new Error(bad);
      writeFileSync(join(cwd, 'timelapse.mp4.tmp'), 'x');
    };
    const r = new TimelapseRenderer({ db: s.db, dataDir: s.dataDir, ffmpeg: '/opt/secret/ffmpeg', run, log });
    r.enqueue(a);
    r.enqueue(b);
    await r.idle();
    expect(statusOf(s.db, a).timelapseStatus).toBe('failed');
    expect(statusOf(s.db, b).timelapseStatus).toBe('ready');
    const logged = JSON.stringify(log.warn.mock.calls);
    expect(logged).not.toContain(s.dataDir);
    expect(logged).not.toContain('/opt/secret');
    expect(logged).not.toContain('/usr/lib');
  });

  it('a database failure during a render rejects nothing and the next job still renders', async () => {
    const s = setup();
    const a = job(s.db);
    const b = job(s.db);
    await frames(s.dataDir, a, 2);
    await frames(s.dataDir, b, 2);
    const realUpdate = s.db.update.bind(s.db);
    let fail = false;
    vi.spyOn(s.db, 'update').mockImplementation(((t: never) => {
      if (fail) throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
      return realUpdate(t);
    }) as never);
    const run: FfmpegRunner = async (_bin, _args, { cwd }) => {
      if (cwd.endsWith(a)) {
        fail = true;
        throw new Error('boom');
      }
      fail = false;
      writeFileSync(join(cwd, 'timelapse.mp4.tmp'), 'x');
    };
    const rejections: unknown[] = [];
    const onRej = (e: unknown) => rejections.push(e);
    process.on('unhandledRejection', onRej);
    try {
      const r = make(s, run);
      r.enqueue(a);
      r.enqueue(b);
      await r.idle();
      await new Promise((res) => setTimeout(res, 20));
    } finally {
      process.off('unhandledRejection', onRej);
    }
    expect(rejections).toEqual([]);
    expect(statusOf(s.db, b).timelapseStatus).toBe('ready');
    expect(log.error).toHaveBeenCalled();
  });

  it('rejects job ids that could leave the timelapse folder', () => {
    for (const id of ['', '..', 'a/b', '../x']) expect(() => timelapseDir('/data', id)).toThrow();
  });

  it('the timeout aborts the runner and gives failed', async () => {
    const s = setup();
    const id = job(s.db);
    await frames(s.dataDir, id, 3);
    let aborted = false;
    const run: FfmpegRunner = (_b, _a, { signal }) =>
      new Promise((_res, rej) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          rej(new Error('aborted'));
        });
      });
    const r = make(s, run, 20);
    r.enqueue(id);
    await r.idle();
    expect(aborted).toBe(true);
    expect(log.warn.mock.calls.at(-1)![0]).toMatchObject({ error: 'timed out' });
    expect(statusOf(s.db, id).timelapseStatus).toBe('failed');
    expect(readdirSync(framesDir(s.dataDir, id))).toHaveLength(3);
  });

  /** A runner that waits until it is aborted, then rejects like spawnFfmpeg. */
  const hangingRunner = () => {
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const run: FfmpegRunner = (_b, _a, { cwd, signal }) =>
      new Promise((_res, rej) => {
        writeFileSync(join(cwd, 'timelapse.mp4.tmp'), 'partial');
        started();
        signal.addEventListener('abort', () => rej(new Error('ffmpeg stopped')));
      });
    return { run, running };
  };

  it('stop aborts the running render, clears the queue and leaves the jobs to be recovered', async () => {
    const s = setup();
    const a = job(s.db);
    const b = job(s.db);
    await frames(s.dataDir, a, 3);
    await frames(s.dataDir, b, 3);
    const h = hangingRunner();
    const r = make(s, vi.fn(h.run));
    r.enqueue(a);
    r.enqueue(b);
    await h.running;
    await r.stop();
    expect(existsSync(join(timelapseDir(s.dataDir, a), 'timelapse.mp4.tmp'))).toBe(false);
    expect(readdirSync(framesDir(s.dataDir, a))).toHaveLength(3);
    expect(statusOf(s.db, a).timelapseStatus).toBe('rendering');
    expect(statusOf(s.db, b).timelapseStatus).toBe('rendering');
    r.enqueue(b);
    await r.idle();
    expect(statusOf(s.db, b).timelapseStatus).toBe('rendering');
  });

  it('drop ends a running render for a deleted job without recreating files', async () => {
    const s = setup();
    log.error.mockClear();
    const a = job(s.db);
    const b = job(s.db);
    await frames(s.dataDir, a, 3);
    await frames(s.dataDir, b, 3);
    const h = hangingRunner();
    const run = vi.fn(h.run);
    const r = make(s, run);
    r.enqueue(a);
    r.enqueue(b);
    await h.running;
    s.db.delete(jobs).where(eq(jobs.id, a)).run();
    await r.drop([a, b]);
    await removeTimelapse(s.dataDir, a);
    await removeTimelapse(s.dataDir, b);
    await r.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(existsSync(timelapseDir(s.dataDir, a))).toBe(false);
    expect(existsSync(timelapseDir(s.dataDir, b))).toBe(false);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('a render that finishes after its job was dropped publishes nothing', async () => {
    const s = setup();
    const a = job(s.db);
    await frames(s.dataDir, a, 3);
    let finish!: () => void;
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const run: FfmpegRunner = async (_b, _a, { cwd }) => {
      started();
      await new Promise<void>((r) => (finish = r));
      writeFileSync(join(cwd, 'timelapse.mp4.tmp'), 'x');
    };
    const r = make(s, run);
    r.enqueue(a);
    await running;
    const dropped = r.drop([a]);
    finish();
    await dropped;
    await removeTimelapse(s.dataDir, a);
    await r.idle();
    expect(existsSync(timelapseDir(s.dataDir, a))).toBe(false);
  });

  it('does not queue a job whose timelapse was deleted', async () => {
    const s = setup();
    const id = job(s.db, { timelapseStatus: null });
    const run = okRunner();
    const r = make(s, run);
    r.enqueue(id);
    await r.idle();
    expect(run).not.toHaveBeenCalled();
    expect(statusOf(s.db, id).timelapseStatus).toBeNull();
  });

  it('renders one job at a time, in order', async () => {
    const s = setup();
    const a = job(s.db);
    const b = job(s.db);
    await frames(s.dataDir, a, 2);
    await frames(s.dataDir, b, 2);
    const events: string[] = [];
    let running = 0;
    const run: FfmpegRunner = async (_bin, _args, { cwd }) => {
      running++;
      expect(running).toBe(1);
      events.push(cwd.endsWith(a) ? 'a' : 'b');
      await new Promise((r) => setTimeout(r, 15));
      writeFileSync(join(cwd, 'timelapse.mp4.tmp'), 'x');
      running--;
    };
    const r = make(s, run);
    r.enqueue(a);
    r.enqueue(b);
    r.enqueue(b);
    await r.idle();
    expect(events).toEqual(['a', 'b']);
    expect(statusOf(s.db, b).timelapseStatus).toBe('ready');
  });

  it('recover queues rendering, ended capturing and failed-with-frames jobs, not active ones', async () => {
    const s = setup();
    const rendering = job(s.db, { timelapseStatus: 'rendering' });
    const ended = job(s.db, { status: 'cancelled', timelapseStatus: 'capturing' });
    const retry = job(s.db, { timelapseStatus: 'failed' });
    const failedEmpty = job(s.db, { timelapseStatus: 'failed' });
    const active = job(s.db, { status: 'printing', timelapseStatus: 'capturing' });
    const ready = job(s.db, { timelapseStatus: 'ready' });
    for (const id of [rendering, ended, retry, active, ready]) await frames(s.dataDir, id, 2);
    const run = okRunner();
    const r = make(s, run);
    await r.recover();
    await r.idle();
    const seen = (run as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[2].cwd.split('/').pop()).sort();
    expect(seen).toEqual([rendering, ended, retry].sort());
    expect(statusOf(s.db, active).timelapseStatus).toBe('capturing');
    expect(statusOf(s.db, failedEmpty).timelapseStatus).toBe('failed');
    expect(statusOf(s.db, ready).timelapseStatus).toBe('ready');
  });
});

describe('spawnFfmpeg', () => {
  it('stops the process on abort and rejects only after it exited', async () => {
    const ctl = new AbortController();
    const p = spawnFfmpeg('sleep', ['30'], { cwd: tmpdir(), signal: ctl.signal });
    setTimeout(() => ctl.abort(), 30);
    const t = Date.now();
    await expect(p).rejects.toThrow(/stopped/);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('rejects with a spawn ENOENT for a missing binary', async () => {
    await expect(spawnFfmpeg('/nonexistent/ffmpeg', [], { cwd: tmpdir(), signal: new AbortController().signal })).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('real ffmpeg', () => {
  it.skipIf(!hasFfmpeg)('real ffmpeg renders a playable mp4', async () => {
    const s = setup();
    const id = job(s.db);
    mkdirSync(framesDir(s.dataDir, id), { recursive: true });
    for (let i = 1; i <= 3; i++) {
      const jpg = join(s.dataDir, `src${i}.jpg`);
      execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${['red', 'green', 'blue'][i - 1]}:s=65x49`, '-frames:v', '1', jpg]);
      await writeFrame(framesDir(s.dataDir, id), i, readFileSync(jpg));
    }
    const r = new TimelapseRenderer({ db: s.db, dataDir: s.dataDir, ffmpeg: 'ffmpeg', log });
    r.enqueue(id);
    await r.idle();
    expect(statusOf(s.db, id).timelapseStatus).toBe('ready');
    const head = readFileSync(videoPath(s.dataDir, id)).subarray(4, 8).toString('latin1');
    expect(head).toBe('ftyp');
  });
});
