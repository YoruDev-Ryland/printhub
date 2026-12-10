import { useState, type ReactNode } from 'react';
import { Dialog } from 'radix-ui';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { can, type PrinterSnapshot, type PrinterSummary, type QueueEntryView } from '@printhub/shared';
import { BedConfirm } from '../components/BedConfirm';
import { EmptyState } from '../components/EmptyState';
import { FormError } from '../components/Field';
import { LiveBanner } from '../components/LiveBanner';
import { RichSelect } from '../components/RichSelect';
import { endpoints, queueThumbnailUrl } from '../lib/api';
import { formatDuration } from '../lib/files';
import { initials } from '../lib/people';
import { useLiveSnapshots } from '../lib/live';
import { needsMyApproval, useQueue, useQueueActions } from '../lib/queue';
import { queryKeys } from '../lib/session';

/** The entry's plate preview, or the neutral tile when it has none (or the image won't load). */
function Thumb({ entry }: { entry: QueueEntryView }) {
  const [broken, setBroken] = useState(false);
  if (!entry.hasThumbnail || broken) {
    return (
      <div className="qthumb qthumb-none" aria-hidden="true">
        <span className="ticks" />
      </div>
    );
  }
  return (
    <div className="qthumb">
      <img src={queueThumbnailUrl(entry.id)} alt={`Preview of ${entry.fileName}`} loading="lazy" onError={() => setBroken(true)} />
    </div>
  );
}

function Swatches({ entry }: { entry: QueueEntryView }) {
  if (entry.filaments.length === 0) return null;
  return (
    <ul className="swatches" aria-label="Filaments">
      {entry.filaments.map((f, i) => {
        const label = `Filament ${i + 1}, ${f.material ?? 'unknown material'}`;
        return (
          <li
            key={i}
            className={`swatch${f.colorHex ? '' : ' swatch-empty'}`}
            style={f.colorHex ? { background: f.colorHex } : undefined}
            aria-label={label}
            title={label}
          />
        );
      })}
    </ul>
  );
}

/** Runs a row action and keeps its failure (the server's message) next to the row. */
function useRowAction() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  function run(start: (opts: { onError: (e: Error) => void; onSettled: () => void; onSuccess: () => void }) => void) {
    setError(null);
    setBusy(true);
    start({ onError: (e) => setError(e.message), onSettled: () => setBusy(false), onSuccess: () => setError(null) });
  }
  return { error, busy, run };
}

interface Ctx {
  printers: PrinterSummary[];
  snapshots: Map<string, PrinterSnapshot>;
  actions: ReturnType<typeof useQueueActions>;
}

function ApproveDialog({
  entry,
  printers,
  open,
  onOpenChange,
  onApprove,
}: {
  entry: QueueEntryView;
  printers: PrinterSummary[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** `acceptWarnings`: the warnings the dialog showed, which the approval accepts. */
  onApprove: (printerId: string | undefined, acceptWarnings: string[]) => void;
}) {
  const { approveOn } = entry.can;
  const anyPrinter = entry.printer === null;
  const [chosen, setChosen] = useState<string | null>(approveOn.length === 1 ? approveOn[0]! : null);
  const warned = entry.approvalWarnings.length > 0;
  const options = approveOn.map((id) => ({ value: id, label: printers.find((p) => p.id === id)?.name ?? id }));
  const ready = !anyPrinter || chosen !== null;
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog">
          <Dialog.Title className="dialog-title">Approve {entry.fileName}?</Dialog.Title>
          <Dialog.Description className="dialog-text">
            {warned ? 'Approving accepts these warnings for the print:' : 'Choose the printer this approval is for.'}
          </Dialog.Description>
          {warned && (
            <ul className="qwarn">
              {entry.approvalWarnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          {anyPrinter && approveOn.length > 1 && (
            <div className="field dialog-field">
              <label className="field-label" htmlFor={`approve-printer-${entry.id}`}>
                Printer
              </label>
              <RichSelect
                id={`approve-printer-${entry.id}`}
                value={chosen}
                onValueChange={setChosen}
                options={options}
                placeholder="Choose a printer"
              />
            </div>
          )}
          <div className="dialog-acts">
            <Dialog.Close className="btn">Cancel</Dialog.Close>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!ready}
              onClick={() => {
                onOpenChange(false);
                onApprove(anyPrinter ? (chosen ?? undefined) : undefined, entry.approvalWarnings);
              }}
            >
              {warned ? 'Approve with warnings' : 'Approve'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Row({ entry, children, tone }: { entry: QueueEntryView; children: (a: ReturnType<typeof useRowAction>) => ReactNode; tone?: 'attention' }) {
  const action = useRowAction();
  const status = entry.status === 'queued' ? entry.waiting?.message : entry.reason;
  return (
    <article className="qrow" aria-label={entry.fileName}>
      <Thumb entry={entry} />
      <div className="qrow-main">
        <h3 className="qrow-name" title={entry.fileName}>
          {entry.fileName}
          {entry.plate > 1 && <span className="qrow-plate">Plate {entry.plate}</span>}
        </h3>
        <p className="qrow-facts num">
          <span>{formatDuration(entry.estimatedS)}</span>
          <Swatches entry={entry} />
          {entry.user && (
            <span className="avatar avatar-sm" title={entry.user.username} aria-label={`Requested by ${entry.user.username}`}>
              {initials(entry.user.username)}
            </span>
          )}
          <span className="qrow-target">{entry.printer?.name ?? 'Any compatible printer'}</span>
        </p>
        {status && <p className={`qrow-status${tone === 'attention' ? ' qrow-status-bad' : ''}`}>{status}</p>}
        {action.error && <FormError>{action.error}</FormError>}
      </div>
      <div className="qrow-acts">{children(action)}</div>
    </article>
  );
}

function ApprovalRow({ entry, ctx }: { entry: QueueEntryView; ctx: Ctx }) {
  const [asking, setAsking] = useState(false);
  const { approve, reject } = ctx.actions;
  const needsStep = entry.approvalWarnings.length > 0 || (entry.printer === null && entry.can.approveOn.length > 1);
  return (
    <Row entry={entry}>
      {(a) => (
        <>
          {entry.can.reject && (
            <button type="button" className="btn btn-sm btn-ghost" disabled={a.busy} onClick={() => a.run((o) => reject.mutate(entry.id, o))}>
              Decline
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={a.busy}
            onClick={() => {
              if (needsStep) setAsking(true);
              else
                a.run((o) =>
                  approve.mutate(
                    { id: entry.id, acceptWarnings: [], ...(entry.printer === null ? { printerId: entry.can.approveOn[0]! } : {}) },
                    o,
                  ),
                );
            }}
          >
            Approve
          </button>
          {asking && (
            <ApproveDialog
              entry={entry}
              printers={ctx.printers}
              open
              onOpenChange={setAsking}
              onApprove={(printerId, acceptWarnings) =>
                a.run((o) => approve.mutate({ id: entry.id, acceptWarnings, ...(printerId ? { printerId } : {}) }, o))
              }
            />
          )}
        </>
      )}
    </Row>
  );
}

function AttentionRow({ entry, ctx }: { entry: QueueEntryView; ctx: Ctx }) {
  const { retry, remove } = ctx.actions;
  return (
    <Row entry={entry} tone="attention">
      {(a) => (
        <>
          {entry.can.retry && (
            <button type="button" className="btn btn-sm" disabled={a.busy} onClick={() => a.run((o) => retry.mutate(entry.id, o))}>
              Try again
            </button>
          )}
          {entry.can.remove && (
            <button type="button" className="btn btn-sm btn-ghost" disabled={a.busy} onClick={() => a.run((o) => remove.mutate(entry.id, o))}>
              Remove
            </button>
          )}
        </>
      )}
    </Row>
  );
}

function WaitingRow({ entry, position, ctx }: { entry: QueueEntryView; position: number; ctx: Ctx }) {
  const { moveToFront, remove } = ctx.actions;
  const bedPrinter =
    entry.waiting?.code === 'bed' && entry.waiting.printerId
      ? ctx.printers.find((p) => p.id === entry.waiting!.printerId && can(p.grant, 'confirmBedClear'))
      : undefined;
  return (
    <Row entry={entry}>
      {(a) => (
        <>
          <span className="qrow-pos num" aria-label={`Position ${position}`}>
            {position}
          </span>
          {bedPrinter && <BedConfirm printerId={bedPrinter.id} snapshot={ctx.snapshots.get(bedPrinter.id) ?? null} />}
          {entry.can.moveToFront && (
            <button type="button" className="btn btn-sm" disabled={a.busy} onClick={() => a.run((o) => moveToFront.mutate(entry.id, o))}>
              Move to front
            </button>
          )}
          {entry.can.remove && (
            <button type="button" className="btn btn-sm btn-ghost" disabled={a.busy} onClick={() => a.run((o) => remove.mutate(entry.id, o))}>
              Remove
            </button>
          )}
        </>
      )}
    </Row>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="qsection" aria-label={title}>
      <h2 className="qsection-title">{title}</h2>
      <div className="qlist">{children}</div>
    </section>
  );
}

function ListSkeleton() {
  return (
    <div className="qlist" aria-busy="true" aria-label="Loading the queue">
      {[0, 1, 2].map((i) => (
        <div key={i} className="qrow qrow-skel">
          <span className="skeleton qthumb" />
          <div className="qrow-main">
            <span className="skeleton" />
            <span className="skeleton skeleton-short" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The queue's rows: approvals first, then what is stuck, then what waits its turn. With `printerId` only that
 * printer's entries show, plus those that may go to any printer.
 */
export function QueueList({ printerId }: { printerId?: string }) {
  // The shell owns the refetch-on-message callbacks; this only reads the shared socket's state.
  const queue = useQueue();
  const live = useLiveSnapshots();
  const printers = useQuery({ queryKey: queryKeys.printers, queryFn: endpoints.printers });
  const actions = useQueueActions();
  const ctx: Ctx = { printers: printers.data ?? [], snapshots: live.snapshots, actions };

  if (queue.isPending) return <ListSkeleton />;
  if (queue.isError) {
    return (
      <div className="panel panel-pad load-error">
        <FormError>{queue.error.message}</FormError>
        <button type="button" className="btn" onClick={() => void queue.refetch()}>
          Try again
        </button>
      </div>
    );
  }
  const entries = printerId === undefined ? queue.data : queue.data.filter((e) => e.printer === null || e.printer.id === printerId);
  const approvals = entries.filter(needsMyApproval);
  const attention = entries.filter((e) => e.status === 'held' || e.status === 'rejected');
  const waiting = entries.filter((e) => e.status === 'queued' && !needsMyApproval(e));
  if (approvals.length + attention.length + waiting.length === 0) {
    return (
      <EmptyState
        title={printerId === undefined ? 'Nothing in the queue.' : 'Nothing queued for this printer.'}
        action={
          <Link to="/files" className="btn">
            Go to Files
          </Link>
        }
      >
        Pick a file and choose “Add to queue” to line a print up.
      </EmptyState>
    );
  }
  return (
    <>
      {approvals.length > 0 && (
        <Section title="Needs your approval">
          {approvals.map((e) => (
            <ApprovalRow key={e.id} entry={e} ctx={ctx} />
          ))}
        </Section>
      )}
      {attention.length > 0 && (
        <Section title="Needs attention">
          {attention.map((e) => (
            <AttentionRow key={e.id} entry={e} ctx={ctx} />
          ))}
        </Section>
      )}
      {waiting.length > 0 && (
        <Section title="Waiting">
          {waiting.map((e, i) => (
            <WaitingRow key={e.id} entry={e} position={i + 1} ctx={ctx} />
          ))}
        </Section>
      )}
    </>
  );
}

/** Every printer's queue on one page. Not in the main navigation: each printer's page has its own Queue tab. */
export function Queue() {
  const live = useLiveSnapshots();
  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="page-title">Queue</h1>
          <p className="page-lede">What is lined up across every printer. Each printer’s page has its own.</p>
        </div>
      </div>
      <LiveBanner status={live.status} />
      <QueueList />
    </>
  );
}
