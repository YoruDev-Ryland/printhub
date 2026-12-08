import { useEffect, useRef, useState } from 'react';
import { cameraFramePath, THUMB_REFRESH_MS, usePageVisible } from '../lib/camera';
import { CameraOffIcon } from './Icons';

/**
 * The neutral tile for "no picture": a printer without a camera, or one whose frame failed to load. A `hint`
 * (why the camera isn't available and what to do, e.g. Bambu's LAN Only Liveview) replaces "No camera".
 */
export function NoCameraTile({
  compact = false,
  className = '',
  hint = null,
}: {
  compact?: boolean;
  className?: string;
  hint?: string | null;
}) {
  return (
    <div className={`cam cam-empty${hint ? ' cam-hinted' : ''}${compact ? ' cam-compact' : ''} ${className}`.trim()}>
      <CameraOffIcon size={compact ? 14 : 16} />
      <span title={hint ?? undefined}>{hint ?? 'No camera'}</span>
    </div>
  );
}

/** The newest frame the hub kept for this camera, as an object URL, and when it was taken; null if none. */
async function loadLatest(printerId: string, cameraId: string, signal: AbortSignal): Promise<{ url: string; at: number } | null> {
  const res = await fetch(`${cameraFramePath(printerId, cameraId)}?latest=1`, { signal, cache: 'no-store' });
  if (!res.ok) return null;
  const at = Number(res.headers.get('x-frame-at'));
  const blob = await res.blob();
  if (blob.size === 0) return null;
  return { url: URL.createObjectURL(blob), at: Number.isFinite(at) && at > 0 ? at : Date.now() };
}

/** "5 min ago" over a kept frame that is a minute old or more. */
function ageText(at: number, now: number): string | null {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return null;
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} days ago`;
}

/**
 * A camera's latest frame. It opens with the newest frame the hub kept for this camera, so a picture shows at
 * once (with its age if it's a minute old or more), then loads a fresh one (`frame.jpeg?t=<n>`), refreshed every
 * 10 s only while it is on screen and the tab is visible. A frame that fails, with no kept frame to fall back on,
 * shows the neutral no-camera tile, never a broken image; the next refresh tries again.
 */
export function CameraThumb({
  printerId,
  cameraId,
  alt = '',
  compact = false,
  className = '',
}: {
  printerId: string;
  cameraId: string;
  alt?: string;
  compact?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [kept, setKept] = useState<{ url: string; at: number } | null>(null);
  /** null until the kept frame has answered (or turned out to be fresh enough on its own). */
  const [stamp, setStamp] = useState<number | null>(null);
  const [freshShown, setFreshShown] = useState(false);
  const [onScreen, setOnScreen] = useState(false);
  const [failed, setFailed] = useState(false);
  const pageVisible = usePageVisible();

  useEffect(() => {
    const ctl = new AbortController();
    let url: string | null = null;
    loadLatest(printerId, cameraId, ctl.signal)
      .then((k) => {
        if (ctl.signal.aborted) return;
        if (k) {
          url = k.url;
          setKept(k);
        }
        // A kept frame from the last few seconds is as good as a fresh one: the next refresh brings a newer one.
        if (!k || Date.now() - k.at >= THUMB_REFRESH_MS) setStamp(Date.now());
      })
      .catch(() => {
        if (!ctl.signal.aborted) setStamp(Date.now());
      });
    return () => {
      ctl.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [printerId, cameraId]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setOnScreen(true);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.target === el) setOnScreen(e.isIntersecting);
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!onScreen || !pageVisible) return;
    const t = setInterval(() => setStamp(Date.now()), THUMB_REFRESH_MS);
    return () => clearInterval(t);
  }, [onScreen, pageVisible]);

  const showKept = kept !== null && !freshShown;
  const age = showKept ? ageText(kept.at, Date.now()) : null;
  return (
    <div ref={ref} className={`cam cam-thumb${compact ? ' cam-compact' : ''} ${className}`.trim()}>
      {showKept && <img src={kept.url} alt={alt} decoding="async" />}
      {stamp !== null && (
        <img
          src={`${cameraFramePath(printerId, cameraId)}?t=${stamp}`}
          alt={showKept ? '' : alt}
          decoding="async"
          hidden={failed || !freshShown}
          onError={() => setFailed(true)}
          onLoad={() => {
            setFailed(false);
            setFreshShown(true);
          }}
        />
      )}
      {age && <span className="cam-age">{age}</span>}
      {failed && !showKept && <NoCameraTile compact={compact} className="cam-fill" />}
    </div>
  );
}
