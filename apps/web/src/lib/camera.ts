import { useEffect, useState } from 'react';

const enc = encodeURIComponent;

/** Same-origin path of a camera's live socket (go2rtc's /api/ws protocol, relayed by the hub). */
export function cameraSocketPath(printerId: string, cameraId: string): string {
  return `/api/printers/${enc(printerId)}/cameras/${enc(cameraId)}/ws`;
}

/** Same-origin path of a camera's latest JPEG frame. */
export function cameraFramePath(printerId: string, cameraId: string): string {
  return `/api/printers/${enc(printerId)}/cameras/${enc(cameraId)}/frame.jpeg`;
}

/** Fleet thumbnails refresh this often, and only while on screen and the tab is visible. */
export const THUMB_REFRESH_MS = 10_000;

/** The hub's 503 body when it has no go2rtc to talk to (PRINTHUB_GO2RTC_URL unset). */
const RELAY_MISSING = 'Camera relay is not configured';

export type CameraProblem = 'relay' | 'unavailable' | 'transient';

/**
 * Why a camera socket failed. A browser never sees the status of a rejected WebSocket upgrade, so ask the
 * frame endpoint, which runs the same checks and answers 503 "Camera relay is not configured" when the hub
 * has no relay. A 200 means the camera itself still answers, so the socket most likely dropped for a passing
 * reason (a hub restart): "transient". Anything else (another 503, 504, 404, a network error) is "unavailable".
 */
export async function probeCamera(printerId: string, cameraId: string): Promise<CameraProblem> {
  try {
    const res = await fetch(`${cameraFramePath(printerId, cameraId)}?t=${Date.now()}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (res.ok) return 'transient';
    if (res.status === 503) {
      const body: unknown = await res.json().catch(() => null);
      if (body && typeof body === 'object' && 'error' in body && body.error === RELAY_MISSING) return 'relay';
    }
  } catch {
    // network error: unavailable
  }
  return 'unavailable';
}

/** True while the document is visible (not a background tab or a minimised window). */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    update();
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}
