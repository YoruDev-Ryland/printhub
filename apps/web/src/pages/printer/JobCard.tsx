import { useState, type ReactNode } from 'react';
import type { JobView, PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { BedConfirm } from '../../components/BedConfirm';
import { AlertIcon } from '../../components/Icons';
import { LayerBar } from '../../components/LayerBar';
import { jobThumbnailUrl } from '../../lib/api';
import { formatFinishTime, formatRemaining, wholePct } from '../../lib/fleet';
import { useBedWaiting } from '../../lib/queue';
import { OUTSIDE_LINE, SENDING_LINE, STARTING_LINE, isPreparing, startedBy, useDismissedJobs } from '../../lib/jobs';

function Fact({ value, label }: { value: string; label: string }) {
  return (
    <div>
      <b className="num">{value}</b>
      {label}
    </div>
  );
}

/** The job's own plate preview; nothing when it has none or it won't load. */
function JobThumb({ job }: { job: JobView | null }) {
  const [broken, setBroken] = useState(false);
  if (!job?.hasThumbnail || broken) return null;
  return (
    <div className="pd-jthumb">
      <img src={jobThumbnailUrl(job.id)} alt="" onError={() => setBroken(true)} />
    </div>
  );
}

/** A start that failed: the server's message as it is, in needs-you red, until this browser dismisses it. */
function StartFailed({ job, onDismiss }: { job: JobView; onDismiss: () => void }) {
  return (
    <div className="pd-jfail" role="alert">
      <AlertIcon />
      <div className="pd-jfail-text">
        <b>
          <span className="mono">{job.fileName}</span> didn’t start
        </b>
        <span>{job.error ?? "The printer didn't start the print"}</span>
      </div>
      <button type="button" className="btn btn-sm btn-ghost" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}

/**
 * The current job: file, who started it, progress, layers, time, finish and filament. While Printhub is still
 * sending the file or waiting for the printer, a status line instead. "Not printing" plus the bed state otherwise,
 * with `action` (Print a file…) when the printer is free.
 */
export function JobCard({
  printer,
  snapshot,
  action,
}: {
  printer: PrinterSummary;
  snapshot: PrinterSnapshot | null;
  action?: ReactNode;
}) {
  const { isDismissed, dismiss } = useDismissedJobs();
  const queueWaitsOnBed = useBedWaiting(printer);
  if (!snapshot) {
    return (
      <section className="panel panel-pad pd-job" aria-label="Job" aria-busy="true">
        <span className="skeleton" />
      </section>
    );
  }
  // A queued print waits on someone confirming this bed: offer it where the bed state is shown.
  const bedConfirm =
    queueWaitsOnBed && !snapshot.capabilities.readOnlyReason && (snapshot.state === 'idle' || snapshot.state === 'finished') ? (
      <BedConfirm printerId={printer.id} snapshot={snapshot} />
    ) : null;
  const active = printer.activeJob;
  const failed = active?.status === 'start_failed' && !isDismissed(active.id) ? active : null;
  const notice = failed && <StartFailed job={failed} onDismiss={() => dismiss(failed.id)} />;

  if (active && isPreparing(active)) {
    const by = startedBy(active);
    return (
      <section className="panel panel-pad pd-job" aria-label="Job">
        <div className="pd-job-top">
          <JobThumb job={active} />
          <div className="pd-job-id">
            <h2 className="pd-jfile mono">{active.fileName}</h2>
            {by && <p className="pd-jmeta">{by}</p>}
          </div>
        </div>
        <p className="pd-jstage" role="status">
          <span className="pd-jstage-dot" aria-hidden="true" />
          {active.status === 'sending' ? SENDING_LINE : STARTING_LINE}
        </p>
      </section>
    );
  }

  const job = snapshot.job;
  const state = snapshot.state;
  if (!job || state === 'offline' || state === 'idle') {
    return (
      <section className="panel panel-pad pd-job pd-job-none" aria-label="Job">
        {notice}
        <div className="pd-job-none-row">
          <div>
            <h2 className="pd-job-none-t">Not printing</h2>
            <p className="pd-job-none-s">
              {state === 'offline' ? (
                'The bed’s state is unknown while the printer is offline.'
              ) : (
                <>
                  {snapshot.bedClear ? <b className="tone-ok">Bed is clear</b> : <b className="tone-ink">Bed not confirmed clear</b>}
                  {snapshot.bedClear ? ' · ready for the next job' : ' · someone needs to check the plate before the next job'}
                </>
              )}
            </p>
          </div>
          {state !== 'offline' && (bedConfirm || action) && (
            <div className="pd-job-acts">
              {bedConfirm}
              {action}
            </div>
          )}
        </div>
      </section>
    );
  }

  // The printer's job is Printhub's while the summary has one running. A running print without one was started
  // elsewhere; a finished or failed one may have been Printhub's, so it says nothing.
  const ours = active && (active.status === 'printing' || active.status === 'paused') ? active : null;
  const who = ours ? startedBy(ours) : state === 'printing' || state === 'paused' ? OUTSIDE_LINE : null;
  const tone = state === 'paused' || state === 'error' ? 'paused' : state === 'finished' ? 'done' : 'active';
  const pct = state === 'finished' ? 100 : wholePct(job.progressPct);
  const caption = state === 'finished' ? 'Finished' : state === 'paused' ? 'Paused' : state === 'error' ? 'Stopped' : null;
  const meta = [caption, who].filter(Boolean).join(' · ');
  return (
    <section className="panel panel-pad pd-job" aria-label="Job">
      {notice}
      <div className="pd-job-top">
        <JobThumb job={ours} />
        <div className="pd-job-id">
          <h2 className="pd-jfile mono">{job.fileName}</h2>
          {meta && <p className="pd-jmeta">{meta}</p>}
        </div>
        <div className="pd-jpct num">{pct}%</div>
      </div>
      <LayerBar pct={state === 'finished' ? 100 : job.progressPct} tone={tone} />
      <div className="pd-lcap mono num">
        <span>{job.layer !== null && job.totalLayers ? `layer ${job.layer} / ${job.totalLayers}` : ''}</span>
        <span>{job.zMm !== null ? `z ${job.zMm.toFixed(1)} mm` : ''}</span>
      </div>
      <div className="pd-facts">
        <Fact value={formatRemaining(job.elapsedS)} label="elapsed" />
        <Fact value={state === 'finished' ? '—' : formatRemaining(job.remainingS)} label="left" />
        {state === 'printing' && job.remainingS != null && (
          <Fact value={formatFinishTime(job.remainingS).replace('~', '')} label="finishes" />
        )}
        {job.filamentUsedG !== null && <Fact value={`${Math.round(job.filamentUsedG)} g`} label="filament" />}
      </div>
      {state === 'finished' && (bedConfirm || action) && (
        <div className="pd-job-foot pd-job-acts">
          {bedConfirm}
          {action}
        </div>
      )}
    </section>
  );
}
