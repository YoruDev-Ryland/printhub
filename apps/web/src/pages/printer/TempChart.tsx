import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ToggleGroup } from 'radix-ui';
import { TEMP_RANGES, TEMP_RANGE_MS, type PrinterSnapshot, type TempRange, type TempSample } from '@printhub/shared';
import { endpoints } from '../../lib/api';
import { queryKeys } from '../../lib/session';

/** The live range's time window and sample spacing: the hub keeps the same. */
export const WINDOW_MS = TEMP_RANGE_MS['30m'].window;
export const SAMPLE_MS = TEMP_RANGE_MS['30m'].step;
const HOLD_SLACK_MS = 500;
/** A range's other ranges are refetched this often; the live one is fed from snapshots. */
const REFETCH_MS = 60_000;
/**
 * A hole in the data longer than this breaks the line instead of bridging it. Saved readings are a minute
 * apart (ten in the week view), and they lead the live range after a hub restart.
 */
const gapFor = (range: TempRange): number => Math.max(150_000, TEMP_RANGE_MS[range].step * 2.5);

const RANGE_LABEL: Record<TempRange, { tab: string; words: string; axis: [string, string] }> = {
  '30m': { tab: '30 min', words: 'the last 30 minutes', axis: ['30 min ago', '15 min'] },
  '6h': { tab: '6 h', words: 'the last 6 hours', axis: ['6 h ago', '3 h'] },
  '24h': { tab: '24 h', words: 'the last 24 hours', axis: ['24 h ago', '12 h'] },
  '7d': { tab: '7 days', words: 'the last 7 days', axis: ['7 days ago', '3.5 days'] },
};
const isRange = (v: string): v is TempRange => (TEMP_RANGES as readonly string[]).includes(v);
/** Categorical slots for tools, in fixed order (tokens.css --chart-1…4). More tools fold into the table. */
const TOOL_COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)'];

const W = 640;
const H = 160;
const PAD_T = 8;
const PAD_B = 6;

interface Series {
  key: string;
  label: string;
  color: string;
  value: (s: TempSample) => number | null;
  target: (s: TempSample) => number | null;
}

/** One history sample from a live snapshot, the way the hub records them. */
export function sampleOf(s: PrinterSnapshot): TempSample {
  const t = Date.parse(s.updatedAt);
  return {
    t: Number.isFinite(t) ? t : Date.now(),
    bed: s.bed?.current ?? null,
    chamber: s.chamber?.current ?? null,
    tools: s.tools.map((x) => x.temp.current),
    bedTarget: s.bed?.target ?? null,
    chamberTarget: s.chamber?.target ?? null,
    toolTargets: s.tools.map((x) => x.temp.target),
  };
}

/**
 * One range of history. The last 30 minutes: seeded from GET /temps, then one live snapshot every 5 s at most.
 * The longer ranges come from the hub's saved readings alone and are refetched every minute. Drivers publish only
 * on change, so while the printer isn't offline the latest snapshot is also sampled again every 5 s
 * (sample-and-hold): a printer holding steady still draws a line that reaches "now", and the window slides.
 * Live samples carry this browser's clock. A refetch of the history replaces the seed; newer live samples stay.
 */
function useTempHistory(printerId: string, snapshot: PrinterSnapshot | null, range: TempRange) {
  const isLive = range === '30m';
  const window = TEMP_RANGE_MS[range].window;
  const seed = useQuery({
    queryKey: queryKeys.temps(printerId, range),
    queryFn: () => endpoints.temps(printerId, range),
    refetchInterval: isLive ? false : REFETCH_MS,
  });
  const [live, setLive] = useState<TempSample[]>([]);
  const seedLast = useRef(0);
  seedLast.current = seed.data?.at(-1)?.t ?? 0;
  const current = useRef<PrinterSnapshot | null>(null);
  current.current = snapshot && snapshot.printerId === printerId ? snapshot : null;

  const append = useCallback((s: PrinterSnapshot) => {
    const sample = { ...sampleOf(s), t: Date.now() };
    setLive((prev) => {
      const last = Math.max(prev.at(-1)?.t ?? 0, seedLast.current);
      // a little slack so a 5 s timer tick never misses its own slot
      if (sample.t - last < SAMPLE_MS - HOLD_SLACK_MS) return prev;
      const cutoff = sample.t - WINDOW_MS;
      return [...prev.filter((x) => x.t >= cutoff), sample];
    });
  }, []);

  useEffect(() => {
    if (current.current) append(current.current);
  }, [snapshot, append]);

  useEffect(() => {
    const timer = setInterval(() => {
      const s = current.current;
      if (s && s.state !== 'offline') append(s);
    }, SAMPLE_MS);
    return () => clearInterval(timer);
  }, [append]);

  const fromSeed = seed.data ?? [];
  const merged = isLive ? [...fromSeed, ...live.filter((x) => x.t > seedLast.current)] : fromSeed;
  const end = Math.max(Date.now(), merged.at(-1)?.t ?? 0);
  const samples = merged.filter((x) => x.t >= end - window);
  return { samples, end, window, pending: seed.isPending && (!isLive || live.length === 0), error: seed.isError ? seed.error.message : null };
}

function seriesFor(samples: TempSample[], snapshot: PrinterSnapshot | null): { plotted: Series[]; all: Series[] } {
  const toolCount = Math.max(snapshot?.tools.length ?? 0, ...samples.map((s) => s.tools.length));
  const tools: Series[] = Array.from({ length: toolCount }, (_, i) => ({
    key: `tool-${i}`,
    label: snapshot?.tools[i]?.label ?? `T${i}`,
    color: TOOL_COLORS[i] ?? 'var(--ink3)',
    value: (s) => s.tools[i] ?? null,
    target: (s) => s.toolTargets[i] ?? null,
  }));
  const has = (f: (s: TempSample) => number | null, now: number | null | undefined) =>
    now != null || samples.some((s) => f(s) !== null);
  const rest: Series[] = [];
  if (has((s) => s.bed, snapshot?.bed?.current)) {
    rest.push({ key: 'bed', label: 'Bed', color: 'var(--ink2)', value: (s) => s.bed, target: (s) => s.bedTarget });
  }
  if (has((s) => s.chamber, snapshot?.chamber?.current)) {
    rest.push({ key: 'chamber', label: 'Chamber', color: 'var(--ink3)', value: (s) => s.chamber, target: (s) => s.chamberTarget });
  }
  return { plotted: [...tools.slice(0, TOOL_COLORS.length), ...rest], all: [...tools, ...rest] };
}

/** 0 to a round number above everything shown, at least 100°. */
function yMaxFor(samples: TempSample[], series: Series[]): number {
  let max = 0;
  for (const s of samples) {
    for (const x of series) max = Math.max(max, x.value(s) ?? 0, x.target(s) ?? 0);
  }
  return Math.max(100, Math.ceil((max + 10) / 50) * 50);
}

/** A line through the samples, broken where a value is missing or the data has a hole. */
function linePath(samples: TempSample[], f: (s: TempSample) => number | null, x: (t: number) => number, y: (v: number) => number, gap: number) {
  let d = '';
  let prevT: number | null = null;
  let run = 0;
  // a run of one point would draw nothing: give it a zero-length segment, which round caps show as a dot
  const closeRun = () => {
    if (run === 1) d += 'h0.01';
    run = 0;
  };
  for (const s of samples) {
    const v = f(s);
    if (v === null) {
      closeRun();
      prevT = null;
      continue;
    }
    const joined = prevT !== null && s.t - prevT <= gap;
    if (!joined) closeRun();
    d += `${joined ? 'L' : 'M'}${x(s.t).toFixed(1)},${y(v).toFixed(1)}`;
    run++;
    prevT = s.t;
  }
  closeRun();
  return d;
}

/** Targets are set points: draw them as steps. A target of 0 means the heater is off, so nothing is drawn. */
function targetPath(samples: TempSample[], f: (s: TempSample) => number | null, x: (t: number) => number, y: (v: number) => number, gap: number) {
  let d = '';
  let prev: { t: number; v: number } | null = null;
  for (const s of samples) {
    const v = f(s);
    if (v === null || v <= 0) {
      prev = null;
      continue;
    }
    if (prev && s.t - prev.t <= gap) d += `H${x(s.t).toFixed(1)}V${y(v).toFixed(1)}`;
    else d += `M${x(s.t).toFixed(1)},${y(v).toFixed(1)}`;
    prev = { t: s.t, v };
  }
  return d;
}

const deg = (v: number | null | undefined) => (v == null ? '—' : `${Math.round(v)}°`);

/** "now", "40 s ago", "12 min ago"; from an hour back, the clock time ("Tue 14:05"). */
function ago(ms: number, at: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s <= 5 ? 'now' : `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

/**
 * Temperatures over the last 30 minutes, or 6 hours, a day or a week from the hub's saved readings: one 2px
 * line per heater, its target dashed in the same colour.
 * Hover (or focus and arrow keys) reads every heater at one moment; a visually hidden table carries the
 * latest values for screen readers. Hand-rolled SVG: no chart library for three lines.
 */
export function TempChart({ printerId, snapshot }: { printerId: string; snapshot: PrinterSnapshot | null }) {
  const [range, setRange] = useState<TempRange>('30m');
  const { samples, end, window, pending, error } = useTempHistory(printerId, snapshot, range);
  const gap = gapFor(range);
  const label = RANGE_LABEL[range];
  const [hover, setHover] = useState<number | null>(null);
  const { plotted, all } = seriesFor(samples, snapshot);
  const yMax = yMaxFor(samples, plotted);
  const start = end - window;
  const x = (t: number) => ((t - start) / window) * W;
  const y = (v: number) => H - PAD_B - (v / yMax) * (H - PAD_T - PAD_B);
  const step = yMax <= 200 ? 50 : 100;
  const grid = Array.from({ length: Math.floor(yMax / step) + 1 }, (_, i) => i * step);
  const latest = snapshot ? sampleOf(snapshot) : samples.at(-1);
  const at = hover !== null ? samples[Math.min(hover, samples.length - 1)] : undefined;

  function pick(e: PointerEvent<HTMLDivElement>) {
    if (samples.length === 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    const t = start + ((e.clientX - r.left) / Math.max(1, r.width)) * window;
    let best = 0;
    for (let i = 1; i < samples.length; i++) {
      if (Math.abs(samples[i]!.t - t) < Math.abs(samples[best]!.t - t)) best = i;
    }
    // nothing near the pointer (before the history starts, or in a hole): no readout rather than a far one
    setHover(Math.abs(samples[best]!.t - t) <= gap ? best : null);
  }

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (samples.length === 0) return;
    const last = samples.length - 1;
    const cur = hover ?? last;
    const next =
      e.key === 'ArrowLeft' ? Math.max(0, cur - 1) : e.key === 'ArrowRight' ? Math.min(last, cur + 1) : e.key === 'Home' ? 0 : e.key === 'End' ? last : null;
    if (e.key === 'Escape') setHover(null);
    if (next === null) return;
    e.preventDefault();
    setHover(next);
  }

  const latestValue = (s: Series) => (latest ? s.value(latest) : null);
  const latestTarget = (s: Series) => (latest ? s.target(latest) : null);
  const folded = all.length - plotted.length;

  return (
    <section className="panel panel-pad pd-temps" aria-label="Temperatures">
      <div className="pd-chead">
        <h2 className="pd-h2">Temperatures</h2>
        <ToggleGroup.Root
          type="single"
          className="seg seg-sm"
          aria-label="Temperature history range"
          value={range}
          onValueChange={(v) => {
            if (isRange(v)) {
              setHover(null);
              setRange(v);
            }
          }}
        >
          {TEMP_RANGES.map((r) => (
            <ToggleGroup.Item key={r} value={r} className="seg-item">
              {RANGE_LABEL[r].tab}
            </ToggleGroup.Item>
          ))}
        </ToggleGroup.Root>
        {plotted.length > 0 && (
          <ul className="pd-legend" aria-hidden="true">
            {plotted.map((s) => {
              const target = latestTarget(s);
              return (
                <li key={s.key}>
                  <i style={{ background: s.color }} />
                  {s.label}{' '}
                  <b className="num">
                    {deg(latestValue(s))}
                    {target ? ` / ${Math.round(target)}` : ''}
                  </b>
                </li>
              );
            })}
            {folded > 0 && <li className="pd-legend-more">+{folded} in the table</li>}
          </ul>
        )}
      </div>

      {pending ? (
        <span className="skeleton pd-tchart-skel" aria-label="Loading temperatures" />
      ) : samples.length === 0 || plotted.length === 0 ? (
        <p className="pd-tchart-empty">
          {range === '30m'
            ? 'No temperature readings yet. They appear here as the printer reports them.'
            : `No temperature readings in ${label.words}. Printhub saves one a minute while the printer is online.`}
        </p>
      ) : (
        <div
          className="pd-tchart"
          tabIndex={0}
          role="group"
          aria-label={`Temperature chart for ${label.words}. Use the arrow keys to read values.`}
          onPointerMove={pick}
          onPointerLeave={() => setHover(null)}
          onKeyDown={onKey}
          onFocus={() => setHover((h) => h ?? samples.length - 1)}
          onBlur={() => setHover(null)}
        >
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
            {grid.map((v) => (
              <line key={v} className="tchart-grid" x1={0} x2={W} y1={y(v)} y2={y(v)} vectorEffect="non-scaling-stroke" />
            ))}
            {plotted.map((s) => {
              const d = targetPath(samples, s.target, x, y, gap);
              return d ? (
                <path
                  key={`${s.key}-target`}
                  className="tchart-target"
                  data-series={s.key}
                  d={d}
                  stroke={s.color}
                  strokeDasharray="3 4"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null;
            })}
            {plotted.map((s) => (
              <path
                key={s.key}
                className="tchart-line"
                data-series={s.key}
                d={linePath(samples, s.value, x, y, gap)}
                stroke={s.color}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>
          {grid.slice(1).map((v) => (
            <span key={v} className="pd-tchart-y num" style={{ top: `${(y(v) / H) * 100}%` }} aria-hidden="true">
              {v}°
            </span>
          ))}
          {at && (
            <>
              <span className="pd-tchart-cross" style={{ left: `${(x(at.t) / W) * 100}%` }} aria-hidden="true" />
              <div
                className={`pd-tchart-tip${x(at.t) > W * 0.6 ? ' pd-tchart-tip-left' : ''}`}
                style={{ left: `${(x(at.t) / W) * 100}%` }}
                aria-live="polite"
              >
                <div className="pd-tchart-tip-t">{ago(end - at.t, at.t)}</div>
                {plotted.map((s) => {
                  const target = s.target(at);
                  return (
                    <div key={s.key} className="pd-tchart-tip-r">
                      <i style={{ background: s.color }} aria-hidden="true" />
                      <b className="num">{deg(s.value(at))}</b>
                      <span>
                        {s.label}
                        {target ? ` → ${Math.round(target)}°` : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
      {!pending && samples.length > 0 && plotted.length > 0 && (
        <div className="pd-tchart-x mono" aria-hidden="true">
          <span>{label.axis[0]}</span>
          <span>{label.axis[1]}</span>
          <span>now</span>
        </div>
      )}
      {error && <p className="pd-tchart-err">Couldn’t load the earlier history: {error}</p>}

      {all.length > 0 && (
        <table className="sr-only">
          <caption>Latest temperatures in °C</caption>
          <thead>
            <tr>
              <th scope="col">Heater</th>
              <th scope="col">Current</th>
              <th scope="col">Target</th>
            </tr>
          </thead>
          <tbody>
            {all.map((s) => {
              const v = latestValue(s);
              const target = latestTarget(s);
              return (
                <tr key={s.key}>
                  <th scope="row">{s.label}</th>
                  <td>{v == null ? 'unknown' : Math.round(v)}</td>
                  <td>{target ? Math.round(target) : 'off'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
