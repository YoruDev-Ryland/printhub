import WebSocket from 'ws';
import { FRAME_ERROR_FFMPEG_MISSING, type HubToAgent } from '@printhub/shared';
import type { PrinterDriver } from '@printhub/drivers';
import { streamUrl } from './hub-connection.js';
import { streamName, type Go2rtcClient, type Go2rtcProvider } from './go2rtc.js';
import type { Logger } from './log.js';
import type { HubLink } from './runtime.js';

export interface AgentCameraTimings {
  /** Below the hub's 8 s, so the hub gets a clear error rather than its own timeout. */
  frameTimeoutMs: number;
  /** Opening go2rtc's socket; below the hub's 10 s stream-open timeout. */
  streamOpenTimeoutMs: number;
}

const DEFAULT_TIMINGS: AgentCameraTimings = { frameTimeoutMs: 7_500, streamOpenTimeoutMs: 8_000 };

/** The hub is more than this behind on a stream: it is closed (1013) rather than buffering video without bound. */
const MAX_BUFFERED = 4 * 1024 * 1024;
/**
 * Largest camera frame sent to the hub. Sent base64-encoded (4/3 larger) inside a control message, so this
 * stays well under the hub's 16 MiB agent socket limit: a bigger one would close the whole agent connection
 * (1009) and take every printer of this agent offline.
 */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** The body of `res`, or null as soon as it grows past `max` bytes (the rest is never read). */
async function readCapped(res: Response, max: number): Promise<Buffer | null> {
  if (!res.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Largest message from go2rtc or the hub on a stream socket. */
const MAX_PAYLOAD = 16 * 1024 * 1024;

type FrameRequest = Extract<HubToAgent, { type: 'frameRequest' }>;
type OpenStream = Extract<HubToAgent, { type: 'openStream' }>;

/**
 * Cameras of the printers this agent runs. The hub has already checked the viewer's
 * `view` permission; the agent only serves printers it runs.
 * - `frameRequest`: one JPEG from the local go2rtc, sent back as `frame` (base64).
 * - `openStream`: dials the hub's `/api/agent/streams/:streamId` with the agent key and pipes it to the
 *   local go2rtc's `/api/ws` for that camera, both ways, until either side closes.
 *
 * Camera sources (they may hold credentials) go to the local go2rtc only: never to the hub, never to a log.
 */
export class AgentCameras {
  private readonly timings: AgentCameraTimings;
  private readonly offs: (() => void)[];
  private readonly sockets = new Set<WebSocket>();
  private stopped = false;

  constructor(
    private readonly opts: {
      conn: HubLink;
      /** The running driver for a printer id (from AgentRuntime). */
      drivers: (printerId: string) => PrinterDriver | undefined;
      go2rtc: Go2rtcProvider;
      /** Whether ffmpeg is available here (default true). Without it, H.264 cameras cannot give snapshots. */
      ffmpeg?: boolean;
      hubUrl: string;
      agentKey: string;
      log: Logger;
      timings?: Partial<AgentCameraTimings>;
    },
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...opts.timings };
    this.offs = [
      opts.conn.on('frameRequest', (m) => void this.frame(m)),
      opts.conn.on('openStream', (m) => void this.stream(m)),
    ];
  }

  /** Closes every stream and stops go2rtc (agent shutdown). */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const off of this.offs.splice(0)) off();
    for (const s of this.sockets) s.terminate();
    this.sockets.clear();
    await this.opts.go2rtc.stop();
  }

  private source(printerId: string, cameraId: string): string | null {
    return this.opts.drivers(printerId)?.cameraSource?.(cameraId) ?? null;
  }

  /** A go2rtc client with this camera's stream registered, or a short reason why not (never the source). */
  private async prepare(m: { printerId: string; cameraId: string }, signal: AbortSignal): Promise<{ client: Go2rtcClient; name: string } | string> {
    const source = this.source(m.printerId, m.cameraId);
    if (!source) return 'This camera is not on this agent';
    let client: Go2rtcClient;
    try {
      client = await this.opts.go2rtc.client();
    } catch (err) {
      this.opts.log.warn(`camera relay (go2rtc) unavailable: ${(err as Error).message}`);
      return 'The camera relay is not running on this agent';
    }
    const name = streamName(m.printerId, m.cameraId);
    try {
      await client.ensureStream(name, source, signal);
    } catch (err) {
      this.warn(m, 'could not register the camera with go2rtc', err);
      return 'Camera unavailable';
    }
    return { client, name };
  }

  private async frame(m: FrameRequest): Promise<void> {
    const reply = (r: { jpegBase64: string } | { error: string }): void => {
      if (!this.stopped) this.opts.conn.send({ type: 'frame', reqId: m.reqId, ...r });
    };
    const signal = AbortSignal.timeout(this.timings.frameTimeoutMs);
    // A JPEG from an H.264 stream (RTSP family) or any ffmpeg: source needs ffmpeg; the hub words the error.
    if (this.opts.ffmpeg === false && /^(ffmpeg:|rtsps?:|rtspx:)/.test(this.source(m.printerId, m.cameraId) ?? '')) {
      return reply({ error: FRAME_ERROR_FFMPEG_MISSING });
    }
    const ready = await this.prepare(m, signal);
    if (typeof ready === 'string') return reply({ error: ready });
    try {
      const res = await ready.client.frame(ready.name, signal);
      if (!res.ok) {
        await res.body?.cancel();
        this.opts.log.warn(`printer ${m.printerId} camera ${m.cameraId}: go2rtc answered HTTP ${res.status} for a frame`);
        return reply({ error: 'Camera unavailable' });
      }
      const jpeg = await readCapped(res, MAX_FRAME_BYTES);
      if (jpeg === null) {
        this.opts.log.warn(`printer ${m.printerId} camera ${m.cameraId}: frame larger than ${MAX_FRAME_BYTES} bytes, not sent`);
        return reply({ error: 'Camera frame is too large' });
      }
      if (jpeg.length === 0) return reply({ error: 'Camera unavailable' });
      reply({ jpegBase64: jpeg.toString('base64') });
    } catch (err) {
      this.warn(m, 'frame failed', err);
      reply({ error: 'Camera unavailable' });
    }
  }

  private async stream(m: OpenStream): Promise<void> {
    const signal = AbortSignal.timeout(this.timings.streamOpenTimeoutMs);
    const ready = await this.prepare(m, signal);
    let local: WebSocket | null = null;
    if (typeof ready !== 'string') {
      try {
        local = await this.open(new WebSocket(ready.client.wsUrl(ready.name), { maxPayload: MAX_PAYLOAD, headers: ready.client.headers }), signal);
      } catch (err) {
        this.warn(m, 'could not open the go2rtc stream', err);
      }
    }
    if (this.stopped) {
      local?.terminate();
      return;
    }
    // Dial the hub even when the camera failed, and close at once: the viewer learns now instead of after 10 s.
    let hub: WebSocket;
    try {
      hub = await this.open(
        new WebSocket(streamUrl(this.opts.hubUrl, m.streamId), {
          headers: { authorization: `Bearer ${this.opts.agentKey}` },
          maxPayload: MAX_PAYLOAD,
        }),
        AbortSignal.timeout(this.timings.streamOpenTimeoutMs),
      );
    } catch (err) {
      this.warn(m, 'could not open the stream to the hub', err);
      local?.terminate();
      return;
    }
    if (!local || this.stopped) {
      hub.close(1011, 'Camera unavailable');
      local?.terminate();
      return;
    }
    this.pipe(hub, local);
  }

  /** Pipes hub ↔ go2rtc both ways, keeping each frame's type; either side closing closes the other. */
  private pipe(hub: WebSocket, local: WebSocket): void {
    this.sockets.add(hub);
    this.sockets.add(local);
    let done = false;
    const finish = (hubCode: number, reason: string): void => {
      if (done) return;
      done = true;
      this.sockets.delete(hub);
      this.sockets.delete(local);
      if (hub.readyState === WebSocket.OPEN) hub.close(hubCode, reason);
      if (local.readyState === WebSocket.OPEN) local.close(1000, 'viewer left');
      else local.terminate();
    };
    local.on('message', (data, isBinary) => {
      if (done || hub.readyState !== WebSocket.OPEN) return;
      if (hub.bufferedAmount > MAX_BUFFERED) return finish(1013, 'Hub is too slow');
      hub.send(data, { binary: isBinary });
    });
    hub.on('message', (data, isBinary) => {
      if (!done && local.readyState === WebSocket.OPEN) local.send(data, { binary: isBinary });
    });
    local.on('close', (code) => {
      // go2rtc ending a stream nobody asked it to end is the camera's doing: worth a line when chasing drops
      if (!done) this.opts.log.warn(`a camera stream was ended by the camera relay (code ${code})`);
      finish(code === 1000 ? 1000 : 1011, code === 1000 ? 'Camera stream ended' : 'Camera unavailable');
    });
    hub.on('close', () => finish(1000, 'viewer left'));
    local.on('error', () => local.terminate());
    hub.on('error', () => hub.terminate());
    local.resume();
    hub.resume();
  }

  private open(ws: WebSocket, signal: AbortSignal): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const fail = (err: Error): void => {
        signal.removeEventListener('abort', onAbort);
        ws.terminate();
        reject(err);
      };
      const onAbort = (): void => fail(new Error('timed out'));
      if (signal.aborted) return fail(new Error('timed out'));
      signal.addEventListener('abort', onAbort);
      ws.once('unexpected-response', (_req, res) => fail(new Error(`HTTP ${res.statusCode}`)));
      ws.once('error', (err) => fail(err));
      ws.once('open', () => {
        signal.removeEventListener('abort', onAbort);
        ws.on('error', () => {}); // later errors end in 'close'
        // Hold incoming data until pipe() listens: a message can arrive before the promise continuation runs.
        ws.pause();
        resolve(ws);
      });
    });
  }

  /** Logs a camera failure by printer, camera and error name/code only: messages can carry URLs. */
  private warn(m: { printerId: string; cameraId: string }, what: string, err: unknown): void {
    const e = err as NodeJS.ErrnoException;
    const why = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timed out' : (e?.code ?? e?.name ?? 'error');
    this.opts.log.warn(`printer ${m.printerId} camera ${m.cameraId}: ${what} (${why})`);
  }
}
