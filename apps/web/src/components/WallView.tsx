import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { PrinterSnapshot, PrinterSummary, Temp } from '@printhub/shared';
import { FilamentOverview } from './FilamentOverview';
import { FilamentSwatches } from './FilamentSwatches';
import { LayerBar } from './LayerBar';
import { StateBadge } from './StateBadge';
import { attentionCopy, attentionOf, clockTime, formatFinishTime, formatRemaining, offlineCopy, wholePct } from '../lib/fleet';

type Row = PrinterSummary & { snapshot: PrinterSnapshot | null };

const deg = (t: Temp) => `${Math.round(t.current)}°${t.target ? ` / ${Math.round(t.target)}°` : ''}`;

function Temps({ snap }: { snap: PrinterSnapshot }) {
  const items: [string, string][] = [
    ...snap.tools.map((t): [string, string] => [snap.tools.length > 1 ? t.label : 'Nozzle', deg(t.temp)]),
    ...(snap.bed ? [['Bed', deg(snap.bed)] as [string, string]] : []),
    ...(snap.chamber ? [['Chamber', deg(snap.chamber)] as [string, string]] : []),
    ...(snap.state === 'printing' && snap.speedFactorPct !== null ? [['Speed', `${Math.round(snap.speedFactorPct)}%`] as [string, string]] : []),
  ];
  if (items.length === 0) return null;
  return (
    <dl className="wall-temps">
      {items.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd className="num">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Status({ printer }: { printer: Row }) {
  const snap = printer.snapshot;
  if (!snap) return <p className="wall-line">Waiting for status…</p>;
  const job = snap.job;
  if ((snap.state === 'printing' || snap.state === 'paused') && job) {
    return (
      <div className="wall-job">
        <div className="wall-big">
          <strong className="num">{wholePct(job.progressPct)}%</strong>
          <span className="num">
            <b>{formatRemaining(job.remainingS)}</b> {snap.state === 'paused' ? 'left · paused' : `left${job.remainingS != null ? ` · done ${formatFinishTime(job.remainingS)}` : ''}`}
          </span>
        </div>
        <LayerBar pct={job.progressPct} tone={snap.state === 'paused' ? 'paused' : 'active'} />
        <p className="wall-file mono">
          {job.fileName}
          {job.layer !== null && job.totalLayers ? ` · layer ${job.layer} of ${job.totalLayers}` : ''}
        </p>
      </div>
    );
  }
  if (snap.state === 'offline') return <p className="wall-line">{offlineCopy(printer, snap).reason}</p>;
  const attention = attentionOf(snap);
  if (attention) return <p className="wall-line wall-line-attn">{attentionCopy(snap, attention).problem}</p>;
  return <p className="wall-line">{snap.state === 'idle' ? 'Ready for the next print' : ''}</p>;
}

function Tile({ printer }: { printer: Row }) {
  const snap = printer.snapshot;
  const attention = attentionOf(snap);
  const quiet = !snap || snap.state === 'offline';
  return (
    <article
      className={`wall-tile${quiet ? ' wall-quiet' : ''}${attention && attention !== 'bed' ? ' wall-attn' : ''}`}
      aria-label={printer.name}
    >
      <div className="wall-head">
        <h2 className="wall-name">
          <Link to={`/printers/${encodeURIComponent(printer.id)}`}>{printer.name}</Link>
        </h2>
        <StateBadge snapshot={snap} />
      </div>
      <Status printer={printer} />
      {snap && snap.state !== 'offline' && <Temps snap={snap} />}
      {snap && snap.state !== 'offline' && snap.slots.length > 0 && <FilamentSwatches slots={snap.slots} />}
    </article>
  );
}

function useClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/**
 * For a screen on the wall: every printer as a large tile, no cameras, then the filament table. It can take over the
 * whole screen; in full screen the type scales with the display.
 */
export function WallView({ printers }: { printers: Row[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const now = useClock();
  const canFull = typeof document !== 'undefined' && document.fullscreenEnabled === true;

  useEffect(() => {
    const on = () => setFull(document.fullscreenElement === ref.current && ref.current !== null);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);

  const toggle = () => {
    // Refused (a permissions policy, an iframe): the button just does nothing.
    const done = document.fullscreenElement ? document.exitFullscreen() : ref.current?.requestFullscreen();
    done?.catch(() => {});
  };

  return (
    <div ref={ref} className={`wall${full ? ' wall-full' : ''}`}>
      <div className="wall-bar">
        <span className="wall-clock num">{clockTime(now)}</span>
        {canFull && (
          <button type="button" className="btn btn-sm" onClick={toggle}>
            {full ? 'Exit full screen' : 'Full screen'}
          </button>
        )}
      </div>
      <div className="wall-grid">
        {printers.map((p) => (
          <Tile key={p.id} printer={p} />
        ))}
      </div>
      <FilamentOverview printers={printers} />
    </div>
  );
}
