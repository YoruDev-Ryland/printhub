import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { backoffDelayMs } from './hub-connection.js';
import type { Logger } from './log.js';

/** The go2rtc release the agent bundles; the hub's compose files pin the same version. */
export const GO2RTC_VERSION = '1.10.0';

/** go2rtc's stream name for a printer camera: `ph_` + 32 hex characters (same scheme as the hub). */
export function streamName(printerId: string, cameraId: string): string {
  return `ph_${createHash('sha256').update(`${printerId}\n${cameraId}`).digest('hex').slice(0, 32)}`;
}

const fingerprint = (source: string): string => createHash('sha256').update(source).digest('hex');

/** go2rtc API credentials (HTTP basic auth). */
export interface Go2rtcAuth {
  username: string;
  password: string;
}

/** Fresh random API credentials: the agent generates them for every go2rtc start and keeps them in memory. */
export function newGo2rtcAuth(): Go2rtcAuth {
  return { username: `ph_${randomBytes(12).toString('base64url')}`, password: randomBytes(32).toString('base64url') };
}

/**
 * Client for go2rtc's HTTP API (the hub has the same one in apps/server/src/cameras/go2rtc.ts; the agent
 * cannot import hub code). Camera sources go only into the PUT query string: never into errors or logs.
 * With credentials (from `auth` or the URL's user info) every request and the ws upgrade carry basic auth.
 */
export class Go2rtcClient {
  readonly baseUrl: string;
  /** Headers for every request to go2rtc, the ws upgrade included: `authorization` when there are credentials. */
  readonly headers: Record<string, string>;
  private readonly registered = new Map<string, string>();

  constructor(baseUrl: string, auth?: Go2rtcAuth) {
    const u = new URL(baseUrl);
    const creds = auth ?? (u.username ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } : null);
    u.username = '';
    u.password = '';
    this.baseUrl = u.toString().replace(/\/+$/, '');
    this.headers = creds ? { authorization: `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}` } : {};
  }

  /** `PUT /api/streams?name=&src=` (idempotent). */
  async registerStream(name: string, source: string, signal?: AbortSignal): Promise<void> {
    const url = `${this.baseUrl}/api/streams?name=${encodeURIComponent(name)}&src=${encodeURIComponent(source)}`;
    const res = await fetch(url, { method: 'PUT', headers: this.headers, signal });
    await res.body?.cancel(); // go2rtc's error text can quote the source
    if (!res.ok) throw new Error(`go2rtc refused stream ${name} (HTTP ${res.status})`);
    this.registered.set(name, fingerprint(source));
  }

  /** Registers the stream unless go2rtc already has it with this source (checked each time: go2rtc may have restarted). */
  async ensureStream(name: string, source: string, signal?: AbortSignal): Promise<void> {
    if (this.registered.get(name) === fingerprint(source)) {
      const res = await fetch(`${this.baseUrl}/api/streams?src=${encodeURIComponent(name)}`, { headers: this.headers, signal });
      await res.body?.cancel();
      if (res.ok) return;
      this.registered.delete(name);
    }
    await this.registerStream(name, source, signal);
  }

  /** `GET /api/frame.jpeg?src=`. */
  frame(name: string, signal?: AbortSignal): Promise<Response> {
    return fetch(`${this.baseUrl}/api/frame.jpeg?src=${encodeURIComponent(name)}`, { headers: this.headers, signal });
  }

  /** `ws://…/api/ws?src=`; dial it with {@link headers}. */
  wsUrl(name: string): string {
    const u = new URL(`${this.baseUrl}/api/ws`);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.searchParams.set('src', name);
    return u.toString();
  }
}

/** Where AgentCameras gets its go2rtc: the supervised child process, or a fixed URL in tests. */
export interface Go2rtcProvider {
  /** A client for a running go2rtc; starts it on first use. */
  client(): Promise<Go2rtcClient>;
  stop(): Promise<void>;
}

/** The go2rtc binary: `PRINTHUB_AGENT_GO2RTC` (development), else next to the agent executable. */
export function go2rtcBinary(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.PRINTHUB_AGENT_GO2RTC) return env.PRINTHUB_AGENT_GO2RTC;
  return join(dirname(execPath), platform === 'win32' ? 'go2rtc.exe' : 'go2rtc');
}

/**
 * The go2rtc modules the camera relay needs (go2rtc v1.10.0 main.go: `app: modules`; anything not listed is
 * never initialised): the API and its WebSocket endpoint, HTTP(S) sources (Moonraker webcams), MJPEG frames
 * and streams, MSE over the WebSocket (the web player asks for it first), ffmpeg sources (the simulator
 * camera), which go2rtc runs through its exec module, and rtsp for its client side only (`rtsp`, `rtsps` and
 * `rtspx` sources, Bambu cameras): the RTSP server stays off with `rtsp.listen: ''` (go2rtc v1.10.0
 * internal/rtsp/rtsp.go registers the client handlers before it checks the listen address). Left out on
 * purpose: echo and expr (they run commands or scripts), webrtc, rtmp, srtp and homekit (servers), hass,
 * onvif, debug, ngrok, pinggy and the other camera clouds.
 */
export const GO2RTC_MODULES = ['api', 'ws', 'http', 'mjpeg', 'mp4', 'ffmpeg', 'exec', 'rtsp'] as const;

/**
 * The `bambu` ffmpeg input template (go2rtc `ffmpeg:` config map, used as `#input=bambu`; v1.10.0
 * internal/ffmpeg/ffmpeg.go merges the map into its defaults and replaces `{input}`). Same string as the hub's.
 */
export const BAMBU_FFMPEG_INPUT = '-use_wallclock_as_timestamps 1 -probesize 1000000 -analyzeduration 500000 -rtsp_transport tcp -i {input}';

/** `<bin> -version` exits 0. */
function runVersion(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(bin, ['-version'], { timeout: 5_000, windowsHide: true }, (err) => resolve(!err));
  });
}

/** The ffmpeg that go2rtc will find: next to the go2rtc binary first, else on PATH (see {@link withFfmpegDir}). */
export async function detectFfmpeg(
  go2rtcBin: string,
  run: (bin: string) => Promise<boolean> = runVersion,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const sibling = join(dirname(go2rtcBin), platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return (await run(sibling)) || (await run('ffmpeg'));
}

/** go2rtc's environment with its own directory first on PATH, so an ffmpeg next to it is the one `ffmpeg` resolves to. */
function withFfmpegDir(go2rtcBin: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const dir = dirname(go2rtcBin);
  return { ...env, [key]: env[key] ? `${dir}${delimiter}${env[key]}` : dir };
}

/**
 * The only API endpoints registered (go2rtc `api: allow_paths`): what Go2rtcClient uses, plus `/api`, the
 * readiness check. Everything else (`/api/config`, `/api/restart`, `/api/exit`, `/api/log`, the web UI…)
 * is not served at all.
 */
export const GO2RTC_API_PATHS = ['/api', '/api/streams', '/api/frame.jpeg', '/api/ws'] as const;

/** The only program go2rtc's exec module may start (go2rtc `exec: allow_paths`, matched against argv[0]). */
export const GO2RTC_EXEC_PATHS = ['ffmpeg'] as const;

export type Go2rtcConfig = Record<string, Record<string, string | boolean | readonly string[]>>;

/**
 * go2rtc's whole configuration, hardened, every option checked against the v1.10.0 source:
 * - the `ffmpeg.bambu` input template for Bambu's RTSPS camera (ffmpeg sources only run through exec);
 * - the API on loopback only, with basic auth that go2rtc also demands from localhost (`local_auth`), so
 *   another local user cannot use it to start processes or read camera URLs;
 * - only the modules, endpoints and exec binary listed above;
 * - every other listener off (the agent opens no inbound ports).
 * Streams are added at runtime with PUT, which go2rtc also writes into this (temporary) file.
 */
export function go2rtcConfig(port: number, auth: Go2rtcAuth): Go2rtcConfig {
  return {
    app: { modules: GO2RTC_MODULES },
    api: {
      listen: `127.0.0.1:${port}`,
      username: auth.username,
      password: auth.password,
      local_auth: true,
      allow_paths: GO2RTC_API_PATHS,
    },
    exec: { allow_paths: GO2RTC_EXEC_PATHS },
    ffmpeg: { bambu: BAMBU_FFMPEG_INPUT },
    rtsp: { listen: '' },
    webrtc: { listen: '' },
    srtp: { listen: '' },
    rtmp: { listen: '' },
    log: { level: 'error' },
  };
}

/**
 * The config as YAML (two levels; strings JSON-quoted, lists as JSON flow sequences, which are YAML too).
 * Real YAML rather than JSON: go2rtc patches the file when a stream is added, and only produces a
 * well-formed file when it started as YAML block mappings.
 */
export function toYaml(config: Go2rtcConfig): string {
  return Object.entries(config)
    .map(([section, values]) => `${section}:\n${Object.entries(values).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}\n`).join('')}`)
    .join('');
}

export interface Go2rtcTimings {
  backoffBaseMs: number;
  backoffCapMs: number;
  /** How long go2rtc may take to answer its API after a start. */
  readyTimeoutMs: number;
  /** A process that ran this long counts as healthy: the next restart starts from the base backoff. */
  stableAfterMs: number;
}

const DEFAULT_TIMINGS: Go2rtcTimings = {
  backoffBaseMs: 1_000,
  backoffCapMs: 30_000,
  readyTimeoutMs: 10_000,
  stableAfterMs: 30_000,
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Running {
  child: ChildProcess;
  dir: string;
  client: Go2rtcClient;
  startedAt: number;
}

/**
 * Supervises the agent's go2rtc child process: started on the first camera request, with its
 * config in a private temp directory (deleted when the process exits), and restarted with backoff
 * (1 s doubling to 30 s, ±20 %) whenever it exits. Its output is discarded: go2rtc's log lines can name
 * camera sources.
 */
export class Go2rtcProcess implements Go2rtcProvider {
  private readonly timings: Go2rtcTimings;
  private running: Running | null = null;
  /** A process started but not answering yet: killed on failure, at stop() and at process exit too. */
  private launching: Running | null = null;
  private exitHooked = false;
  private starting: Promise<Go2rtcClient> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = false;
  private readonly onExit = (): void => this.killNow();

  constructor(
    private readonly opts: {
      binary: string;
      log: Logger;
      timings?: Partial<Go2rtcTimings>;
      /** Where the private config directories go (default: the OS temp dir). */
      tmpRoot?: string;
    },
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...opts.timings };
  }

  client(): Promise<Go2rtcClient> {
    if (this.stopped) return Promise.reject(new Error('go2rtc is stopped'));
    if (this.running) return Promise.resolve(this.running.client);
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    await this.starting?.catch(() => undefined);
    const r = this.running;
    this.running = null;
    process.off('exit', this.onExit);
    this.exitHooked = false;
    if (!r) return;
    await new Promise<void>((resolve) => {
      if (r.child.exitCode !== null || r.child.signalCode !== null) return resolve();
      const timer = setTimeout(() => r.child.kill('SIGKILL'), 2_000);
      r.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      r.child.kill();
    });
    rmSync(r.dir, { recursive: true, force: true });
  }

  private async start(): Promise<Go2rtcClient> {
    const port = await freePort();
    const dir = mkdtempSync(join(this.opts.tmpRoot ?? tmpdir(), 'printhub-go2rtc-'));
    const file = join(dir, 'go2rtc.yaml');
    // New credentials for every start; they live in this 0600 file (in a private temp dir) and in memory only.
    const auth = newGo2rtcAuth();
    writeFileSync(file, toYaml(go2rtcConfig(port, auth)), { mode: 0o600 });
    const client = new Go2rtcClient(`http://127.0.0.1:${port}`, auth);

    let child: ChildProcess;
    try {
      child = spawn(this.opts.binary, ['-config', file], { stdio: 'ignore', windowsHide: true, env: withFfmpegDir(this.opts.binary) });
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw this.unavailable(err);
    }
    const r: Running = { child, dir, client, startedAt: Date.now() };
    this.launching = r;
    if (!this.exitHooked) {
      // Once per instance, not per start: repeated crashes must not pile up listeners.
      process.on('exit', this.onExit);
      this.exitHooked = true;
    }

    const exited = new Promise<Error>((resolve) => {
      child.once('error', (err) => resolve(this.unavailable(err)));
      child.once('exit', (code, signal) => resolve(new Error(`go2rtc exited (${signal ?? `code ${code}`})`)));
    });
    child.once('exit', (code, signal) => this.exited(r, code, signal));
    child.once('error', () => this.exited(r, null, null));

    const ready = await Promise.race([this.waitReady(client), exited]);
    if (ready instanceof Error || this.stopped) {
      // Not answering (or stopped meanwhile): this process must not outlive the attempt.
      await this.reap(r);
      if (this.launching === r) this.launching = null;
      throw ready instanceof Error ? ready : new Error('go2rtc is stopped');
    }
    this.launching = null;
    this.running = r;
    this.opts.log.info(`go2rtc started on 127.0.0.1:${port}`);
    return client;
  }

  /** Kills a process that never became ready (SIGKILL), waits for its exit (2 s at most) and removes its config. */
  private async reap(r: Running): Promise<void> {
    const { child } = r;
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill('SIGKILL');
      });
    }
    rmSync(r.dir, { recursive: true, force: true });
  }

  private async waitReady(client: Go2rtcClient): Promise<true | Error> {
    const deadline = Date.now() + this.timings.readyTimeoutMs;
    while (Date.now() < deadline && !this.stopped) {
      try {
        const res = await fetch(`${client.baseUrl}/api`, { headers: client.headers, signal: AbortSignal.timeout(1_000) });
        await res.body?.cancel();
        if (res.ok) return true;
      } catch {
        // not listening yet
      }
      await sleep(100);
    }
    return new Error('go2rtc did not start in time');
  }

  private exited(r: Running, code: number | null, signal: NodeJS.Signals | null): void {
    rmSync(r.dir, { recursive: true, force: true });
    if (this.running !== r) return; // a start that failed, or stop()
    this.running = null;
    if (this.stopped) return;
    if (Date.now() - r.startedAt >= this.timings.stableAfterMs) this.attempt = 0;
    this.scheduleRestart(`go2rtc exited (${signal ?? `code ${code}`})`);
  }

  private scheduleRestart(why: string): void {
    const delay = backoffDelayMs(this.attempt++, Math.random, this.timings.backoffBaseMs, this.timings.backoffCapMs);
    this.opts.log.warn(`${why}; restarting in ${(delay / 1000).toFixed(1)} s`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped || this.running) return;
      this.client().catch((err: unknown) => {
        if (!this.stopped && !this.running && !this.restartTimer) this.scheduleRestart(`go2rtc restart failed: ${(err as Error).message}`);
      });
    }, delay);
  }

  /** Process exit: synchronous last-chance cleanup so no config file (which lists camera sources) is left behind. */
  private killNow(): void {
    for (const r of [this.running, this.launching]) {
      if (!r) continue;
      r.child.kill();
      rmSync(r.dir, { recursive: true, force: true });
    }
  }

  private unavailable(err: unknown): Error {
    const code = (err as NodeJS.ErrnoException)?.code;
    return new Error(code === 'ENOENT' ? `go2rtc is not installed (${this.opts.binary} not found)` : `go2rtc could not be started${code ? ` (${code})` : ''}`);
  }
}
