import { useState } from 'react';
import { Link } from 'react-router';
import { can, type TimelapseListEntry } from '@printhub/shared';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { EmptyState } from '../../components/EmptyState';
import { FormError } from '../../components/Field';
import { TimelapsePlayer, type PlayerTarget } from '../../components/TimelapsePlayer';
import { initials } from '../../lib/people';
import { formatDuration } from '../../lib/files';
import { endedAgo } from '../../lib/history';
import { STATUS_CHIP, timelapsePosterUrl, useDeleteTimelapse, useTimelapses } from '../../lib/timelapses';
import { printerPath, usePrinter } from '../PrinterDetail';

function CardFacts({ entry }: { entry: TimelapseListEntry }) {
  return (
    <span className="tl-facts">
      <span className="tl-name" title={entry.fileName}>
        {entry.fileName}
      </span>
      <span className="tl-sub">
        <time
          dateTime={entry.endedAt ? new Date(entry.endedAt).toISOString() : undefined}
          title={entry.endedAt ? new Date(entry.endedAt).toLocaleString() : undefined}
        >
          {endedAgo(entry.endedAt)}
        </time>
        <span className="num">{formatDuration(entry.durationS)}</span>
        {entry.user && (
          <span className="hrow-who">
            <span className="avatar avatar-sm" aria-hidden="true">
              {initials(entry.user.username)}
            </span>
            {entry.user.username}
          </span>
        )}
      </span>
    </span>
  );
}

function Poster({ jobId }: { jobId: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) {
    return (
      <span className="tl-poster tl-poster-none" aria-hidden="true">
        <span className="ticks" />
      </span>
    );
  }
  return (
    <span className="tl-poster">
      <img src={timelapsePosterUrl(jobId)} alt="" loading="lazy" onError={() => setBroken(true)} />
    </span>
  );
}

function Card({ entry, onOpen }: { entry: TimelapseListEntry; onOpen: (t: PlayerTarget) => void }) {
  const { status } = entry.timelapse;
  const [confirm, setConfirm] = useState(false);
  const remove = useDeleteTimelapse();
  if (status === 'ready') {
    return (
      <li>
        <button
          type="button"
          className="tl-card tl-card-ready"
          onClick={() => onOpen({ jobId: entry.jobId, fileName: entry.fileName, canDelete: entry.timelapse.canDelete })}
        >
          <Poster jobId={entry.jobId} />
          <CardFacts entry={entry} />
        </button>
      </li>
    );
  }
  const chip = status === 'none' ? null : STATUS_CHIP[status];
  return (
    <li className="tl-card" aria-label={entry.fileName}>
      <span className="tl-poster tl-poster-none">
        {chip && (
          <span className={`state state-${chip.tone}`}>
            <span className="dot" aria-hidden="true" />
            {chip.label}
          </span>
        )}
      </span>
      <CardFacts entry={entry} />
      {status === 'failed' && entry.timelapse.canDelete && (
        <>
          <button type="button" className="btn btn-danger-quiet tl-delete" disabled={remove.isPending} onClick={() => setConfirm(true)}>
            Delete
          </button>
          {remove.isError && !confirm && <FormError>{remove.error.message}</FormError>}
          <ConfirmDialog
            open={confirm}
            onOpenChange={setConfirm}
            title="Delete this timelapse?"
            description="The video is removed for everyone."
            confirmLabel="Delete"
            onConfirm={() => remove.mutate(entry.jobId)}
          />
        </>
      )}
    </li>
  );
}

function GridSkeleton() {
  return (
    <ul className="tl-grid" aria-busy="true" aria-label="Loading timelapses">
      {[0, 1, 2].map((i) => (
        <li key={i} className="tl-card">
          <span className="skeleton tl-poster" />
          <span className="skeleton" />
          <span className="skeleton skeleton-short" />
        </li>
      ))}
    </ul>
  );
}

/** The Timelapses tab of a printer page: one card per recorded print, newest first; a ready one plays in a dialog. */
export function TimelapsesTab() {
  const { printer } = usePrinter();
  const list = useTimelapses(printer.id);
  const [playing, setPlaying] = useState<PlayerTarget | null>(null);

  let body;
  if (list.isPending) {
    body = <GridSkeleton />;
  } else if (list.isError && !list.data) {
    body = (
      <div className="panel panel-pad load-error">
        <FormError>{list.error.message}</FormError>
        <button type="button" className="btn" onClick={() => void list.refetch()}>
          Try again
        </button>
      </div>
    );
  } else if (list.data!.length === 0) {
    body = can(printer.grant, 'manage') ? (
      <EmptyState
        title="No timelapses yet. Turn them on in this printer’s settings."
        action={
          <Link to={`${printerPath(printer.id)}/settings`} className="btn">
            Open settings
          </Link>
        }
      />
    ) : (
      <EmptyState title="No timelapses yet." />
    );
  } else {
    body = (
      <>
        <ul className="tl-grid">
          {list.data!.map((e) => (
            <Card key={e.jobId} entry={e} onOpen={setPlaying} />
          ))}
        </ul>
        {list.isError && (
          <div className="hlist-more hlist-more-error">
            <FormError>{list.error.message}</FormError>
            <button type="button" className="btn" onClick={() => void list.refetch()}>
              Try again
            </button>
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <div className="tab-head">
        <h2 className="tab-title">Timelapses</h2>
      </div>
      {body}
      <TimelapsePlayer target={playing} onClose={() => setPlaying(null)} />
    </>
  );
}
