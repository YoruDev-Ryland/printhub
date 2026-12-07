import { createHash } from 'node:crypto';

/**
 * go2rtc's stream name for a printer camera: `ph_` + 32 hex characters, derived from both ids. Hashing keeps
 * the name inside go2rtc's safe charset whatever the ids contain, and different cameras can never collide.
 */
export function streamName(printerId: string, cameraId: string): string {
  return `ph_${createHash('sha256').update(`${printerId}\n${cameraId}`).digest('hex').slice(0, 32)}`;
}

/** Fingerprint of a camera source, so the client can tell a changed source without keeping the source itself. */
const fingerprint = (source: string): string => createHash('sha256').update(source).digest('hex');

/** go2rtc refused or failed a request. The message never contains the camera source. */
export class Go2rtcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Go2rtcError';
  }
}

/**
 * The hub's go2rtc configuration, passed inline on its command line in compose.yaml and compose.dev.yaml
 * (a test keeps them equal). Defense in depth, every option checked against go2rtc v1.10.0:
 * - `app: modules`: only what the camera relay needs (the API and its WebSocket, HTTP sources, MJPEG, MSE,
 *   ffmpeg sources for the simulators, which go2rtc runs through exec, and rtsp for its client only: Bambu's
 *   `rtspx://` camera). echo and expr (they run commands), webrtc and the other servers are never loaded.
 * - `rtsp.listen: ''`: the RTSP server stays off (v1.10.0 internal/rtsp/rtsp.go registers the client handlers
 *   before it checks the listen address).
 * - `ffmpeg.bambu`: the input template of the `ffmpeg:…#input=bambu` source (agent's BAMBU_FFMPEG_INPUT).
 * - `exec: allow_paths`: exec may start ffmpeg and nothing else.
 * - `api: allow_paths`: only the endpoints Go2rtcClient uses (and `/api`); no `/api/config`, `/api/restart`,
 *   `/api/exit` or web UI.
 * - Every listener but the API is off. The API publishes no host port in compose.
 * Credentials are optional here: only the printhub container reaches this go2rtc. Put them in
 * PRINTHUB_GO2RTC_URL (`http://user:pass@go2rtc:1984`) if go2rtc is configured with `api: username/password`.
 */
export const HUB_GO2RTC_CONFIG = {
  app: { modules: ['api', 'ws', 'http', 'mjpeg', 'mp4', 'ffmpeg', 'exec', 'rtsp'] },
  api: { listen: ':1984', allow_paths: ['/api', '/api/streams', '/api/frame.jpeg', '/api/ws'] },
  exec: { allow_paths: ['ffmpeg'] },
  ffmpeg: {
    bambu: '-use_wallclock_as_timestamps 1 -probesize 1000000 -analyzeduration 500000 -rtsp_transport tcp -i {input}',
  },
  rtsp: { listen: '' },
  webrtc: { listen: '' },
  srtp: { listen: '' },
  rtmp: { listen: '' },
} as const;

/** go2rtc API credentials (HTTP basic auth). */
export interface Go2rtcAuth {
  username: string;
  password: string;
}

/**
 * Thin client for go2rtc's HTTP API (https://github.com/AlexxIT/go2rtc/tree/v1.10.0/internal/api).
 * Camera sources may carry credentials: they go only into the PUT query string, never into errors or logs.
 * go2rtc writes registered streams into its config file, so it must run with that file on tmpfs (compose)
 * or in a temp file (agent). With credentials (from `auth` or the URL's user info, which is stripped from
 * `baseUrl`) every request and the ws upgrade carry basic auth.
 */
export class Go2rtcClient {
  readonly baseUrl: string;
  /** Headers for every request to go2rtc, the ws upgrade included: `authorization` when there are credentials. */
  readonly headers: Record<string, string>;
  /** name → fingerprint of the source registered under it. */
  private readonly registered = new Map<string, string>();

  constructor(baseUrl: string, auth?: Go2rtcAuth) {
    const u = new URL(baseUrl);
    const creds = auth ?? (u.username ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } : null);
    u.username = '';
    u.password = '';
    this.baseUrl = u.toString().replace(/\/+$/, '');
    this.headers = creds ? { authorization: `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}` } : {};
  }

  /** `PUT /api/streams?name=&src=`: creates or replaces the stream (idempotent). */
  async registerStream(name: string, source: string, signal?: AbortSignal): Promise<void> {
    const url = `${this.baseUrl}/api/streams?name=${encodeURIComponent(name)}&src=${encodeURIComponent(source)}`;
    const res = await fetch(url, { method: 'PUT', headers: this.headers, signal });
    await res.body?.cancel(); // go2rtc's error text can quote the source
    if (!res.ok) throw new Go2rtcError(`go2rtc refused stream ${name} (HTTP ${res.status})`);
    this.registered.set(name, fingerprint(source));
  }

  /**
   * Registers the stream unless go2rtc already has it with this source. Checks go2rtc each time, so a
   * restarted go2rtc (which forgot its streams) is repaired on the next request.
   */
  async ensureStream(name: string, source: string, signal?: AbortSignal): Promise<void> {
    if (this.registered.get(name) === fingerprint(source)) {
      const res = await fetch(`${this.baseUrl}/api/streams?src=${encodeURIComponent(name)}`, { headers: this.headers, signal });
      await res.body?.cancel(); // the stream info lists its producers' URLs
      if (res.ok) return;
      this.registered.delete(name);
    }
    await this.registerStream(name, source, signal);
  }

  /** `GET /api/frame.jpeg?src=`: one JPEG. go2rtc answers 404 for an unknown stream and may answer 200 with no body. */
  frame(name: string, signal?: AbortSignal): Promise<Response> {
    return fetch(`${this.baseUrl}/api/frame.jpeg?src=${encodeURIComponent(name)}`, { headers: this.headers, signal });
  }

  /** `ws://…/api/ws?src=`: go2rtc's WebSocket API (MSE / MJPEG over one socket); dial it with {@link headers}. */
  wsUrl(name: string): string {
    const u = new URL(`${this.baseUrl}/api/ws`);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.searchParams.set('src', name);
    return u.toString();
  }
}
