import type { PrinterSnapshot } from '@printhub/shared';
import type { EventBus } from '../bus/event-bus.js';
import type { PrinterCameras } from './backend.js';

/** A printing (or paused) printer's kept frame is refreshed once it is this old. */
export const ACTIVE_MAX_AGE_MS = 60_000;
/** Any other online printer's. */
export const IDLE_MAX_AGE_MS = 5 * 60_000;
/** After a failed fetch, that camera is left alone for this long. */
export const RETRY_AFTER_MS = 2 * 60_000;
const CHECK_EVERY_MS = 15_000;
/** Cameras fetched at once: frames from an agent share its one connection with everything else. */
const MAX_AT_ONCE = 2;

/**
 * Keeps every online camera's latest frame fresh, so a page has a recent picture to show the moment it opens,
 * whether or not anyone looked lately: one frame a minute while the printer prints, one every five minutes
 * otherwise, and one right away when a camera first appears. Frames go to {@link PrinterCameras.remember} only
 * (memory): nothing is written to disk.
 */
export class FrameKeeper {
  private readonly latest = new Map<string, PrinterSnapshot>();
  private readonly retryAt = new Map<string, number>();
  private readonly fetching = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly cameras: Pick<PrinterCameras, 'frame' | 'latestFrame'>,
    private readonly bus: EventBus,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    this.unsubscribe ??= this.bus.subscribe((e) => {
      if (e.type === 'snapshot') {
        const had = this.latest.get(e.snapshot.printerId);
        this.latest.set(e.snapshot.printerId, e.snapshot);
        // a camera that just appeared (the printer or its agent came online): don't wait for the next round
        if (e.snapshot.capabilities.cameras.length > 0 && !(had && had.capabilities.cameras.length > 0)) this.check();
      } else if (e.type === 'printerRemoved') {
        this.latest.delete(e.printerId);
      }
    });
    this.timer ??= setInterval(() => this.check(), CHECK_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Fetches the frames that are due, a few at a time. */
  check(): void {
    const now = this.now();
    for (const s of this.latest.values()) {
      if (s.state === 'offline') continue;
      const maxAge = s.state === 'printing' || s.state === 'paused' ? ACTIVE_MAX_AGE_MS : IDLE_MAX_AGE_MS;
      for (const cam of s.capabilities.cameras) {
        if (this.fetching.size >= MAX_AT_ONCE) return;
        const key = `${s.printerId}\0${cam.id}`;
        if (this.fetching.has(key) || (this.retryAt.get(key) ?? 0) > now) continue;
        const kept = this.cameras.latestFrame(s.printerId, cam.id);
        if (kept && now - kept.at < maxAge) continue;
        this.fetching.add(key);
        this.cameras
          .frame(s.printerId, cam.id)
          .then(
            () => this.retryAt.delete(key),
            () => this.retryAt.set(key, this.now() + RETRY_AFTER_MS),
          )
          .finally(() => this.fetching.delete(key));
      }
    }
  }
}
