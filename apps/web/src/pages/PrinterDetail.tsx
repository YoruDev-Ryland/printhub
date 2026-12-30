import { useState } from 'react';
import { Link, NavLink, Outlet, useOutletContext, useParams } from 'react-router';
import { can, type PrinterSnapshot, type PrinterSummary } from '@printhub/shared';
import { BedConfirm } from '../components/BedConfirm';
import { EmptyState } from '../components/EmptyState';
import { FormError } from '../components/Field';
import { StopIcon } from '../components/Icons';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { LiveBanner } from '../components/LiveBanner';
import { StateBadge } from '../components/StateBadge';
import { BUSY_LABEL, usePrinterCommand } from '../lib/commands';
import { driverLabel } from '../lib/fleet';
import { usePrintersLive } from '../lib/fleet-live';
import { canControlJob, isPreparing } from '../lib/jobs';
import { useBedWaiting, useQueue } from '../lib/queue';
import { useCurrentUser } from '../lib/session';

/** What every printer tab gets from the page around it. */
export interface PrinterContext {
  printer: PrinterSummary;
  snapshot: PrinterSnapshot | null;
}

export function usePrinter(): PrinterContext {
  return useOutletContext<PrinterContext>();
}

export const printerPath = (id: string) => `/printers/${encodeURIComponent(id)}`;

/** "Klipper · Klipper v0.12 · Garage PC agent": built-in printers show no agent. */
export function printerMeta(p: PrinterSummary, s: PrinterSnapshot | null): string {
  return [driverLabel(p.driver), s?.info.firmware, p.agent ? `${p.agent.name} agent` : null].filter(Boolean).join(' · ');
}

function Crumb({ name }: { name: string }) {
  return (
    <nav className="crumb" aria-label="Breadcrumb">
      <Link to="/printers">Printers</Link>
      <span aria-hidden="true"> / </span>
      <span aria-current="page">{name}</span>
    </nav>
  );
}

/** Pause/Resume, Cancel and E-stop: only what this person may do, and only while a job is running. */
function HeaderActions({ printer, snapshot }: { printer: PrinterSummary; snapshot: PrinterSnapshot }) {
  const me = useCurrentUser();
  const cmd = usePrinterCommand(printer.id, snapshot);
  const [confirm, setConfirm] = useState<'cancel' | 'estop' | null>(null);
  const caps = snapshot.capabilities.commands;
  const job = printer.activeJob;
  const running = snapshot.state === 'printing' || snapshot.state === 'paused';
  const preparing = isPreparing(job);
  if ((!running && !preparing) || snapshot.capabilities.readOnlyReason) return null;

  const canJob = canControlJob(printer, me.id);
  const pauseKind = snapshot.state === 'paused' ? 'resume' : 'pause';
  // While the file is being sent nothing is on the printer: the hub can only abort the upload.
  const sending = job?.status === 'sending';
  const showPause = canJob && running && !sending && caps.pauseResume;
  const showCancel = canJob && (sending || caps.cancel);
  const showStop = running && caps.estop && can(printer.grant, 'estop');
  const fileName = snapshot.job?.fileName ?? job?.fileName;
  if (!showPause && !showCancel && !showStop) return null;
  const busy = cmd.busy !== null;

  return (
    <div className="pd-acts-wrap">
      <div className="pd-acts">
        {showPause && (
          <button
            type="button"
            className="btn"
            onClick={() => cmd.send(pauseKind)}
            disabled={busy}
            aria-busy={cmd.busy === pauseKind}
          >
            {cmd.busy === pauseKind ? BUSY_LABEL[pauseKind] : pauseKind === 'resume' ? 'Resume' : 'Pause'}
          </button>
        )}
        {showCancel && (
          <button type="button" className="btn" onClick={() => setConfirm('cancel')} disabled={busy} aria-busy={cmd.busy === 'cancel'}>
            {cmd.busy === 'cancel' ? BUSY_LABEL.cancel : 'Cancel job'}
          </button>
        )}
        {showStop && (
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => setConfirm('estop')}
            disabled={cmd.busy === 'estop'}
            aria-busy={cmd.busy === 'estop'}
          >
            <StopIcon />
            {cmd.busy === 'estop' ? BUSY_LABEL.estop : 'Emergency stop'}
          </button>
        )}
      </div>
      {cmd.error && <FormError>{cmd.error}</FormError>}
      <ConfirmDialog
        open={confirm === 'cancel'}
        onOpenChange={(o) => setConfirm(o ? 'cancel' : null)}
        title={`Cancel the print on ${printer.name}?`}
        description={
          fileName ? (
            <>
              <span className="mono">{fileName}</span> stops and can’t be resumed.
            </>
          ) : (
            'The print stops and can’t be resumed.'
          )
        }
        confirmLabel="Cancel print"
        onConfirm={() => cmd.send('cancel')}
      />
      <ConfirmDialog
        open={confirm === 'estop'}
        onOpenChange={(o) => setConfirm(o ? 'estop' : null)}
        title={`Stop ${printer.name} now?`}
        description="The print is abandoned and the printer halts immediately. It needs re-homing before it can print again."
        confirmLabel="Stop printer"
        onConfirm={() => cmd.send('estop')}
      />
    </div>
  );
}

/**
 * "Confirm bed clear", where the job actions sit during a print, so it is on every tab: while the bed isn't confirmed
 * clear, or while a queued print waits for someone to confirm it.
 */
function HeaderBedConfirm({ printer, snapshot }: { printer: PrinterSummary; snapshot: PrinterSnapshot }) {
  const queueWaits = useBedWaiting(printer);
  if (snapshot.state !== 'idle' && snapshot.state !== 'finished') return null;
  if (snapshot.bedClear && !queueWaits) return null;
  if (isPreparing(printer.activeJob) || snapshot.capabilities.readOnlyReason || !can(printer.grant, 'confirmBedClear')) return null;
  return (
    <div className="pd-acts-wrap">
      <BedConfirm printerId={printer.id} snapshot={snapshot} className="btn btn-primary" />
    </div>
  );
}

function Tabs({ printer }: { printer: PrinterSummary }) {
  const base = printerPath(printer.id);
  const manage = can(printer.grant, 'manage');
  const { isAdmin } = useCurrentUser();
  // Klipper printers only: the others offer no console or macros.
  const consoleTab = printer.driver === 'moonraker' && (can(printer.grant, 'console') || can(printer.grant, 'control'));
  const cls = ({ isActive }: { isActive: boolean }) => `ptab${isActive ? ' ptab-cur' : ''}`;
  const queue = useQueue();
  const queued = (queue.data ?? []).filter((e) => e.status !== 'rejected' && e.printer?.id === printer.id).length;
  return (
    <nav className="ptabs" aria-label="Printer sections">
      <NavLink to={base} end className={cls}>
        Overview
      </NavLink>
      <NavLink to={`${base}/queue`} className={cls} aria-label={queued > 0 ? `Queue, ${queued} waiting` : undefined}>
        Queue
        {queued > 0 && (
          <span className="ptab-count num" aria-hidden="true">
            {queued}
          </span>
        )}
      </NavLink>
      <NavLink to={`${base}/history`} className={cls}>
        History
      </NavLink>
      <NavLink to={`${base}/timelapses`} className={cls}>
        Timelapses
      </NavLink>
      <NavLink to={`${base}/maintenance`} className={cls}>
        Maintenance
      </NavLink>
      {consoleTab && (
        <NavLink to={`${base}/console`} className={cls}>
          Console
        </NavLink>
      )}
      {(manage || isAdmin) && (
        <NavLink to={`${base}/access`} className={cls}>
          Access
        </NavLink>
      )}
      {manage && (
        <NavLink to={`${base}/settings`} className={cls}>
          Settings
        </NavLink>
      )}
    </nav>
  );
}

function DetailSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading printer">
      <span className="skeleton skeleton-short pd-skel-title" />
      <div className="pd-grid">
        <div className="pd-col">
          <span className="skeleton pd-skel-cam" />
          <span className="skeleton" />
        </div>
        <div className="pd-col">
          <span className="skeleton" />
        </div>
      </div>
    </div>
  );
}

/**
 * /printers/:id: header (name, state, driver · firmware · agent, latency, job actions)
 * and the tabs. The tab content (Overview, Access, Settings) renders in the outlet with the printer and its
 * live snapshot as context.
 */
export function PrinterDetail() {
  const { id = '' } = useParams();
  const { summaries, live } = usePrintersLive();
  const banner = <LiveBanner status={live.status} />;

  if (summaries.isPending) {
    return (
      <>
        {banner}
        <DetailSkeleton />
      </>
    );
  }
  if (summaries.isError) {
    return (
      <>
        <Crumb name="Printer" />
        <div className="panel panel-pad load-error">
          <FormError>{summaries.error.message}</FormError>
          <button type="button" className="btn" onClick={() => void summaries.refetch()}>
            Try again
          </button>
        </div>
      </>
    );
  }

  const printer = live.removed.has(id) ? undefined : summaries.data.find((p) => p.id === id);
  if (!printer) {
    return (
      <>
        <Crumb name="Printer" />
        <EmptyState
          title="Printer not found"
          action={
            <Link to="/printers" className="btn">
              Back to Printers
            </Link>
          }
        >
          It may have been removed, or it hasn’t been shared with you.
        </EmptyState>
      </>
    );
  }

  const snapshot = live.snapshots.get(printer.id) ?? null;
  const latency = snapshot?.state !== 'offline' ? snapshot?.info.latencyMs : null;
  const context: PrinterContext = { printer, snapshot };

  return (
    <>
      {banner}
      <Crumb name={printer.name} />
      <div className="pd-head">
        <div className="pd-id">
          <h1 className="page-title pd-title">
            {printer.name} <StateBadge snapshot={snapshot} />
          </h1>
          <p className="pd-meta">
            <span>{printerMeta(printer, snapshot)}</span>
            {latency != null && (
              <span className="pd-latency" title="Round trip to the printer">
                <span className="num">{Math.round(latency)} ms</span>
              </span>
            )}
          </p>
        </div>
        {snapshot && <HeaderActions printer={printer} snapshot={snapshot} />}
        {snapshot && <HeaderBedConfirm key={printer.id} printer={printer} snapshot={snapshot} />}
      </div>
      <Tabs printer={printer} />
      <Outlet context={context} />
    </>
  );
}
