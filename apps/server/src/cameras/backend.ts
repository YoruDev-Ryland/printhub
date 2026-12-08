import WebSocket from 'ws';
import type { PrinterDriver } from '@printhub/drivers';
import { AgentFfmpegMissingError, AgentTimeoutError } from '../agents/hub.js';
import { RemotePrinter } from '../agents/remote-printer.js';
import { Go2rtcClient, streamName } from './go2rtc.js';

/** The hub has no go2rtc (PRINTHUB_GO2RTC_URL unset), so built-in printers have no camera relay. */
export class CameraRelayMissing extends Error {
  constructor() {
    super('Camera relay is not configured');
    this.name = 'CameraRelayMissing';
  }
}

/** The camera, its relay or its agent cannot deliver right now. Deliberately carries no detail. */
export class CameraUnavailable extends Error {
  constructor() {
    super('Camera unavailable');
    this.name = 'CameraUnavailable';
  }
}

/** The agent runs without ffmpeg, which snapshots of this camera need. The message names the agent and is safe to show. */
export class CameraNeedsFfmpeg extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CameraNeedsFfmpeg';
  }
}

/** The camera (or its agent) did not answer in time. */
export class CameraTimeout extends Error {
  constructor() {
    super('Camera did not respond');
    this.name = 'CameraTimeout';
  }
}

export interface CameraBackend {
  /** One JPEG. Throws CameraRelayMissing, CameraUnavailable, CameraNeedsFfmpeg or CameraTimeout. */
  frame(printerId: string, cameraId: string): Promise<Buffer>;
  /**
   * An open socket speaking go2rtc's /api/ws protocol for this camera, paused so no message is lost before
   * the caller listens (relay() resumes it). Same errors as frame().
   */
  openStream(printerId: string, cameraId: string): Promise<WebSocket>;
}

export interface CameraTimings {
  frameTimeoutMs: number;
  streamOpenTimeoutMs: number;
}

const DEFAULT_TIMINGS: CameraTimings = { frameTimeoutMs: 8_000, streamOpenTimeoutMs: 10_000 };

/** Largest message accepted from a camera socket (go2rtc MSE segments, MJPEG frames). */
export const CAMERA_MAX_PAYLOAD = 16 * 1024 * 1024;

type DriverLookup = { get(printerId: string): PrinterDriver | undefined };

const isAbort = (err: unknown): boolean =>
  err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');

/** Camera errors pass through; timeouts become CameraTimeout; anything else (network, go2rtc errors) becomes CameraUnavailable. */
function cameraError(err: unknown): Error {
  if (err instanceof CameraRelayMissing || err instanceof CameraUnavailable || err instanceof CameraNeedsFfmpeg || err instanceof CameraTimeout) return err;
  if (isAbort(err)) return new CameraTimeout();
  return new CameraUnavailable();
}

/**
 * Built-in printers (simulators, printers the hub reaches directly): the hub's own go2rtc, fed with
 * `driver.cameraSource()`. Streams are registered on demand; go2rtc starts a camera when the first
 * consumer arrives and stops it when the last one leaves.
 */
export class LocalCameraBackend implements CameraBackend {
  private readonly timings: CameraTimings;

  constructor(
    private readonly go2rtc: Go2rtcClient | null,
    private readonly drivers: DriverLookup,
    timings: Partial<CameraTimings> = {},
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  get configured(): boolean {
    return this.go2rtc !== null;
  }

  async frame(printerId: string, cameraId: string): Promise<Buffer> {
    const { client, name, source } = this.resolve(printerId, cameraId);
    const signal = AbortSignal.timeout(this.timings.frameTimeoutMs);
    try {
      await client.ensureStream(name, source, signal);
      const res = await client.frame(name, signal);
      if (!res.ok) {
        await res.body?.cancel();
        throw new CameraUnavailable();
      }
      const jpeg = Buffer.from(await res.arrayBuffer());
      if (jpeg.length === 0) throw new CameraUnavailable(); // go2rtc's answer when the producer failed
      return jpeg;
    } catch (err) {
      throw cameraError(err);
    }
  }

  async openStream(printerId: string, cameraId: string): Promise<WebSocket> {
    const { client, name, source } = this.resolve(printerId, cameraId);
    const signal = AbortSignal.timeout(this.timings.streamOpenTimeoutMs);
    try {
      await client.ensureStream(name, source, signal);
    } catch (err) {
      throw cameraError(err);
    }
    const ws = new WebSocket(client.wsUrl(name), { maxPayload: CAMERA_MAX_PAYLOAD, headers: client.headers });
    return new Promise<WebSocket>((resolve, reject) => {
      const fail = (err: Error): void => {
        cleanup();
        ws.terminate();
        reject(err);
      };
      const onAbort = (): void => fail(new CameraTimeout());
      const onError = (): void => fail(new CameraUnavailable());
      const onOpen = (): void => {
        cleanup();
        ws.pause(); // relay() resumes once it listens
        resolve(ws);
      };
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
        ws.off('error', onError);
        ws.off('unexpected-response', onError);
        ws.off('open', onOpen);
        ws.on('error', () => {}); // later errors end in 'close', which the relay handles
      };
      if (signal.aborted) return fail(new CameraTimeout());
      signal.addEventListener('abort', onAbort);
      ws.once('error', onError);
      ws.once('unexpected-response', onError);
      ws.once('open', onOpen);
    });
  }

  private resolve(printerId: string, cameraId: string): { client: Go2rtcClient; name: string; source: string } {
    if (!this.go2rtc) throw new CameraRelayMissing();
    const source = this.drivers.get(printerId)?.cameraSource?.(cameraId) ?? null;
    if (!source) throw new CameraUnavailable();
    return { client: this.go2rtc, name: streamName(printerId, cameraId), source };
  }
}

/**
 * Printers on a remote agent: frames and streams come through the agent's connection, from the go2rtc it
 * runs next to the printers. The camera source never leaves the agent.
 */
export class RemoteCameraBackend implements CameraBackend {
  constructor(private readonly drivers: DriverLookup) {}

  async frame(printerId: string, cameraId: string): Promise<Buffer> {
    const printer = this.printer(printerId);
    try {
      return await printer.cameraFrame(cameraId);
    } catch (err) {
      if (err instanceof AgentFfmpegMissingError) throw new CameraNeedsFfmpeg(err.message);
      throw err instanceof AgentTimeoutError ? new CameraTimeout() : new CameraUnavailable();
    }
  }

  async openStream(printerId: string, cameraId: string): Promise<WebSocket> {
    const printer = this.printer(printerId);
    try {
      return await printer.openCameraStream(cameraId);
    } catch (err) {
      throw err instanceof AgentTimeoutError ? new CameraTimeout() : new CameraUnavailable();
    }
  }

  private printer(printerId: string): RemotePrinter {
    const driver = this.drivers.get(printerId);
    if (!(driver instanceof RemotePrinter) || !driver.isAgentConnected()) throw new CameraUnavailable();
    return driver;
  }
}

const frameKey = (printerId: string, cameraId: string): string => `${printerId}\0${cameraId}`;

/** Every printer's camera backend: printers on an agent use {@link RemoteCameraBackend}, all others {@link LocalCameraBackend}. */
export class PrinterCameras implements CameraBackend {
  readonly local: LocalCameraBackend;
  readonly remote: RemoteCameraBackend;
  private readonly latest = new Map<string, { jpeg: Buffer; at: number }>();

  constructor(
    go2rtc: Go2rtcClient | null,
    private readonly drivers: DriverLookup,
  ) {
    this.local = new LocalCameraBackend(go2rtc, drivers);
    this.remote = new RemoteCameraBackend(drivers);
  }

  backendFor(printerId: string): LocalCameraBackend | RemoteCameraBackend {
    return this.drivers.get(printerId) instanceof RemotePrinter ? this.remote : this.local;
  }

  /** A fresh frame, which also becomes the camera's latest (see {@link latestFrame}). */
  async frame(printerId: string, cameraId: string): Promise<Buffer> {
    const jpeg = await this.backendFor(printerId).frame(printerId, cameraId);
    this.remember(printerId, cameraId, jpeg);
    return jpeg;
  }

  /**
   * The newest frame any viewer or timelapse fetched from this camera, and when. Kept in memory only (one per
   * camera), so a page can show a picture at once while a fresh one is on its way.
   */
  latestFrame(printerId: string, cameraId: string): { jpeg: Buffer; at: number } | null {
    return this.latest.get(frameKey(printerId, cameraId)) ?? null;
  }

  remember(printerId: string, cameraId: string, jpeg: Buffer, at = Date.now()): void {
    this.latest.set(frameKey(printerId, cameraId), { jpeg, at });
  }

  /** Drops a removed printer's frames. */
  forget(printerId: string): void {
    for (const key of [...this.latest.keys()]) if (key.startsWith(`${printerId}\0`)) this.latest.delete(key);
  }

  openStream(printerId: string, cameraId: string): Promise<WebSocket> {
    return this.backendFor(printerId).openStream(printerId, cameraId);
  }
}
