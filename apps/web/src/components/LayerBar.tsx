/**
 * The layer-tick progress bar: a strip of 3px ticks with a 1px gap, filled in the accent up to `pct`.
 * `tone` dims the fill for paused jobs and turns it green for finished ones.
 */
export function LayerBar({
  pct,
  tone = 'active',
  label = 'Print progress',
}: {
  pct: number;
  tone?: 'active' | 'paused' | 'done';
  label?: string;
}) {
  // floor, like the printed percentage: never claim 100 before the job is done
  const value = Math.floor(Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0)));
  return (
    <div
      className={`layerbar layerbar-${tone}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
    >
      <i style={{ width: `${value}%` }} />
    </div>
  );
}
