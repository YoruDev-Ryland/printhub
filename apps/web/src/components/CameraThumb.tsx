import { useEffect, useRef, useState } from 'react';
import { THUMB_REFRESH_MS, usePageVisible } from '../lib/camera';
import { loadFrame, useLatestFrame } from '../lib/frames';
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

/** "5 min ago" over a frame that is a minute old or more. */
function ageText(at: number, now: number): string | null {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return null;
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} days ago`;
}

/**
 * A camera's latest frame. It paints at once with the newest frame this tab or the hub already has (with its
 * age if it's a minute old or more), then loads fresh ones every 10 s, only while it is on screen and the tab
 * is visible. Each new frame is decoded before it replaces the one showing, so the picture never blanks. With
 * no frame yet it shows a quiet placeholder; when the camera fails and there is nothing to fall back on, the
 * neutral no-camera tile, never a broken image. The next refresh tries again.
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
  const frame = useLatestFrame(printerId, cameraId);
  const [onScreen, setOnScreen] = useState(false);
  const [failed, setFailed] = useState(false);
  const pageVisible = usePageVisible();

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
    setFailed(false);
    if (!onScreen || !pageVisible) return;
    const ctl = new AbortController();
    let busy = false;
    const refresh = () => {
      if (busy) return;
      busy = true;
      loadFrame(printerId, cameraId, { signal: ctl.signal })
        .then((f) => {
          if (!ctl.signal.aborted) setFailed(f === null);
        })
        .catch(() => {
          if (!ctl.signal.aborted) setFailed(true);
        })
        .finally(() => {
          busy = false;
        });
    };
    refresh();
    const t = setInterval(refresh, THUMB_REFRESH_MS);
    return () => {
      clearInterval(t);
      ctl.abort();
    };
  }, [printerId, cameraId, onScreen, pageVisible]);

  const age = frame ? ageText(frame.at, Date.now()) : null;
  return (
    <div ref={ref} className={`cam cam-thumb${frame || failed ? '' : ' cam-wait'}${compact ? ' cam-compact' : ''} ${className}`.trim()}>
      {frame && <img src={frame.url} alt={alt} decoding="sync" />}
      {age && <span className="cam-age">{age}</span>}
      {failed && !frame && <NoCameraTile compact={compact} className="cam-fill" />}
    </div>
  );
}
