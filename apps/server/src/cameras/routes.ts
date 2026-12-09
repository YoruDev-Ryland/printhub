import { fastifyCookie } from '@fastify/cookie';
import { can } from '@printhub/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RawData, WebSocket } from 'ws';
import { RemotePrinter } from '../agents/remote-printer.js';
import { requireUser } from '../auth/guard.js';
import { SESSION_COOKIE, hashToken } from '../auth/sessions.js';
import { assertSameOrigin } from '../http/origin.js';
import { HttpError } from '../http-error.js';
import { keepAlive } from '../live/socket-utils.js';
import { grantFor, requirePrinterPermission } from '../printers/access.js';
import {
  CameraNeedsFfmpeg,
  CameraRelayMissing,
  CameraTimeout,
  CameraUnavailable,
  type CameraBackend,
} from './backend.js';

const POLICY_VIOLATION = 1008;
const INTERNAL_ERROR = 1011;
const TRY_AGAIN_LATER = 1013;

/**
 * A browser with more than this queued is too slow for the video stream: its camera socket is closed (1013).
 * Only for streams that can't lose a piece (MSE); see {@link BROWSER_SKIP_BUFFERED} for MJPEG.
 */
export const BROWSER_MAX_BUFFERED = 4 * 1024 * 1024;
/**
 * An MJPEG stream is whole pictures, so a browser with more than this queued just misses the next picture:
 * a slow link (a phone on mobile data, a camera sending 20 Mbit/s) gets fewer frames a second, not a closed
 * stream.
 */
export const BROWSER_SKIP_BUFFERED = 256 * 1024;

/** A whole JPEG picture (it starts with the SOI marker), which is what go2rtc sends in MJPEG mode. */
function isJpeg(data: RawData): boolean {
  return Buffer.isBuffer(data) && data.length > 2 && data[0] === 0xff && data[1] === 0xd8;
}
/** Browser messages sent before the camera side is open (go2rtc's player sends its codecs right away). */
const MAX_EARLY_MESSAGES = 16;

type CamParams = { Params: { id: string; cam: string } };

/** Error → HTTP status and the fixed body. Nothing camera-specific (a source, a go2rtc message) is ever included. */
function httpError(err: unknown): HttpError {
  if (err instanceof CameraRelayMissing) return new HttpError(503, err.message);
  if (err instanceof CameraTimeout) return new HttpError(504, err.message);
  if (err instanceof CameraNeedsFfmpeg) return new HttpError(503, err.message);
  return new HttpError(503, new CameraUnavailable().message);
}

/**
 * go2rtc's text messages are JSON `{type, value}`. An `error` value can quote the camera source, so it is
 * replaced; everything else passes untouched.
 */
function sanitize(data: RawData): RawData | string {
  const text = String(data);
  try {
    const msg = JSON.parse(text) as { type?: unknown };
    if (msg && typeof msg === 'object' && msg.type === 'error') return JSON.stringify({ type: 'error', value: 'Camera unavailable' });
  } catch {
    // not JSON: pass through
  }
  return text;
}

/**
 * Pipes a browser socket and a camera socket (go2rtc's /api/ws, directly or through an agent) both ways,
 * keeping each frame's type. Either side closing closes the other. A browser that falls behind misses MJPEG
 * pictures ({@link BROWSER_SKIP_BUFFERED}); one that falls more than {@link BROWSER_MAX_BUFFERED} behind on
 * anything else is closed with 1013. Returns a function that closes both.
 */
export function relay(
  browser: WebSocket,
  upstream: WebSocket,
  opts: { maxBuffered?: number; skipBuffered?: number; onSkip?: () => void } = {},
): (code: number, reason: string) => void {
  const maxBuffered = opts.maxBuffered ?? BROWSER_MAX_BUFFERED;
  const skipBuffered = opts.skipBuffered ?? BROWSER_SKIP_BUFFERED;
  let done = false;
  const closeBoth = (code: number, reason: string): void => {
    if (done) return;
    done = true;
    browser.close(code, reason);
    upstream.close(1000, 'viewer left');
  };
  upstream.on('message', (data, isBinary) => {
    if (done || browser.readyState !== browser.OPEN) return;
    if (isBinary && browser.bufferedAmount > skipBuffered && isJpeg(data)) {
      opts.onSkip?.();
      return;
    }
    if (browser.bufferedAmount > maxBuffered) {
      closeBoth(TRY_AGAIN_LATER, 'Viewer is too slow');
      return;
    }
    browser.send(isBinary ? data : sanitize(data), { binary: isBinary });
  });
  browser.on('message', (data, isBinary) => {
    if (!done && upstream.readyState === upstream.OPEN) upstream.send(data, { binary: isBinary });
  });
  browser.on('close', () => {
    if (done) return;
    done = true;
    upstream.close(1000, 'viewer left');
  });
  upstream.on('close', (code) => {
    if (done) return;
    done = true;
    if (code === 1000) browser.close(1000, 'Camera stream ended');
    else browser.close(INTERNAL_ERROR, 'Camera unavailable');
  });
  upstream.on('error', () => upstream.terminate());
  upstream.resume(); // camera sockets arrive paused (see CameraBackend.openStream)
  return closeBoth;
}

/**
 * Camera routes. Every request is checked with `view` at the hub: 404 when the user cannot view
 * the printer or the camera is not in its capabilities. Built-in printers use the hub's go2rtc; printers on
 * an agent use the go2rtc on the agent's PC, through the agent's connection.
 */
export async function cameraRoutes(app: FastifyInstance): Promise<void> {
  const { db, bus } = app;

  /** 401 / 404 / 503 before any camera work. Returns the backend that serves this printer. */
  async function target(req: FastifyRequest<CamParams>): Promise<CameraBackend> {
    const { id, cam } = req.params;
    await requirePrinterPermission(req, id, 'view');
    const driver = app.drivers.get(id);
    // An offline agent's printer reports no capabilities, so say "unavailable" before looking for the camera.
    if (driver instanceof RemotePrinter && !driver.isAgentConnected()) throw new HttpError(503, new CameraUnavailable().message);
    const snapshot = driver?.snapshot() ?? app.drivers.snapshot(id);
    if (!snapshot?.capabilities.cameras.some((c) => c.id === cam)) throw new HttpError(404, 'Camera not found');
    const backend = app.cameras.backendFor(id);
    if (backend === app.cameras.local && !app.cameras.local.configured) throw httpError(new CameraRelayMissing());
    return backend;
  }

  /**
   * One JPEG. `?latest=1` answers at once with the newest frame anyone fetched (even while the printer or its
   * agent is offline), and only fetches when there is none. `X-Frame-At` says when the frame was taken.
   */
  app.get<CamParams & { Querystring: { latest?: string } }>('/api/printers/:id/cameras/:cam/frame.jpeg', async (req, reply) => {
    const { id, cam } = req.params;
    const send = (jpeg: Buffer, at: number) =>
      reply.header('cache-control', 'no-store').header('x-frame-at', String(at)).type('image/jpeg').send(jpeg);
    if (req.query.latest === '1') {
      await requirePrinterPermission(req, id, 'view');
      const kept = app.cameras.latestFrame(id, cam);
      if (kept) return send(kept.jpeg, kept.at);
    }
    const backend = await target(req);
    let jpeg: Buffer;
    try {
      jpeg = await backend.frame(id, cam);
    } catch (err) {
      req.log.warn({ printerId: id, cameraId: cam, reason: (err as Error).name }, 'camera frame failed');
      throw httpError(err);
    }
    const at = Date.now();
    app.cameras.remember(id, cam, jpeg, at);
    return send(jpeg, at);
  });

  const backends = new WeakMap<FastifyRequest, CameraBackend>();

  app.get<CamParams>(
    '/api/printers/:id/cameras/:cam/ws',
    {
      websocket: true,
      preValidation: [
        async (req) => assertSameOrigin(req),
        requireUser,
        async (req: FastifyRequest<CamParams>) => {
          backends.set(req, await target(req));
        },
      ],
    },
    (socket, req) => {
      const { id: printerId, cam } = req.params;
      const userId = req.user!.id;
      const tokenHash = hashToken(fastifyCookie.parse(req.headers.cookie ?? '')[SESSION_COOKIE] ?? '');
      const backend = backends.get(req)!;
      backends.delete(req);

      let closeBoth: ((code: number, reason: string) => void) | null = null;
      let ended = false;
      const early: { data: RawData; isBinary: boolean }[] = [];
      const end = (code: number, reason: string): void => {
        if (ended) return;
        ended = true;
        if (closeBoth) closeBoth(code, reason);
        else socket.close(code, reason);
      };

      // Access is re-checked on every grant change: losing view (or the printer, or the session) ends the stream.
      const unsubscribe = bus.subscribe((e) => {
        if (e.type === 'grantsChanged' && e.userId === userId && e.printerId === printerId) {
          if (!can(grantFor(db, printerId, userId), 'view')) end(POLICY_VIOLATION, 'access revoked');
        } else if (e.type === 'printerRemoved' && e.printerId === printerId) {
          end(POLICY_VIOLATION, 'printer removed');
        } else if (e.type === 'sessionEnded' && e.userId === userId && (!e.tokenHash || e.tokenHash === tokenHash)) {
          end(POLICY_VIOLATION, 'session ended');
        }
      });
      keepAlive(socket);
      const onEarly = (data: RawData, isBinary: boolean): void => {
        if (early.length >= MAX_EARLY_MESSAGES) end(POLICY_VIOLATION, 'too many messages before the camera opened');
        else early.push({ data, isBinary });
      };
      socket.on('message', onEarly);
      const openedAt = Date.now();
      let skipped = 0;
      socket.on('close', (code) => {
        ended = true;
        unsubscribe();
        // Why a stream ended is invisible to the browser's user, so it is written down here.
        req.log.info({ printerId, cameraId: cam, code, seconds: Math.round((Date.now() - openedAt) / 1000), skipped }, 'camera stream ended');
      });

      backend.openStream(printerId, cam).then(
        (upstream) => {
          socket.off('message', onEarly);
          if (ended || socket.readyState !== socket.OPEN) {
            upstream.resume(); // it arrives paused; a paused socket would never read the close reply
            upstream.close(1000, 'viewer left');
            return;
          }
          closeBoth = relay(socket, upstream, { onSkip: () => skipped++ });
          for (const m of early.splice(0)) upstream.send(m.data, { binary: m.isBinary });
        },
        (err: unknown) => {
          req.log.warn({ printerId, cameraId: cam, reason: (err as Error).name }, 'camera stream failed');
          end(INTERNAL_ERROR, httpError(err).message);
        },
      );
    },
  );
}
