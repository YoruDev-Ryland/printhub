import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { DropdownMenu, ToggleGroup } from 'radix-ui';
import { can, type PrinterSnapshot, type PrinterSummary } from '@printhub/shared';
import { EmptyState, PageHead } from '../components/EmptyState';
import { FormError } from '../components/Field';
import { FilamentOverview } from '../components/FilamentOverview';
import { FilamentSwatches } from '../components/FilamentSwatches';
import { KeyIcon, MoreIcon, StopIcon } from '../components/Icons';
import { LayerBar } from '../components/LayerBar';
import { StateBadge } from '../components/StateBadge';
import { CameraThumb, NoCameraTile } from '../components/CameraThumb';
import { BedConfirm } from '../components/BedConfirm';
import { CameraView } from '../components/CameraView';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { LiveBanner } from '../components/LiveBanner';
import { WallView } from '../components/WallView';
import { endpoints } from '../lib/api';
import { BUSY_LABEL, usePrinterCommand } from '../lib/commands';
import {
  attentionCopy,
  attentionOf,
  formatFinishTime,
  formatRemaining,
  offlineCopy,
  printerSubtitle,
  sortPrinters,
  wholePct,
  type Attention,
} from '../lib/fleet';
import { usePrintersLive } from '../lib/fleet-live';
import { SENDING_LINE, STARTING_LINE, canControlJob, isPreparing, startedBy } from '../lib/jobs';
import { useBedWaiting } from '../lib/queue';
import { useCurrentUser } from '../lib/session';
import { initials } from '../lib/people';

type FleetPrinter = PrinterSummary & { snapshot: PrinterSnapshot | null };

/* ---------- list / cards ---------- */

type FleetView = 'list' | 'cards' | 'wall';
const VIEWS: readonly FleetView[] = ['list', 'cards', 'wall'];
const isView = (v: unknown): v is FleetView => VIEWS.includes(v as FleetView);
const VIEW_KEY = 'printhub.fleetView';

function readView(): FleetView {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return isView(v) ? v : 'list';
  } catch {
    return 'list';
  }
}

/** List, cards or wall, remembered per browser. */
function useFleetView(): [FleetView, (v: FleetView) => void] {
  const [view, setView] = useState<FleetView>(readView);
  const set = (v: FleetView) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // private mode: keep it for this page only
    }
  };
  return [view, set];
}

function ViewToggle({ view, onChange }: { view: FleetView; onChange: (v: FleetView) => void }) {
  return (
    <ToggleGroup.Root
      type="single"
      className="seg"
      aria-label="Show printers as"
      value={view}
      onValueChange={(v) => {
        if (isView(v)) onChange(v);
      }}
    >
      <ToggleGroup.Item value="cards" className="seg-item">
        Cards
      </ToggleGroup.Item>
      <ToggleGroup.Item value="list" className="seg-item">
        List
      </ToggleGroup.Item>
      <ToggleGroup.Item value="wall" className="seg-item">
        Wall
      </ToggleGroup.Item>
    </ToggleGroup.Root>
  );
}

const printerPath = (p: PrinterSummary) => `/printers/${encodeURIComponent(p.id)}`;

/** The printer's name, linking to its page. In rows and cards it covers the whole item (see .plink). */
function PrinterLink({ printer }: { printer: PrinterSummary }) {
  return (
    <Link to={printerPath(printer)} className="plink">
      {printer.name}
    </Link>
  );
}

/** The printer's first camera as a live thumbnail, or the neutral tile when it has none. */
function PrinterThumb({ printer, compact = false }: { printer: FleetPrinter; compact?: boolean }) {
  const cam = printer.snapshot?.capabilities.cameras[0];
  if (!cam) return <NoCameraTile compact={compact} hint={printer.snapshot?.capabilities.cameraHint} />;
  return <CameraThumb printerId={printer.id} cameraId={cam.id} alt={`${printer.name}: ${cam.label}`} compact={compact} />;
}

/* ---------- headline ---------- */

function Headline({ printers, controls }: { printers: FleetPrinter[]; controls: ReactNode }) {
  const printing = printers.filter((p) => p.snapshot?.state === 'printing');
  const waiting = printers.filter((p) => attentionOf(p.snapshot)).length;

  const parts: ReactNode[] = [];
  const next = printing
    .filter((p) => p.snapshot?.job?.remainingS != null)
    .sort((a, b) => a.snapshot!.job!.remainingS! - b.snapshot!.job!.remainingS!)[0];
  if (next) {
    parts.push(
      <span key="next">
        Next finish <b className="num">{formatFinishTime(next.snapshot!.job!.remainingS)}</b> on {next.name}
      </span>,
    );
  } else if (printing.length === 0) {
    parts.push(<span key="none">Nothing is printing right now</span>);
  }
  const free = printers.filter((p) => p.snapshot?.state === 'idle' && p.snapshot.bedClear && !isPreparing(p.activeJob));
  if (free.length === 1) parts.push(<span key="free">{free[0]!.name} is free</span>);
  else if (free.length > 1) parts.push(<span key="free">{free.length} printers are free</span>);
  const offline = printers.filter((p) => p.snapshot?.state === 'offline').length;
  if (offline > 0) parts.push(<span key="off">{offline} offline</span>);

  return (
    <div className="page-head">
      <div>
        <h1 className="page-title fleet-title">
          {printing.length} of {printers.length} printing.
          {waiting > 0 && (
            <>
              {' '}
              <span>{waiting} waiting on you.</span>
            </>
          )}
        </h1>
        {parts.length > 0 && (
          <p className="page-lede fleet-lede">
            {parts.map((part, i) => (
              <span key={i}>
                {i > 0 && <span aria-hidden="true"> · </span>}
                {part}
              </span>
            ))}
          </p>
        )}
      </div>
      <div className="fleet-ctrls">{controls}</div>
    </div>
  );
}

/**
 * "Confirm bed clear" for a printer that looks ready but that a queued print waits on: the hub starts a queued print
 * only after someone has confirmed the bed since the last job. (A bed not marked clear is the attention card's.)
 */
function QueueBedConfirm({ printer }: { printer: FleetPrinter }) {
  const waiting = useBedWaiting(printer);
  const snap = printer.snapshot;
  if (!waiting || !snap || snap.capabilities.readOnlyReason) return null;
  if (!(snap.state === 'idle' || snap.state === 'finished') || !snap.bedClear) return null;
  return (
    <div className="prow-bed">
      <BedConfirm printerId={printer.id} snapshot={snap} />
    </div>
  );
}

/* ---------- attention card ---------- */


function AttentionCard({ printer, attention }: { printer: FleetPrinter; attention: Attention }) {
  const snap = printer.snapshot!;
  const { problem, next } = attentionCopy(snap, attention);
  const me = useCurrentUser();
  const cmd = usePrinterCommand(printer.id, snap);
  const commands = snap.capabilities.commands;

  // A read-only printer (e.g. Bambu without Developer Mode) takes no commands at all: say why instead.
  const readOnly = snap.capabilities.readOnlyReason;
  const canResume = !readOnly && snap.state === 'paused' && commands.pauseResume && canControlJob(printer, me.id);
  const bedStep = snap.state === 'finished' || snap.state === 'error' || (snap.state === 'idle' && !snap.bedClear);
  const canConfirm = !readOnly && bedStep && can(printer.grant, 'confirmBedClear');
  const note = readOnly
    ? null
    : snap.state === 'paused' && !canResume
      ? printer.activeJob?.user
        ? `${printer.activeJob.user.username} or an owner needs to resume this print.`
        : 'An owner needs to resume this print.'
      : bedStep && !canConfirm
        ? 'An operator or owner needs to confirm the bed is clear.'
        : null;

  const tone = attention === 'bed' ? 'ok' : 'fault';
  const cam = snap.capabilities.cameras[0];
  return (
    <article className={`attn attn-${tone}${cam ? ' attn-has-cam' : ''}`} aria-label={printer.name}>
      {cam ? (
        <CameraView printerId={printer.id} cameraId={cam.id} label={cam.label} fit="cover" />
      ) : (
        <NoCameraTile hint={snap.capabilities.cameraHint} />
      )}
      <div className="attn-body">
        <div className="attn-t">
          <StateBadge snapshot={snap} />
          <h2 className="attn-name">
            <Link to={printerPath(printer)}>{printer.name}</Link>
          </h2>
          <span className="attn-md">{printerSubtitle(printer)}</span>
          <span className="attn-menu">
            {/* Manage access must stay reachable while a printer waits on someone; e-stop hides itself here. */}
            <RowMenu printer={printer} onEstop={() => cmd.send('estop')} />
          </span>
        </div>
        <p className="attn-why">
          <b>{problem}</b>
          {next && ` ${next}`}
        </p>
        <div className="attn-acts">
          {canResume && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => cmd.send('resume')}
              disabled={cmd.busy !== null}
              aria-busy={cmd.busy === 'resume'}
            >
              {cmd.busy === 'resume' ? BUSY_LABEL.resume : 'Resume'}
            </button>
          )}
          {canConfirm && (
            <button
              type="button"
              className={canResume ? 'btn' : 'btn btn-primary'}
              onClick={() => cmd.send('confirmBedClear')}
              disabled={cmd.busy !== null}
              aria-busy={cmd.busy === 'confirmBedClear'}
            >
              {cmd.busy === 'confirmBedClear' ? BUSY_LABEL.confirmBedClear : 'Confirm bed clear'}
            </button>
          )}
          {readOnly && <span className="chip chip-flat">{readOnly}</span>}
          {note && <span className="attn-note">{note}</span>}
          {snap.job && (
            <span className="attn-meta">
              <span className="mono">{snap.job.fileName}</span> · <span className="num">{wholePct(snap.job.progressPct)}%</span>
            </span>
          )}
        </div>
        {cmd.error && <FormError>{cmd.error}</FormError>}
      </div>
    </article>
  );
}

/* ---------- rows ---------- */

function ProgressCell({ printer }: { printer: FleetPrinter }) {
  const snap = printer.snapshot;
  if (!snap) return <span className="prow-wait">Waiting for status…</span>;
  const active = printer.activeJob;
  if (isPreparing(active)) {
    return (
      <>
        <div className="prow-status">
          <b className="tone-ink">{active!.status === 'sending' ? SENDING_LINE : STARTING_LINE}</b>
        </div>
        <div className="prow-sub mono">{active!.fileName}</div>
      </>
    );
  }
  const job = snap.job;
  if ((snap.state === 'printing' || snap.state === 'paused') && job) {
    const pct = wholePct(job.progressPct);
    const layers = job.layer !== null && job.totalLayers ? ` · L${job.layer}/${job.totalLayers}` : '';
    return (
      <>
        <div className="prog">
          <b className="num">{pct}%</b>
          <LayerBar pct={job.progressPct} tone={snap.state === 'paused' ? 'paused' : 'active'} />
        </div>
        <div className="prow-sub mono">
          {job.fileName}
          {layers}
          {/* the who column folds away on narrower screens, and the name moves here */}
          {active?.user && (active.status === 'printing' || active.status === 'paused') && (
            <span className="prow-by-inline">
              {' · '}
              <span className="sr-only">started by </span>
              {active.user.username}
            </span>
          )}
        </div>
      </>
    );
  }
  const line = (lead: string, tone: string, rest: string, sub?: string) => (
    <>
      <div className="prow-status">
        <b className={`tone-${tone}`}>{lead}</b>
        {rest && ` · ${rest}`}
      </div>
      {sub && <div className="prow-sub mono">{sub}</div>}
    </>
  );
  switch (snap.state) {
    case 'finished':
      return line('Finished', 'ok', snap.bedClear ? 'bed clear' : 'waiting for the bed to be cleared', job?.fileName);
    case 'idle':
      return snap.bedClear ? line('Ready', 'ok', 'bed clear') : line('Idle', 'ink', 'bed not confirmed clear');
    case 'error':
      return line('Error', 'fault', snap.error?.message ?? 'see the printer');
    case 'offline': {
      const { reason, action } = offlineCopy(printer, snap);
      return (
        <>
          <div className="prow-status">
            <b className="tone-ink">Offline</b> · <span>{reason}</span>
          </div>
          {action && <div className="prow-hint">{action}</div>}
        </>
      );
    }
    default:
      return line(snap.state, 'ink', '');
  }
}

function EtaCell({ snap }: { snap: PrinterSnapshot | null }) {
  const job = snap?.job;
  if (snap?.state === 'printing' && job) {
    return (
      <>
        <b>{formatRemaining(job.remainingS)}</b>
        <span>{formatFinishTime(job.remainingS)}</span>
      </>
    );
  }
  if (snap?.state === 'paused' && job) {
    return (
      <>
        <b>{formatRemaining(job.remainingS)}</b>
        <span>paused</span>
      </>
    );
  }
  const caption: Record<string, string> = { finished: 'done', idle: 'idle', offline: 'offline', error: 'stopped' };
  return (
    <>
      <b>—</b>
      <span>{snap ? caption[snap.state] ?? '' : ''}</span>
    </>
  );
}

/** Who started the printer's job: their initials in the row (the full name for screen readers and on hover). */
function StartedBy({ printer }: { printer: FleetPrinter }) {
  const job = printer.activeJob;
  const by = job && job.status !== 'start_failed' ? startedBy(job) : null;
  if (!by || !job?.user) return <span aria-hidden="true">—</span>;
  return (
    <span className="avatar prow-avatar" title={by}>
      <span aria-hidden="true">{initials(job.user.username)}</span>
      <span className="sr-only">{by}</span>
    </span>
  );
}

function RowMenu({ printer, onEstop }: { printer: FleetPrinter; onEstop: () => void }) {
  const [confirmStop, setConfirmStop] = useState(false);
  const snap = printer.snapshot;
  const canManage = can(printer.grant, 'manage');
  const canEstop = (snap?.state === 'printing' || snap?.state === 'paused') && snap.capabilities.commands.estop && can(printer.grant, 'estop');
  if (!canManage && !canEstop) return null;
  return (
    <>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger className="icon-btn" aria-label={`More actions for ${printer.name}`}>
          <MoreIcon />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className="menu" align="end" sideOffset={6}>
            {canManage && (
              <DropdownMenu.Item asChild className="menu-item">
                <Link to={`/printers/${encodeURIComponent(printer.id)}/access`}>
                  <KeyIcon />
                  Manage access
                </Link>
              </DropdownMenu.Item>
            )}
            {canManage && canEstop && <DropdownMenu.Separator className="menu-sep" />}
            {canEstop && (
              <DropdownMenu.Item className="menu-item menu-item-danger" onSelect={() => setConfirmStop(true)}>
                <StopIcon />
                Emergency stop
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <ConfirmDialog
        open={confirmStop}
        onOpenChange={setConfirmStop}
        title={`Stop ${printer.name} now?`}
        description="The print is abandoned and the printer halts immediately. It needs re-homing before it can print again."
        confirmLabel="Stop printer"
        onConfirm={onEstop}
      />
    </>
  );
}

function PrinterRow({ printer }: { printer: FleetPrinter }) {
  const snap = printer.snapshot;
  const cmd = usePrinterCommand(printer.id, snap);
  const readOnly = snap?.capabilities.readOnlyReason;
  const quiet = !snap || snap.state === 'offline' || snap.state === 'idle';
  return (
    <article className={`prow${quiet ? ' prow-quiet' : ''}`} aria-label={printer.name}>
      <PrinterThumb printer={printer} compact />
      <div className="prow-id">
        <div className="prow-name">
          <StateBadge snapshot={snap} dotOnly />
          <span className="prow-name-text">
            <PrinterLink printer={printer} />
          </span>
        </div>
        <div className="prow-md">{printerSubtitle(printer)}</div>
        <QueueBedConfirm printer={printer} />
        {readOnly && <span className="chip">{readOnly}</span>}
        {cmd.busy === 'estop' && <div className="prow-md">Stopping…</div>}
        {cmd.error && (
          <p className="prow-error" role="alert">
            {cmd.error}
          </p>
        )}
      </div>
      <div className="prow-prog">
        <ProgressCell printer={printer} />
      </div>
      <div className="prow-eta num">
        <EtaCell snap={snap} />
      </div>
      <div className="prow-sw">{snap && <FilamentSwatches slots={snap.slots} />}</div>
      <div className="prow-who">
        <StartedBy printer={printer} />
      </div>
      <div className="prow-menu">
        <RowMenu printer={printer} onEstop={() => cmd.send('estop')} />
      </div>
    </article>
  );
}

/** Cards view: the camera leads, then the same facts as a row. */
function PrinterCard({ printer }: { printer: FleetPrinter }) {
  const snap = printer.snapshot;
  const cmd = usePrinterCommand(printer.id, snap);
  const readOnly = snap?.capabilities.readOnlyReason;
  const quiet = !snap || snap.state === 'offline' || snap.state === 'idle';
  const job = snap?.job;
  const active = (snap?.state === 'printing' || snap?.state === 'paused') && job && !isPreparing(printer.activeJob);
  const by = printer.activeJob && printer.activeJob.status !== 'start_failed' ? startedBy(printer.activeJob) : null;
  return (
    <article className={`pcard${quiet ? ' pcard-quiet' : ''}`} aria-label={printer.name}>
      <PrinterThumb printer={printer} />
      <div className="pcard-body">
        <div className="pcard-t">
          <div className="pcard-id">
            <div className="pcard-name">
              <PrinterLink printer={printer} />
            </div>
            <div className="prow-md">{printerSubtitle(printer)}</div>
          </div>
          <StateBadge snapshot={snap} />
          <div className="pcard-menu">
            <RowMenu printer={printer} onEstop={() => cmd.send('estop')} />
          </div>
        </div>
        {active ? (
          <div className="pcard-job">
            <div className="pcard-big">
              <strong className="num">{wholePct(job.progressPct)}%</strong>
              <span className="num">
                <b>{formatRemaining(job.remainingS)}</b>{' '}
                {snap.state === 'paused' ? 'left · paused' : `left${job.remainingS != null ? ` · done ${formatFinishTime(job.remainingS)}` : ''}`}
              </span>
            </div>
            <LayerBar pct={job.progressPct} tone={snap.state === 'paused' ? 'paused' : 'active'} />
            <div className="prow-sub mono">
              {job.fileName}
              {job.layer !== null && job.totalLayers ? ` · L${job.layer}/${job.totalLayers}` : ''}
            </div>
          </div>
        ) : (
          <div className="pcard-job">
            <ProgressCell printer={printer} />
          </div>
        )}
        <QueueBedConfirm printer={printer} />
        <div className="pcard-foot">
          {snap && <FilamentSwatches slots={snap.slots} />}
          {readOnly && <span className="chip chip-flat">{readOnly}</span>}
          {by && <span className="pcard-by">{by}</span>}
        </div>
        {cmd.busy === 'estop' && <div className="prow-md">Stopping…</div>}
        {cmd.error && (
          <p className="prow-error" role="alert">
            {cmd.error}
          </p>
        )}
      </div>
    </article>
  );
}

function ListSkeleton() {
  return (
    <div className="plist" aria-busy="true" aria-label="Loading printers">
      {[0, 1, 2].map((i) => (
        <div key={i} className="prow prow-skel">
          <span className="skeleton cam" />
          <span className="skeleton" />
          <span className="skeleton" />
        </div>
      ))}
    </div>
  );
}

/* ---------- page ---------- */

export function Printers() {
  const [view, setView] = useFleetView();
  const { summaries, live } = usePrintersLive();

  const banner = <LiveBanner status={live.status} />;

  if (summaries.isPending) {
    return (
      <>
        {banner}
        <PageHead title="Printers" navTitle />
        <ListSkeleton />
      </>
    );
  }

  if (summaries.isError) {
    return (
      <>
        <PageHead title="Printers" navTitle />
        <div className="panel panel-pad load-error">
          <FormError>{summaries.error.message}</FormError>
          <button type="button" className="btn" onClick={() => void summaries.refetch()}>
            Try again
          </button>
        </div>
      </>
    );
  }

  const printers = sortPrinters(
    summaries.data
      .filter((p) => !live.removed.has(p.id))
      .map((p): FleetPrinter => ({ ...p, snapshot: live.snapshots.get(p.id) ?? null })),
  );

  if (printers.length === 0) {
    return (
      <>
        {banner}
        <PageHead title="Printers" navTitle />
        <EmptyState title="No printers shared with you yet">
          When a printer’s owner gives you access, it shows up here with its live status.
        </EmptyState>
      </>
    );
  }

  if (view === 'wall') {
    return (
      <>
        {banner}
        <Headline printers={printers} controls={<ViewToggle view={view} onChange={setView} />} />
        <WallView printers={printers} />
      </>
    );
  }

  const attention = printers.flatMap((p) => {
    const a = attentionOf(p.snapshot);
    return a ? [{ printer: p, attention: a }] : [];
  });
  const rest = printers.filter((p) => !attentionOf(p.snapshot));

  return (
    <>
      {banner}
      <Headline printers={printers} controls={<ViewToggle view={view} onChange={setView} />} />
      {attention.map(({ printer, attention: a }) => (
        <AttentionCard key={printer.id} printer={printer} attention={a} />
      ))}
      {rest.length > 0 && (
        <section aria-labelledby="all-printers">
          <h2 className="grp" id="all-printers">
            {attention.length > 0 ? 'Other printers' : 'All printers'} <span>· soonest finish first</span>
          </h2>
          {view === 'cards' ? (
            <div className="pgrid">
              {rest.map((p) => (
                <PrinterCard key={p.id} printer={p} />
              ))}
            </div>
          ) : (
            <div className="plist">
              {rest.map((p) => (
                <PrinterRow key={p.id} printer={p} />
              ))}
            </div>
          )}
        </section>
      )}
      <FilamentOverview printers={printers} />
    </>
  );
}
