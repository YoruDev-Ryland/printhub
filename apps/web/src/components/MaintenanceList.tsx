import { useState } from 'react';
import { Link } from 'react-router';
import { DropdownMenu } from 'radix-ui';
import type { UseQueryResult } from '@tanstack/react-query';
import type { MaintenanceTaskView } from '@printhub/shared';
import { ConfirmDialog } from './ConfirmDialog';
import { EmptyState } from './EmptyState';
import { FormError } from './Field';
import { MoreIcon } from './Icons';
import { TaskDialog } from './TaskDialog';
import type { ApiError } from '../lib/api';
import { STATE_LABEL, STATE_TONE, lastDoneLine, progressLine, useMaintenanceActions } from '../lib/maintenance';

/** The state as a dot and a word: the word is always there, the colour only repeats it. */
export function TaskState({ task }: { task: MaintenanceTaskView }) {
  return (
    <span className={`state state-${STATE_TONE[task.state]} mrow-state`}>
      <span className="dot" aria-hidden="true" />
      {STATE_LABEL[task.state]}
    </span>
  );
}

/** How far through its interval the task is, capped at full. The progress line says the same in words. */
export function TaskBar({ task }: { task: MaintenanceTaskView }) {
  const pct = Math.min(100, Math.max(0, task.ratio * 100));
  return (
    <span className={`layerbar mbar mbar-${STATE_TONE[task.state]}`} aria-hidden="true">
      <i style={{ width: `${pct}%` }} />
    </span>
  );
}

function RowActions({ task }: { task: MaintenanceTaskView }) {
  const { markDone, remove } = useMaintenanceActions();
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const error = markDone.error ?? (confirm ? null : remove.error);
  return (
    <div className="mrow-acts">
      <div className="mrow-btns">
        <button
          type="button"
          className="btn btn-sm"
          disabled={markDone.isPending}
          aria-busy={markDone.isPending}
          onClick={() => markDone.mutate(task.id)}
        >
          Mark done
        </button>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger className="icon-btn" aria-label={`More actions for ${task.name}`}>
            <MoreIcon />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="menu" align="end" sideOffset={6}>
              <DropdownMenu.Item className="menu-item" onSelect={() => setEditing(true)}>
                Edit
              </DropdownMenu.Item>
              <DropdownMenu.Item className="menu-item menu-item-danger" onSelect={() => setConfirm(true)}>
                Delete
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      {error && <p className="mrow-error">{error.message}</p>}
      <TaskDialog open={editing} onOpenChange={setEditing} printerId={task.printerId} task={task} />
      <ConfirmDialog
        open={confirm}
        onOpenChange={(o) => {
          setConfirm(o);
          if (o) remove.reset();
        }}
        title="Delete this task?"
        description="Its reminders stop. This can’t be undone."
        confirmLabel="Delete"
        onConfirm={() => remove.mutate(task.id)}
      />
    </div>
  );
}

function Row({ task, showPrinter }: { task: MaintenanceTaskView; showPrinter: boolean }) {
  return (
    <li className={`mrow mrow-${task.state}`} aria-label={showPrinter ? `${task.name}, ${task.printerName}` : task.name}>
      <div className="mrow-main">
        <span className="mrow-name">{task.name}</span>
        <span className="mrow-sub">
          {showPrinter && (
            <Link to={`/printers/${encodeURIComponent(task.printerId)}/maintenance`} className="mrow-printer">
              {task.printerName}
            </Link>
          )}
          <span>{lastDoneLine(task)}</span>
        </span>
      </div>
      <div className="mrow-progress">
        <TaskBar task={task} />
        <span className="mrow-used num">{progressLine(task)}</span>
      </div>
      <TaskState task={task} />
      {task.canManage ? <RowActions task={task} /> : <span className="mrow-acts" />}
    </li>
  );
}

function ListSkeleton() {
  return (
    <ul className="mlist" aria-busy="true" aria-label="Loading maintenance tasks">
      {[0, 1, 2].map((i) => (
        <li key={i} className="mrow">
          <div className="mrow-main">
            <span className="skeleton" />
            <span className="skeleton skeleton-short" />
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * Maintenance tasks, most urgent first, as the server orders them. `showPrinter` adds each task's printer (the page
 * across printers); `empty` is what an empty list says.
 */
export function MaintenanceList({
  tasks,
  showPrinter = false,
  empty,
}: {
  tasks: UseQueryResult<MaintenanceTaskView[], ApiError>;
  showPrinter?: boolean;
  empty: string;
}) {
  if (tasks.isPending) return <ListSkeleton />;
  if (tasks.isError && !tasks.data) {
    return (
      <div className="panel panel-pad load-error">
        <FormError>{tasks.error.message}</FormError>
        <button type="button" className="btn" onClick={() => void tasks.refetch()}>
          Try again
        </button>
      </div>
    );
  }
  if (tasks.data!.length === 0) return <EmptyState title={empty} />;
  return (
    <>
      <ul className="mlist">
        {tasks.data!.map((t) => (
          <Row key={t.id} task={t} showPrinter={showPrinter} />
        ))}
      </ul>
      {tasks.isError && (
        <div className="hlist-more hlist-more-error">
          <FormError>{tasks.error.message}</FormError>
          <button type="button" className="btn" onClick={() => void tasks.refetch()}>
            Try again
          </button>
        </div>
      )}
    </>
  );
}
