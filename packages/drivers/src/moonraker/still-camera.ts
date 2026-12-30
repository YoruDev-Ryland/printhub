import { randomBytes } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StillCameraOptions {
  /** The picture the printer keeps rewriting while its camera is awake. */
  url: string;
  headers: Record<string, string>;
  /** Asks the printer to wake its camera; it falls asleep again by itself a few minutes later. */
  wake: () => Promise<void>;
  timings?: Partial<StillCameraTimings>;
}

export interface StillCameraTimings {
  pollMs: number;
  /** While someone watches, the camera is woken again this often, before it falls asleep. */
  keepAwakeMs: number;
  /** No new picture for this long: wake the camera again (it slept, or missed the first request). */
  rewakeMs: number;
  /** No new picture for this long: the camera is gone, and viewers are told by ending their stream. */
  giveUpMs: number;
  readTimeoutMs: number;
}

const DEFAULT_TIMINGS: StillCameraTimings = { pollMs: 200, keepAwakeMs: 60_000, rewakeMs: 5_000, giveUpMs: 20_000, readTimeoutMs: 5_000 };
/** A viewer with more than this still unsent skips pictures instead of piling them up. */
const MAX_UNSENT = 2 * 1024 * 1024;
const MAX_PICTURE = 8 * 1024 * 1024;
/** A picture written within this long of being read counts as live, so the first one needn't wait for a change. */
const FRESH_MS = 2_000;
const BOUNDARY = 'printhub';

/** Starts as a JPEG and reached its end marker: the printer rewrites the file in place, so a read can catch half of one. */
function isWhole(jpeg: Buffer): boolean {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return false;
  let end = jpeg.length;
  while (end > 2 && jpeg[end - 1] === 0) end--; // some encoders pad with zeros
  return jpeg[end - 2] === 0xff && jpeg[end - 1] === 0xd9;
}

function isFresh(headers: Headers): boolean {
  const written = Date.parse(headers.get('last-modified') ?? '');
  const now = Date.parse(headers.get('date') ?? ''); // the printer's own clock, which may be off
  return Number.isFinite(written) && Number.isFinite(now) && now - written <= FRESH_MS;
}

/**
 * Turns a camera that only offers a still picture into an MJPEG stream, served on a loopback port for the go2rtc
 * running on the same machine. The path is a random token, so other local programs cannot find it. Nothing is asked
 * of the printer while nobody watches.
 */
export class StillCamera {
  private readonly timings: StillCameraTimings;
  private readonly path = `/${randomBytes(18).toString('base64url')}`;
  private readonly viewers = new Set<ServerResponse>();
  private server: Server | null = null;
  private port: number | null = null;
  private polling = false;

  constructor(private readonly opts: StillCameraOptions) {
    this.timings = { ...DEFAULT_TIMINGS, ...opts.timings };
  }

  /** Where go2rtc reads the stream, or null until the relay listens. */
  get source(): string | null {
    return this.port === null ? null : `http://127.0.0.1:${this.port}${this.path}`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      if (req.method !== 'GET' || req.url !== this.path) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`, 'cache-control': 'no-store' });
      res.flushHeaders();
      this.viewers.add(res);
      res.on('error', () => {});
      res.on('close', () => this.viewers.delete(res));
      void this.poll();
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    server.on('error', () => {});
    server.unref();
    if (this.server === server) this.port = (server.address() as AddressInfo).port;
  }

  stop(): void {
    for (const v of this.viewers) v.destroy();
    this.viewers.clear();
    this.server?.close();
    this.server = null;
    this.port = null;
  }

  /** Reads pictures for as long as anyone watches. One loop serves every viewer. */
  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    const t = this.timings;
    let last: Buffer | null = null;
    let newAt = Date.now();
    let wokenAt = -Infinity;
    let first = true;
    try {
      while (this.viewers.size > 0) {
        const read = await this.read();
        if (this.viewers.size === 0) return;
        const now = Date.now();
        if (read && !(last && read.jpeg.equals(last))) {
          // The very first picture may be left from the last time the camera was awake: only a live one is shown.
          if (!first || read.fresh) {
            newAt = now;
            this.show(read.jpeg);
          }
          last = read.jpeg;
        }
        first = false;
        if (now - newAt >= t.giveUpMs) {
          for (const v of this.viewers) v.destroy();
          this.viewers.clear();
          return;
        }
        const wakeEvery = now - newAt < t.rewakeMs ? t.keepAwakeMs : t.rewakeMs;
        if (now - wokenAt >= wakeEvery) {
          wokenAt = now;
          this.opts.wake().catch(() => {}); // the pictures (or their absence) tell whether it worked
        }
        await new Promise((r) => setTimeout(r, t.pollMs));
      }
    } finally {
      this.polling = false;
    }
  }

  private async read(): Promise<{ jpeg: Buffer; fresh: boolean } | null> {
    try {
      const res = await fetch(this.opts.url, { headers: this.opts.headers, signal: AbortSignal.timeout(this.timings.readTimeoutMs) });
      if (!res.ok || Number(res.headers.get('content-length') ?? 0) > MAX_PICTURE) {
        await res.body?.cancel();
        return null;
      }
      const jpeg = Buffer.from(await res.arrayBuffer());
      return isWhole(jpeg) ? { jpeg, fresh: isFresh(res.headers) } : null;
    } catch {
      return null; // unreachable, too slow, or the file changed mid-read: the next round tries again
    }
  }

  private show(jpeg: Buffer): void {
    const head = `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`;
    for (const v of this.viewers) {
      if (v.writableLength > MAX_UNSENT) continue;
      v.write(Buffer.concat([Buffer.from(head), jpeg, Buffer.from('\r\n')]));
    }
  }
}
