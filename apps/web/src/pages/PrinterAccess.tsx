import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { AccessPanel } from '../components/AccessPanel';
import { EmptyState } from '../components/EmptyState';
import { ApiError, endpoints } from '../lib/api';
import { queryKeys } from '../lib/session';
import { usePrinter } from './PrinterDetail';

/** The Access tab of a printer page: who can use it, their roles and e-stop rights. */
export function PrinterAccess() {
  const { printer } = usePrinter();
  const id = printer.id;
  const name = printer.name;
  const access = useQuery({ queryKey: queryKeys.access(id), queryFn: () => endpoints.access(id), retry: false });

  if (access.isError && access.error instanceof ApiError && (access.error.status === 403 || access.error.status === 404)) {
    const forbidden = access.error.status === 403;
    return (
      <EmptyState
        title={forbidden ? 'Only owners can change who uses this printer' : 'Printer not found'}
        action={
          <Link to={`/printers/${encodeURIComponent(id)}`} className="btn">
            Back to {name}
          </Link>
        }
      >
        {forbidden
          ? 'Ask one of its owners if your access should change.'
          : 'It may have been removed, or it hasn’t been shared with you.'}
      </EmptyState>
    );
  }

  return (
    <>
      <div className="tab-head">
        <h2 className="tab-title">Who can use this printer</h2>
        <p className="page-lede">
          Viewers watch status. Operators can also print and confirm the bed is clear. Owners can also control the
          printer, cancel any job and change this list. E-stop can be given to anyone; owners always have it.
        </p>
      </div>
      <AccessPanel printerId={id} printerName={name} />
    </>
  );
}
