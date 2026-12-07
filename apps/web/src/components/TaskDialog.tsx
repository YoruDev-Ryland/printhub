import { useId, useState, type FormEvent } from 'react';
import { Dialog } from 'radix-ui';
import { MAINTENANCE_UNITS, type MaintenanceTaskView, type MaintenanceUnit } from '@printhub/shared';
import { Field, FormError } from './Field';
import { ChevronDownIcon } from './Icons';
import { UNIT_LABEL, useMaintenanceActions } from '../lib/maintenance';

function TaskForm({ printerId, task, onDone }: { printerId: string; task: MaintenanceTaskView | null; onDone: () => void }) {
  const { add, edit } = useMaintenanceActions();
  const save = task ? edit : add;
  const [name, setName] = useState(task?.name ?? '');
  const [every, setEvery] = useState(task ? String(task.every) : '');
  const [unit, setUnit] = useState<MaintenanceUnit>(task?.unit ?? 'hours');
  const everyId = useId();

  function submit(e: FormEvent) {
    e.preventDefault();
    if (save.isPending) return;
    // The server checks the name and the interval; its message shows here.
    const body = { name, unit, every: every.trim() === '' ? 0 : Number(every) };
    if (task) edit.mutate({ id: task.id, ...body }, { onSuccess: onDone });
    else add.mutate({ printerId, ...body }, { onSuccess: onDone });
  }

  return (
    <form className="form dialog-body" onSubmit={submit} noValidate>
      <Field label="Task" value={name} autoComplete="off" placeholder="Clean the nozzle" onChange={(e) => setName(e.target.value)} />
      <div className="field">
        <label className="field-label" htmlFor={everyId}>
          Every
        </label>
        <div className="mt-every">
          <input
            id={everyId}
            className="input num"
            type="number"
            inputMode="numeric"
            min={1}
            step={1}
            value={every}
            onChange={(e) => setEvery(e.target.value)}
          />
          <span className="select-wrap select-grow">
            <select className="select select-field" aria-label="Unit" value={unit} onChange={(e) => setUnit(e.target.value as MaintenanceUnit)}>
              {MAINTENANCE_UNITS.map((u) => (
                <option key={u} value={u}>
                  {UNIT_LABEL[u]}
                </option>
              ))}
            </select>
            <ChevronDownIcon size={14} />
          </span>
        </div>
      </div>
      {save.isError && <FormError>{save.error.message}</FormError>}
      <div className="dialog-acts">
        <Dialog.Close className="btn" type="button">
          Cancel
        </Dialog.Close>
        <button type="submit" className="btn btn-primary" disabled={save.isPending} aria-busy={save.isPending}>
          {task ? 'Save' : 'Add task'}
        </button>
      </div>
    </form>
  );
}

/** Add a maintenance task to a printer, or change one (`task`). Closing throws away what was typed. */
export function TaskDialog({
  open,
  onOpenChange,
  printerId,
  task = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  printerId: string;
  task?: MaintenanceTaskView | null;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog" aria-describedby={undefined}>
          <Dialog.Title className="dialog-title">{task ? 'Edit task' : 'Add task'}</Dialog.Title>
          <TaskForm printerId={printerId} task={task} onDone={() => onOpenChange(false)} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
