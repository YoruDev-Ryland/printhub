import { useId } from 'react';
import { Switch } from 'radix-ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PrinterConfigView } from '@printhub/shared';
import { FormError } from '../../components/Field';
import { endpoints } from '../../lib/api';
import { queryKeys } from '../../lib/session';

/** Whether operators' prints wait for an owner's approval (owners). It saves on its own, apart from the connection settings. */
export function ApprovalSettings({ printerId, view }: { printerId: string; view: PrinterConfigView }) {
  const queryClient = useQueryClient();
  const id = useId();
  const save = useMutation({
    mutationFn: (requireApproval: boolean) => endpoints.updatePrinter(printerId, { requireApproval }),
    onSuccess: (_r, requireApproval) => {
      // The connection form edits a copy of this view and must not reset mid-edit, so the cache is patched, not refetched.
      queryClient.setQueryData<PrinterConfigView>(queryKeys.printerConfig(printerId), (v) => (v ? { ...v, requireApproval } : v));
      void queryClient.invalidateQueries({ queryKey: queryKeys.printers });
    },
  });
  const on = save.isPending ? save.variables : view.requireApproval;
  return (
    <section className="panel panel-pad settings-section" aria-labelledby="set-approval">
      <h3 className="panel-title" id="set-approval">
        Approvals
      </h3>
      <div className="set-switch-row">
        <label htmlFor={id} className="field-label">
          Operators’ prints need my approval
        </label>
        <Switch.Root id={id} className="pd-switch" checked={on} disabled={save.isPending} onCheckedChange={(next) => save.mutate(next)} aria-describedby={`${id}-hint`}>
          <Switch.Thumb className="pd-switch-thumb" />
        </Switch.Root>
        <p className="field-hint" id={`${id}-hint`}>
          When on, prints from operators wait in the queue until an owner approves them.
        </p>
      </div>
      {save.isError && <FormError>{save.error.message}</FormError>}
    </section>
  );
}
