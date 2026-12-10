import { useEffect, useState, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react';
import type { BoardConfig, BoardWidget, PrinterSnapshot, QueueEntryView, Temp, WidgetKind } from '@printhub/shared';
import { WIDGET_INFO, loadedSpools, usePaged, useToday, type LoadedSpool, type WallPrinter } from '../../lib/boards';
import { attentionCopy, attentionOf, clockTime, formatRemaining, offlineCopy, stateOf, wholePct, type Attention } from '../../lib/fleet';
import { STATE_LABEL, progressLine, useMaintenance } from '../../lib/maintenance';
import { useQueue } from '../../lib/queue';
import { formatFilament } from '../../lib/stats';
import { CameraCycler, type Feed } from './CameraCycler';

/** What the layout hands a widget: where it sits, and in the editor its handles. */
export interface Frame {
  style?: CSSProperties;
  attrs?: HTMLAttributes<HTMLElement> & Record<`data-${string}`, string | undefined>;
  chrome?: ReactNode;
}

/** What every widget is told. `all` are the printers the viewer can see, `printers` the ones this board is about. */
export interface WidgetContext {
  printers: readonly WallPrinter[];
  all: readonly WallPrinter[];
  config: BoardConfig;
  now: Date;
}

type Tone = 'run' | 'ok' | 'idle' | 'off';
type Fill = 'halt' | 'fault';

function Cell({
  frame,
  kind,
  tone,
  fill,
  label,
  children,
}: {
  frame?: Frame;
  kind: string;
  tone?: Tone;
  fill?: Fill | null;
  label: string;
  children: ReactNode;
}) {
  return (
    <section className={`wcell wcell-${kind}`} data-tone={tone} data-fill={fill ?? undefined} aria-label={label} style={frame?.style} {...frame?.attrs}>
      <div className="wcell-in">{children}</div>
      {frame?.chrome}
    </section>
  );
}

/** The widget's caption, and on the right the marks for a list that turns pages. */
function Label({ children, page, pages, aside }: { children: ReactNode; page?: number; pages?: number; aside?: ReactNode }) {
  return (
    <div className="wlab">
      <span>{children}</span>
      {aside !== undefined && <span>{aside}</span>}
      {pages !== undefined && pages > 1 && (
        <span className="wpager" aria-label={`Page ${(page ?? 0) + 1} of ${pages}`}>
          {pages <= 8 ? Array.from({ length: pages }, (_, i) => <i key={i} className={i === page ? 'on' : undefined} />) : `${(page ?? 0) + 1}/${pages}`}
        </span>
      )}
    </div>
  );
}

/** The layer-tick bar at wall size. */
function Ticks({ pct }: { pct: number }) {
  const value = wholePct(pct);
  return (
    <div className="wticks" role="progressbar" aria-label="Print progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
      <i style={{ width: `${value}%` }} />
    </div>
  );
}

const finishClock = (remainingS: number | null | undefined, now: Date): string | null =>
  remainingS == null ? null : clockTime(new Date(now.getTime() + remainingS * 1000));

const capital = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);

/* ---------- one printer ---------- */

function faceTone(snap: PrinterSnapshot | null, a: Attention | null): { tone: Tone; fill: Fill | null } {
  if (!snap || snap.state === 'offline') return { tone: 'off', fill: null };
  if (a === 'error') return { tone: 'run', fill: 'fault' };
  if (a === 'paused') return { tone: 'run', fill: 'halt' };
  if (snap.state === 'printing') return { tone: 'run', fill: null };
  if (a === 'bed' || snap.state === 'finished') return { tone: 'ok', fill: null };
  return { tone: 'idle', fill: null };
}

const deg = (t: Temp) => `${Math.round(t.current)}°`;

function Foot({ snap }: { snap: PrinterSnapshot }) {
  const temps: [string, string][] = [
    ...snap.tools.slice(0, 4).map((t): [string, string] => [snap.tools.length > 1 ? t.label : 'Nozzle', deg(t.temp)]),
    ...(snap.bed ? [['Bed', deg(snap.bed)] as [string, string]] : []),
  ];
  const spools = snap.slots.filter((s) => s.colorHex);
  return (
    <div className="pf-foot">
      <div className="pf-temps">
        {temps.map(([k, v]) => (
          <span key={k}>
            {k} <b>{v}</b>
          </span>
        ))}
      </div>
      {spools.length > 0 && (
        <div className="wsw" aria-hidden="true">
          {spools.slice(0, 8).map((s) => (
            <u key={s.id} className={s.active ? 'on' : undefined} style={{ background: s.colorHex! }} />
          ))}
        </div>
      )}
    </div>
  );
}

function Say({ head, sub }: { head: string; sub?: string }) {
  return (
    <p className="pf-say">
      {head}
      {sub && <small>{sub}</small>}
    </p>
  );
}

/**
 * One printer, in words and one number. How much it says depends on the room it is given: the name, state and
 * percentage always; then time left, the bar and the file, the temperatures and spools as the box grows.
 */
export function PrinterCell({ printer, now, frame }: { printer: WallPrinter | null; now: Date; frame?: Frame }) {
  if (!printer) {
    return (
      <Cell frame={frame} kind="printer" tone="off" label="Printer">
        <div className="pf">
          <Say head="Pick a printer" sub="This widget has no printer, or its printer is no longer shared with you." />
        </div>
      </Cell>
    );
  }
  const snap = printer.snapshot;
  const a = attentionOf(snap);
  const { tone, fill } = faceTone(snap, a);
  const job = snap?.job ?? null;
  const done = job ? finishClock(job.remainingS, now) : null;
  let tag = stateOf(snap).label;
  let body: ReactNode;
  if (!snap) {
    body = <Say head="Waiting for status" />;
  } else if (snap.state === 'offline') {
    body = <Say head="Offline" sub={capital(offlineCopy(printer, snap).reason)} />;
  } else if (a === 'error' || a === 'paused') {
    const copy = attentionCopy(snap, a);
    tag = a === 'paused' ? 'Stopped' : 'Error';
    body = <Say head={copy.problem} sub={[copy.next, job ? `Stopped at ${wholePct(job.progressPct)}%.` : ''].filter(Boolean).join(' ')} />;
  } else if (snap.state === 'printing' && job) {
    body = (
      <>
        <div className="pf-mid">
          <strong className="pf-pct">
            {wholePct(job.progressPct)}
            <sup>%</sup>
          </strong>
          <div className="pf-eta">
            <b>{formatRemaining(job.remainingS)}</b>
            {done && <span>done {done}</span>}
          </div>
        </div>
        <Ticks pct={job.progressPct} />
        <p className="pf-file">
          {job.fileName}
          {job.layer !== null && job.totalLayers ? ` · layer ${job.layer} of ${job.totalLayers}` : ''}
        </p>
      </>
    );
  } else if (a === 'bed') {
    body = (
      <Say
        head="Take the print off the bed"
        sub={snap.state === 'finished' && job ? `${job.fileName} is finished.` : 'Then confirm the bed is clear so the next print can start.'}
      />
    );
  } else {
    body = <Say head="Nothing printing" />;
  }
  return (
    <Cell frame={frame} kind="printer" tone={tone} fill={fill} label={printer.name}>
      <div className="pf">
        <div className="pf-top">
          <h3>{printer.name}</h3>
          <em>{tag}</em>
        </div>
        {body}
        {snap && snap.state !== 'offline' && <Foot snap={snap} />}
      </div>
    </Cell>
  );
}

/* ---------- camera ---------- */

function feedOf(p: WallPrinter): Feed | null {
  const cam = p.snapshot && p.snapshot.state !== 'offline' ? p.snapshot.capabilities.cameras[0] : undefined;
  return cam ? { key: `${p.id}/${cam.id}`, printerId: p.id, cameraId: cam.id, label: p.name } : null;
}

/** The cameras a widget takes turns between: its own printer's, else the printing ones, else every one there is. */
export function cameraFeeds(widget: Pick<BoardWidget, 'printerId'>, ctx: Pick<WidgetContext, 'printers' | 'all'>): Feed[] {
  if (widget.printerId) {
    const own = ctx.all.find((p) => p.id === widget.printerId);
    const feed = own ? feedOf(own) : null;
    return feed ? [feed] : [];
  }
  const feeds = (list: readonly WallPrinter[]) => list.flatMap((p) => feedOf(p) ?? []);
  const busy = feeds(ctx.printers.filter((p) => p.snapshot?.state === 'printing' || p.snapshot?.state === 'paused'));
  return busy.length > 0 ? busy : feeds(ctx.printers);
}

function CameraWidget({ widget, ctx, frame }: { widget: BoardWidget; ctx: WidgetContext; frame?: Frame }) {
  const feeds = cameraFeeds(widget, ctx);
  const own = widget.printerId ? ctx.all.find((p) => p.id === widget.printerId) : undefined;
  if (feeds.length === 0) {
    return (
      <Cell frame={frame} kind="camera" tone="off" label="Camera">
        <Label>Camera</Label>
        <p className="wempty">{own ? (own.snapshot?.capabilities.cameraHint ?? `${own.name} has no camera to show`) : 'No camera to show'}</p>
      </Cell>
    );
  }
  return (
    <Cell frame={frame} kind="camera" label="Camera">
      <CameraCycler feeds={feeds} seconds={ctx.config.cameraSeconds}>
        {(showing) => {
          const p = ctx.all.find((x) => x.id === showing.printerId);
          const snap = p?.snapshot ?? null;
          const job = snap && (snap.state === 'printing' || snap.state === 'paused') ? snap.job : null;
          const done = job ? finishClock(job.remainingS, ctx.now) : null;
          return (
            <div className="wcam-over">
              <span className="wcam-tag">
                <i aria-hidden="true" />
                Live · {stateOf(snap).label}
              </span>
              <h3>{showing.label}</h3>
              {job && (
                <>
                  <div className="pf-mid">
                    <strong className="pf-pct">
                      {wholePct(job.progressPct)}
                      <sup>%</sup>
                    </strong>
                    <div className="pf-eta">
                      <b>{formatRemaining(job.remainingS)}</b>
                      {done && <span>done {done}</span>}
                    </div>
                  </div>
                  <Ticks pct={job.progressPct} />
                </>
              )}
            </div>
          );
        }}
      </CameraCycler>
    </Cell>
  );
}

/* ---------- lists ---------- */

interface Line {
  key: string;
  title: string;
  value?: string;
  sub?: string;
  note?: string;
  dim?: boolean;
  warn?: boolean;
}

const ROW_EM = 3.7;

function Lines({ frame, kind, label, lines, empty, seconds }: { frame?: Frame; kind: WidgetKind; label: string; lines: Line[]; empty: string; seconds: number }) {
  const { ref, shown, page, pages } = usePaged(lines, ROW_EM, seconds);
  return (
    <Cell frame={frame} kind={kind} label={label}>
      <Label page={page} pages={pages}>
        {label}
      </Label>
      <div className="wrows" ref={ref}>
        {lines.length === 0 ? (
          <p className="wempty">{empty}</p>
        ) : (
          shown.map((l) => (
            <div key={l.key} className={`wrow${l.dim ? ' wrow-dim' : ''}`}>
              <h4>{l.title}</h4>
              <b className={l.warn ? 'warn' : undefined}>{l.value}</b>
              <p>{l.sub}</p>
              <span>{l.note}</span>
            </div>
          ))
        )}
      </div>
    </Cell>
  );
}

const WAITING: readonly QueueEntryView['status'][] = ['queued', 'held'];

function queueLines(entries: readonly QueueEntryView[] | undefined, ctx: WidgetContext): Line[] {
  const ids = new Set(ctx.printers.map((p) => p.id));
  return (entries ?? [])
    .filter((e) => WAITING.includes(e.status) && (e.printer === null ? ctx.config.printers.mode === 'all' : ids.has(e.printer.id)))
    .map((e) => ({
      key: `q-${e.id}`,
      title: e.printer?.name ?? 'Any printer',
      value: e.status === 'held' ? 'held' : 'queued',
      sub: e.fileName,
      note: e.estimatedS !== null ? `${formatRemaining(e.estimatedS)} print` : (e.waiting?.message ?? ''),
      dim: true,
    }));
}

function NextWidget({ ctx, frame }: { ctx: WidgetContext; frame?: Frame }) {
  const queue = useQueue();
  const printing = ctx.printers
    .filter((p) => p.snapshot?.state === 'printing' && p.snapshot.job)
    .sort((a, b) => (a.snapshot!.job!.remainingS ?? Infinity) - (b.snapshot!.job!.remainingS ?? Infinity))
    .map((p): Line => {
      const job = p.snapshot!.job!;
      return {
        key: p.id,
        title: p.name,
        value: finishClock(job.remainingS, ctx.now) ?? `${wholePct(job.progressPct)}%`,
        sub: job.fileName,
        note: job.remainingS !== null ? `in ${formatRemaining(job.remainingS)}` : '',
      };
    });
  return (
    <Lines
      frame={frame}
      kind="next"
      label="Off the bed next"
      lines={[...printing, ...queueLines(queue.data, ctx)]}
      empty="Nothing is printing"
      seconds={ctx.config.pageSeconds}
    />
  );
}

function QueueWidget({ ctx, frame }: { ctx: WidgetContext; frame?: Frame }) {
  const queue = useQueue();
  const lines = queueLines(queue.data, ctx).map((l) => ({ ...l, dim: false, title: l.sub ?? '', sub: l.title }));
  return <Lines frame={frame} kind="queue" label="Queue" lines={lines} empty="Nothing is lined up" seconds={ctx.config.pageSeconds} />;
}

function MaintenanceWidget({ ctx, frame }: { ctx: WidgetContext; frame?: Frame }) {
  const tasks = useMaintenance();
  const ids = new Set(ctx.printers.map((p) => p.id));
  const lines = (tasks.data ?? [])
    .filter((t) => t.state !== 'ok' && ids.has(t.printerId))
    .map((t): Line => ({ key: t.id, title: t.name, value: STATE_LABEL[t.state], sub: t.printerName, note: progressLine(t), warn: t.state !== 'soon' }));
  return <Lines frame={frame} kind="maintenance" label="Maintenance" lines={lines} empty="Nothing is due" seconds={ctx.config.pageSeconds} />;
}

const SPOOL_EM = 2.3;

function FilamentWidget({ ctx, frame }: { ctx: WidgetContext; frame?: Frame }) {
  const spools = loadedSpools(ctx.printers);
  const { ref, shown, page, pages } = usePaged<LoadedSpool>(spools, SPOOL_EM, ctx.config.pageSeconds);
  return (
    <Cell frame={frame} kind="filament" label="Filament">
      <Label page={page} pages={pages}>
        Filament · lowest first
      </Label>
      <div className="wrows" ref={ref}>
        {spools.length === 0 ? (
          <p className="wempty">No filament loaded</p>
        ) : (
          shown.map((s) => (
            <div key={s.key} className="wspool">
              <u style={{ background: s.slot.colorHex ?? 'transparent' }} aria-hidden="true" />
              <span>
                {s.slot.material}
                <em>
                  {s.printer} · {s.where}
                </em>
              </span>
              <b className={s.low ? 'warn' : undefined}>{s.left}</b>
            </div>
          ))
        )}
      </div>
    </Cell>
  );
}

/* ---------- needs a hand ---------- */

const HAND_EM = 5.2;

function AttentionWidget({ ctx, frame }: { ctx: WidgetContext; frame?: Frame }) {
  const items = ctx.printers.flatMap((p) => {
    const a = attentionOf(p.snapshot);
    if (!a || !p.snapshot) return [];
    const copy = attentionCopy(p.snapshot, a);
    return [{ key: p.id, urgent: a !== 'bed', head: a === 'bed' ? `Clear the bed on ${p.name}` : `${p.name}: ${copy.problem}`, sub: copy.next }];
  });
  const { ref, shown, page, pages } = usePaged(items, HAND_EM, ctx.config.pageSeconds);
  const fill = items.some((i) => i.urgent) ? 'halt' : null;
  return (
    <Cell frame={frame} kind="attention" fill={fill} label="Needs a hand">
      <Label page={page} pages={pages} aside={items.length > 0 ? items.length : undefined}>
        Needs a hand
      </Label>
      <div className="wrows" ref={ref}>
        {items.length === 0 ? (
          <p className="wempty">Nothing needs a hand</p>
        ) : (
          shown.map((i) => (
            <div key={i.key} className="whand">
              <h4>{i.head}</h4>
              <p>{i.sub}</p>
            </div>
          ))
        )}
      </div>
    </Cell>
  );
}

/* ---------- today, clock ---------- */

function TodayWidget({ ctx, frame }: { ctx: WidgetContext; frame?: Frame }) {
  const stats = useToday();
  const ids = new Set(ctx.printers.map((p) => p.id));
  const groups = stats.data ? (ctx.config.printers.mode === 'all' ? [stats.data.totals] : stats.data.byPrinter.filter((g) => g.id !== null && ids.has(g.id))) : [];
  const sum = (pick: (g: (typeof groups)[number]) => number) => groups.reduce((n, g) => n + pick(g), 0);
  const hours = sum((g) => g.printS) / 3600;
  const figures: [string, string][] = [
    [stats.data ? String(sum((g) => g.prints)) : '—', 'prints'],
    [stats.data ? `${hours >= 10 ? Math.round(hours) : Number(hours.toFixed(1))} h` : '—', 'printing'],
    [stats.data ? formatFilament(sum((g) => g.grams)) : '—', 'filament'],
  ];
  return (
    <Cell frame={frame} kind="today" label="Today">
      <Label>Today</Label>
      <dl className="wtoday">
        {figures.map(([v, k]) => (
          <div key={k}>
            <dd>{v}</dd>
            <dt>{k}</dt>
          </div>
        ))}
      </dl>
    </Cell>
  );
}

/** The time with any AM or PM set small beside it. */
export function ClockFace({ at }: { at: Date }) {
  const parts = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).formatToParts(at);
  const period = parts.find((p) => p.type === 'dayPeriod')?.value;
  const time = parts
    .filter((p) => p.type !== 'dayPeriod')
    .map((p) => p.value)
    .join('')
    .trim();
  return (
    <b>
      {time}
      {period && <small>{period}</small>}
    </b>
  );
}

export const longDate = (d: Date): string => d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

function ClockWidget({ ctx, frame }: { ctx: WidgetContext; frame?: Frame }) {
  return (
    <Cell frame={frame} kind="clock" label="Clock">
      <time className="wclock" dateTime={ctx.now.toISOString()}>
        <ClockFace at={ctx.now} />
        <span>{longDate(ctx.now)}</span>
      </time>
    </Cell>
  );
}

/** The widget for one entry of a board's layout. */
export function Widget({ widget, ctx, frame }: { widget: BoardWidget; ctx: WidgetContext; frame?: Frame }) {
  switch (widget.kind) {
    case 'printer':
      return <PrinterCell printer={ctx.all.find((p) => p.id === widget.printerId) ?? null} now={ctx.now} frame={frame} />;
    case 'camera':
      return <CameraWidget widget={widget} ctx={ctx} frame={frame} />;
    case 'next':
      return <NextWidget ctx={ctx} frame={frame} />;
    case 'attention':
      return <AttentionWidget ctx={ctx} frame={frame} />;
    case 'filament':
      return <FilamentWidget ctx={ctx} frame={frame} />;
    case 'queue':
      return <QueueWidget ctx={ctx} frame={frame} />;
    case 'today':
      return <TodayWidget ctx={ctx} frame={frame} />;
    case 'maintenance':
      return <MaintenanceWidget ctx={ctx} frame={frame} />;
    case 'clock':
      return <ClockWidget ctx={ctx} frame={frame} />;
  }
}

/** A widget's name for a person: "Camera · C5P", "Clock". */
export function widgetName(widget: BoardWidget, all: readonly WallPrinter[]): string {
  const printer = widget.printerId ? all.find((p) => p.id === widget.printerId)?.name : undefined;
  const base = WIDGET_INFO[widget.kind].name;
  if (widget.kind === 'printer') return printer ?? base;
  return printer ? `${base} · ${printer}` : base;
}

/** The time now, kept current to within a few seconds. */
export function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 5_000);
    return () => clearInterval(t);
  }, []);
  return now;
}
