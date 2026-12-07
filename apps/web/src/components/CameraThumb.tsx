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

/**
 * A camera's latest frame (`frame.jpeg?t=<n>`), refreshed every 10 s only while it is on screen and the tab
 * is visible. A frame that fails shows the neutral no-camera tile, never a broken image; the next refresh
 * tries again.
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
  const [stamp, setStamp] = useState(() => Date.now());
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
    if (!onScreen || !pageVisible) return;
    const t = setInterval(() => setStamp(Date.now()), THUMB_REFRESH_MS);
    return () => clearInterval(t);
  }, [onScreen, pageVisible]);

  return (
    <div ref={ref} className={`cam cam-thumb${compact ? ' cam-compact' : ''} ${className}`.trim()}>
      <img
        src={`${cameraFramePath(printerId, cameraId)}?t=${stamp}`}
        alt={alt}
        decoding="async"
        hidden={failed}
        onError={() => setFailed(true)}
        onLoad={() => setFailed(false)}
      />
      {failed && <NoCameraTile compact={compact} className="cam-fill" />}
    </div>
  );
}
