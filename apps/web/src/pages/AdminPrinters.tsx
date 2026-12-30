import { useState } from 'react';
import { Link } from 'react-router';
import { Dialog } from 'radix-ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AdminPrinterSummary, Role } from '@printhub/shared';
import { AccessPanel } from '../components/AccessPanel';
import { AddPrinterDialog } from '../components/AddPrinterDialog';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { FormError } from '../components/Field';
import { endpoints } from '../lib/api';
import { driverLabel } from '../lib/fleet';
import { queryKeys, useCurrentUser } from '../lib/session';
import { printerPath } from './PrinterDetail';

const ROLE_LABEL: Record<Role, string> = { viewer: 'Viewer', operator: 'Operator', owner: 'Owner' };

function PrinterAdminRow({ printer, onError }: { printer: AdminPrinterSummary; onError: (m: string | null) => void }) {
  const me = useCurrentUser();
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [access, setAccess] = useState(false);
  const takeOver = useMutation({
    // A site admin may always make themselves an owner. The server records it as an override.
    mutationFn: () => endpoints.setAccess(printer.id, me.id, { role: 'owner', estop: false }),
    onMutate: () => onError(null),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.adminPrinters }),
        queryClient.invalidateQueries({ queryKey: queryKeys.printers }),
      ]),
    onError: (e) => onError(e.message),
  });

  return (
    <tr aria-busy={takeOver.isPending || undefined}>
      <td>
        {printer.myRole ? (
          <Link to={printerPath(printer.id)} className="row-link person-name">
            {printer.name}
          </Link>
        ) : (
          <span className="person-name">{printer.name}</span>
        )}
      </td>
      <td className="col-meta">{driverLabel(printer.driver)}</td>
      <td>{printer.agent ? printer.agent.name : <span className="cell-quiet">This server</span>}</td>
      <td>
        {printer.owners.length > 0 ? (
          <div className="pills">
            {printer.owners.map((o) => (
              <span key={o.id} className="pill">
                {o.username}
              </span>
            ))}
          </div>
        ) : (
          <span className="pill pill-fault">No owner</span>
        )}
      </td>
      <td>
        {printer.myRole ? (
          <span className={`role-pill${printer.myRole === 'owner' ? ' role-pill-owner' : ''}`}>{ROLE_LABEL[printer.myRole]}</span>
        ) : (
          <span className="cell-note">None</span>
        )}
      </td>
      <td className="col-act">
        <div className="row-acts">
          <button type="button" className="btn btn-sm" aria-label={`Who can use ${printer.name}`} onClick={() => setAccess(true)}>
            Access
          </button>
          {printer.myRole !== 'owner' && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={takeOver.isPending}
              aria-label={`Make me owner of ${printer.name}`}
              onClick={() => setConfirm(true)}
            >
              Make me owner
            </button>
          )}
        </div>
        <Dialog.Root open={access} onOpenChange={setAccess}>
          <Dialog.Portal>
            <Dialog.Overlay className="dialog-overlay" />
            <Dialog.Content className="dialog dialog-access">
              <Dialog.Title className="dialog-title">Who can use {printer.name}</Dialog.Title>
              <Dialog.Description className="dialog-text">
                Viewers watch. Operators can also print. Owners control the printer and this list. Changes you make to a
                printer you don’t own are recorded in the audit log.
              </Dialog.Description>
              <div className="dialog-body">
                <AccessPanel printerId={printer.id} printerName={printer.name} />
              </div>
              <div className="dialog-acts">
                <Dialog.Close className="btn">Done</Dialog.Close>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
        <ConfirmDialog
          open={confirm}
          onOpenChange={setConfirm}
          tone="primary"
          title={`Make yourself an owner of ${printer.name}?`}
          description="Owners control the printer and its settings. This is recorded in the audit log with your name."
          confirmLabel="Make me owner"
          onConfirm={() => takeOver.mutate()}
        />
      </td>
    </tr>
  );
}

/** /settings/printers: every printer on this hub, for site admins, whatever their own grants. */
export function AdminPrinters() {
  const printers = useQuery({ queryKey: queryKeys.adminPrinters, queryFn: endpoints.adminPrinters });
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <>
      <div className="tab-head tab-head-row">
        <div>
          <h2 className="tab-title">All printers</h2>
          <p className="page-lede">
            Every printer on this hub, and who can use each one. To see or use one yourself, give yourself a role on it.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
          Add printer
        </button>
      </div>
      <section className="panel" aria-label="All printers">
        {printers.isPending && (
          <div className="panel-pad skeleton-stack" aria-busy="true" aria-label="Loading printers">
            <span className="skeleton" />
            <span className="skeleton" />
            <span className="skeleton skeleton-short" />
          </div>
        )}
        {printers.isError && (
          <div className="panel-pad load-error">
            <FormError>{printers.error.message}</FormError>
            <button type="button" className="btn" onClick={() => void printers.refetch()}>
              Try again
            </button>
          </div>
        )}
        {printers.data && printers.data.length === 0 && (
          <EmptyState title="No printers yet">Add one to start watching it here.</EmptyState>
        )}
        {printers.data && printers.data.length > 0 && (
          <>
            {error && (
              <div className="panel-pad panel-pad-tight">
                <FormError>{error}</FormError>
              </div>
            )}
            <table className="dtable">
              <thead>
                <tr>
                  <th scope="col">Printer</th>
                  <th scope="col" className="col-meta">
                    Kind
                  </th>
                  <th scope="col">Connected through</th>
                  <th scope="col">Owners</th>
                  <th scope="col">Your role</th>
                  <th scope="col" className="col-act">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {printers.data.map((p) => (
                  <PrinterAdminRow key={p.id} printer={p} onError={setError} />
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>
      <AddPrinterDialog open={adding} onOpenChange={setAdding} />
    </>
  );
}
