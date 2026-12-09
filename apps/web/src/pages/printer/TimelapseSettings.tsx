import { useId } from 'react';
import { Switch } from 'radix-ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PrinterConfigView } from '@printhub/shared';
import { FormError } from '../../components/Field';
import { endpoints } from '../../lib/api';
import { queryKeys } from '../../lib/session';

/**
 * Whether this printer records a timelapse of its prints (owners). It saves on its own, apart from the connection
 * settings. A printer known to have no camera has nothing to record, so its switch is locked off, unless it is still on from
 * before (then it can be turned off). While the camera is unknown (offline, no snapshot yet) the switch stays usable.
 */
export function TimelapseSettings({ printerId, view, hasCamera }: { printerId: string; view: PrinterConfigView; hasCamera: boolean | null }) {
  const queryClient = useQueryClient();
  const id = useId();
  const save = useMutation({
    mutationFn: (timelapse: boolean) => endpoints.updatePrinter(printerId, { timelapse }),
    onSuccess: (_r, timelapse) => {
      // The connection form edits a copy of this view and must not reset mid-edit, so the cache is patched, not refetched.
      queryClient.setQueryData<PrinterConfigView>(queryKeys.printerConfig(printerId), (v) => (v ? { ...v, timelapse } : v));
      // The start dialog reads the setting from the printer list.
      void queryClient.invalidateQueries({ queryKey: queryKeys.printers });
    },
  });
  const on = save.isPending ? save.variables : view.timelapse;
  const locked = hasCamera === false && !on;
  return (
    <section className="panel panel-pad settings-section" aria-labelledby="set-timelapse">
      <h3 className="panel-title" id="set-timelapse">
        Timelapses
      </h3>
      <div className="set-switch-row">
        <label htmlFor={id} className="field-label">
          Record a timelapse of every print
        </label>
        <Switch.Root
          id={id}
          className="pd-switch"
          checked={on}
          disabled={locked || save.isPending}
          onCheckedChange={(next) => save.mutate(next)}
          aria-describedby={`${id}-hint`}
        >
          <Switch.Thumb className="pd-switch-thumb" />
        </Switch.Root>
        <p className="field-hint" id={`${id}-hint`}>
          {locked
            ? 'This printer has no camera.'
            : 'Takes a camera picture every few seconds and makes a video when the print ends.'}
        </p>
      </div>
      {save.isError && <FormError>{save.error.message}</FormError>}
    </section>
  );
}
