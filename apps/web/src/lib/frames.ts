import { useEffect, useState } from 'react';
import { cameraFramePath } from './camera';

/** A camera frame ready to paint: fetched, decoded, and addressable by an object URL. */
export interface Frame {
  url: string;
  /** When the camera took it (hub clock), epoch ms. */
  at: number;
}

const key = (printerId: string, cameraId: string): string => `${printerId}\0${cameraId}`;
const frames = new Map<string, Frame>();
const listeners = new Map<string, Set<(f: Frame) => void>>();
/** An older frame's URL lives this long after a newer one replaces it: an image may still be painting it. */
const REVOKE_AFTER_MS = 30_000;

/** The newest frame this tab has shown for a camera, kept across pages so going back paints at once. */
export function cachedFrame(printerId: string, cameraId: string): Frame | null {
  return frames.get(key(printerId, cameraId)) ?? null;
}

function store(printerId: string, cameraId: string, frame: Frame): Frame {
  const k = key(printerId, cameraId);
  const old = frames.get(k);
  if (old && old.at > frame.at) {
    URL.revokeObjectURL(frame.url);
    return old;
  }
  frames.set(k, frame);
  if (old) setTimeout(() => URL.revokeObjectURL(old.url), REVOKE_AFTER_MS);
  for (const fn of listeners.get(k) ?? []) fn(frame);
  return frame;
}

/** Decodes off screen, so swapping the picture in never shows a blank or half-drawn frame. */
async function decoded(url: string): Promise<void> {
  if (typeof Image === 'undefined') return;
  const img = new Image();
  img.src = url;
  if (typeof img.decode === 'function') await img.decode();
}

/**
 * Fetches one frame and resolves once it is decoded and cached. `kept` asks for the newest frame the hub holds
 * (answers at once, even while the printer is offline); otherwise the hub fetches a new one from the camera.
 * Null when there is none.
 */
export async function loadFrame(printerId: string, cameraId: string, opts: { kept?: boolean; signal?: AbortSignal } = {}): Promise<Frame | null> {
  const query = opts.kept ? 'latest=1' : `t=${Date.now()}`;
  const res = await fetch(`${cameraFramePath(printerId, cameraId)}?${query}`, {
    signal: opts.signal,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!res.ok) return null;
  const at = Number(res.headers.get('x-frame-at'));
  const blob = await res.blob();
  if (blob.size === 0) return null;
  const url = URL.createObjectURL(blob);
  try {
    await decoded(url);
  } catch {
    URL.revokeObjectURL(url);
    return null;
  }
  return store(printerId, cameraId, { url, at: Number.isFinite(at) && at > 0 ? at : Date.now() });
}

/**
 * The newest frame known for a camera: the cached one at once, else the hub's kept one. It follows newer
 * frames loaded anywhere in the tab. Null until one exists.
 */
export function useLatestFrame(printerId: string, cameraId: string): Frame | null {
  const [frame, setFrame] = useState<Frame | null>(() => cachedFrame(printerId, cameraId));
  useEffect(() => {
    const k = key(printerId, cameraId);
    setFrame(frames.get(k) ?? null);
    const set = listeners.get(k) ?? new Set();
    listeners.set(k, set);
    set.add(setFrame);
    const ctl = new AbortController();
    if (!frames.has(k)) void loadFrame(printerId, cameraId, { kept: true, signal: ctl.signal }).catch(() => null);
    return () => {
      ctl.abort();
      set.delete(setFrame);
      if (set.size === 0) listeners.delete(k);
    };
  }, [printerId, cameraId]);
  return frame;
}

/** Drops every cached frame. */
export function forgetFrames(): void {
  for (const f of frames.values()) URL.revokeObjectURL?.(f.url);
  frames.clear();
}
