import { useEffect, useRef, useState } from 'react';
import { cameraSocketPath, probeCamera } from '../lib/camera';
import { useLatestFrame } from '../lib/frames';
import { CAMERA_TAG, defineCameraElement, type PrinthubVideoRTC } from './camera-element';
import { CameraOffIcon } from './Icons';

type ViewState = 'connecting' | 'playing' | 'unavailable' | 'relay';

/** After a drop that looks passing (the camera still answers), try once more on our own after this long. */
export const AUTO_RETRY_MS = 3_000;
/** A stream that played this long was working: its next drop gets an automatic retry again. */
export const STEADY_MS = 15_000;

/**
 * A live camera through the hub: go2rtc's player (MSE, falling back to MJPEG) on
 * /api/printers/:id/cameras/:cam/ws. Until the stream plays, the camera's most recent frame shows blurred
 * behind a spinner (while connecting) or behind the message, so the box is never black. "Camera unavailable" with
 * Retry when the stream fails, and a setup hint when the hub has no camera relay. When the socket drops but the
 * camera still answers (a hub restart, say), it retries once by itself after a few seconds; it gets another
 * automatic retry only after it has played steadily for a while, so a stream that keeps dropping ends at
 * Retry and never flickers forever. The stream closes on unmount and while the tab is hidden,
 * and reopens when the tab is visible again.
 */
export function CameraView({
  printerId,
  cameraId,
  label,
  fit = 'contain',
  className = '',
}: {
  printerId: string;
  cameraId: string;
  label: string;
  fit?: 'contain' | 'cover';
  className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const player = useRef<PrinthubVideoRTC | null>(null);
  const attempt = useRef(0);
  /** Whether the stream should run: false once it failed, until Retry. */
  const wanted = useRef(true);
  /** Automatic retries left until the stream plays again. */
  const autoRetries = useRef(1);
  const [state, setState] = useState<ViewState>('connecting');
  const url = cameraSocketPath(printerId, cameraId);
  const last = useLatestFrame(printerId, cameraId);

  useEffect(() => {
    defineCameraElement();
    const el = document.createElement(CAMERA_TAG) as PrinthubVideoRTC;
    let alive = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let steadyTimer: ReturnType<typeof setTimeout> | undefined;
    wanted.current = true;
    autoRetries.current = 1;
    el.onplayer = (e) => {
      if (!alive) return;
      clearTimeout(steadyTimer);
      if (e === 'connecting') {
        setState('connecting');
      } else if (e === 'playing') {
        steadyTimer = setTimeout(() => {
          autoRetries.current = 1;
        }, STEADY_MS);
        setState('playing');
      } else {
        wanted.current = false;
        const n = ++attempt.current;
        void probeCamera(printerId, cameraId).then((problem) => {
          if (!alive || n !== attempt.current) return;
          setState(problem === 'relay' ? 'relay' : 'unavailable');
          if (problem === 'transient' && autoRetries.current > 0) {
            autoRetries.current--;
            retryTimer = setTimeout(() => {
              if (alive && n === attempt.current) restart();
            }, AUTO_RETRY_MS);
          }
        });
      }
    };
    host.current!.appendChild(el);
    player.current = el;
    if (!document.hidden) el.start(url);

    const onVisibility = () => {
      if (document.hidden) el.stop();
      else if (wanted.current) el.start(url);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      clearTimeout(retryTimer);
      clearTimeout(steadyTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      el.onplayer = null;
      el.stop();
      el.remove();
      player.current = null;
    };
  }, [printerId, cameraId, url]);

  function restart() {
    attempt.current++; // ignore a probe (or an automatic retry) still in flight
    wanted.current = true;
    setState('connecting');
    if (!document.hidden) player.current?.start(url);
  }

  const playing = state === 'playing';
  return (
    <div className={`cam camview camview-${fit} ${className}`.trim()} data-state={state}>
      <div ref={host} className="camview-media" aria-hidden={!playing} />
      {!playing && last && <img className="camview-last" src={last.url} alt="" decoding="sync" />}
      {state === 'connecting' && (
        <div className="camview-over camview-connecting" role="status" aria-label={`Connecting to ${label}`}>
          <span className="spinner" aria-hidden="true" />
          <span className="camview-label">{label}</span>
        </div>
      )}
      {state === 'unavailable' && (
        <div className="camview-over camview-msg">
          <CameraOffIcon size={16} />
          <span>Camera unavailable</span>
          <button type="button" className="btn btn-sm" onClick={restart}>
            Retry
          </button>
        </div>
      )}
      {state === 'relay' && (
        <div className="camview-over camview-msg">
          <CameraOffIcon size={16} />
          <span>Camera relay isn’t set up. See the deploy guide.</span>
        </div>
      )}
    </div>
  );
}
