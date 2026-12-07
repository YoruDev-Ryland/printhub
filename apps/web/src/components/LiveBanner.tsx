import type { LiveStatus } from '../lib/live';

/** Says so while the live socket is down; the page keeps showing the last known status. */
export function LiveBanner({ status }: { status: LiveStatus }) {
  if (status === 'reconnecting') {
    return (
      <div className="live-banner" role="status">
        <span className="live-banner-dot" aria-hidden="true" />
        Reconnecting… <span className="live-banner-sub">Showing the last known status.</span>
      </div>
    );
  }
  if (status === 'unreachable') {
    return (
      <div className="live-banner" role="status">
        <span className="live-banner-dot live-banner-dot-fault" aria-hidden="true" />
        Can’t reach live status — retrying…
      </div>
    );
  }
  return null;
}
