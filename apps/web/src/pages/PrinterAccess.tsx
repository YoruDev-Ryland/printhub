import { useId, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PrinterAccessEntry, Role } from '@printhub/shared';
import { initials } from '../lib/people';
import { EmptyState } from '../components/EmptyState';
import { FormError } from '../components/Field';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ChevronDownIcon } from '../components/Icons';
import { ApiError, endpoints } from '../lib/api';
import { queryKeys, useCurrentUser } from '../lib/session';
import { usePrinter } from './PrinterDetail';

const ROLES: { value: Role; label: string }[] = [
  { value: 'viewer', label: 'Viewer' },
  { value: 'operator', label: 'Operator' },
  { value: 'owner', label: 'Owner' },
];
const ROLE_LABEL: Record<Role, string> = { viewer: 'Viewer', operator: 'Operator', owner: 'Owner' };

type Grant = { role: Role | null; estop: boolean };

function RoleSelect({
  value,
  onChange,
  label,
  disabled,
}: {
  value: Role;
  onChange: (r: Role) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <span className="select-wrap">
      <select
        className="select"
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as Role)}
      >
        {ROLES.map((r) => (
          <option key={r.value} value={r.value}>
            {r.label}
          </option>
        ))}
      </select>
      <ChevronDownIcon size={14} />
    </span>
  );
}

function GrantRow({
  printerId,
  printerName,
  entry,
  isMe,
  onError,
}: {
  printerId: string;
  printerName: string;
  entry: PrinterAccessEntry;
  isMe: boolean;
  onError: (m: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const [confirmRemove, setConfirmRemove] = useState(false);
  // Giving up your own ownership loses this page: ask first.
  const [selfDemotion, setSelfDemotion] = useState<Grant | null>(null);
  const save = useMutation({
    mutationFn: (g: Grant) => endpoints.setAccess(printerId, entry.userId, g),
    onMutate: () => onError(null),
    // Keep the row busy until the list has been re-read: the server is the source of truth.
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.access(printerId) });
      // Your own grant drives the tabs and what the printer page offers.
      if (isMe) await queryClient.invalidateQueries({ queryKey: queryKeys.printers, exact: true });
    },
    onError: (e) => onError(e.message),
  });
  // While saving, show what was asked for; afterwards, whatever the server says.
  const shown: Grant = save.isPending && save.variables ? save.variables : entry;
  const role = shown.role ?? entry.role ?? 'viewer';
  const isOwner = role === 'owner';
  const name = entry.username;

  function changeRole(r: Role) {
    const next = { role: r, estop: shown.estop };
    if (isMe && entry.role === 'owner' && r !== 'owner') setSelfDemotion(next);
    else save.mutate(next);
  }

  return (
    <tr aria-busy={save.isPending || undefined}>
      <td>
        <div className="person">
          <span className="avatar avatar-sm" aria-hidden="true">
            {initials(name)}
          </span>
          <span className="person-name">{name}</span>
          {isMe && <span className="person-you">you</span>}
        </div>
      </td>
      <td>
        <RoleSelect label={`Role for ${name}`} value={role} disabled={save.isPending} onChange={changeRole} />
      </td>
      <td>
        <label className="check check-inline" title={isOwner ? 'Owners can always use emergency stop' : undefined}>
          <input
            type="checkbox"
            aria-label={`E-stop for ${name}`}
            checked={isOwner || shown.estop}
            disabled={isOwner || save.isPending}
            onChange={(e) => save.mutate({ role, estop: e.target.checked })}
          />
          <span className="check-text" aria-hidden="true">
            {isOwner ? 'Always' : 'E-stop'}
          </span>
        </label>
      </td>
      <td className="col-act">
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => setConfirmRemove(true)}
          disabled={save.isPending}
          aria-label={`Remove ${name}`}
        >
          Remove
        </button>
        <ConfirmDialog
          open={confirmRemove}
          onOpenChange={setConfirmRemove}
          title={isMe ? `Remove your own access to ${printerName}?` : `Remove ${name}’s access to ${printerName}?`}
          description={
            isMe
              ? 'You will no longer see or use this printer. Another owner can add you again.'
              : `${name} will no longer see or use this printer. You can add them again later.`
          }
          confirmLabel={isMe ? 'Remove my access' : 'Remove access'}
          onConfirm={() => save.mutate({ role: null, estop: false })}
        />
        <ConfirmDialog
          open={selfDemotion !== null}
          onOpenChange={(o) => !o && setSelfDemotion(null)}
          title={`Stop being an owner of ${printerName}?`}
          description={`You become ${selfDemotion?.role ? ROLE_LABEL[selfDemotion.role].toLowerCase() : 'a viewer'} and can no longer change its settings or who uses it. Another owner can make you an owner again.`}
          confirmLabel="Change my role"
          onConfirm={() => {
            if (selfDemotion) save.mutate(selfDemotion);
            setSelfDemotion(null);
          }}
        />
      </td>
    </tr>
  );
}

/** Owners pick from the user directory: enabled accounts that have no grant on this printer yet. */
function AddPerson({ printerId, grants }: { printerId: string; grants: PrinterAccessEntry[] }) {
  const queryClient = useQueryClient();
  const id = useId();
  const directory = useQuery({ queryKey: queryKeys.directory, queryFn: endpoints.directory });
  const [userId, setUserId] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [estop, setEstop] = useState(false);
  const add = useMutation({
    mutationFn: () => endpoints.setAccess(printerId, userId, { role, estop }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.access(printerId) });
      setUserId('');
      setRole('viewer');
      setEstop(false);
    },
  });
  const granted = new Set(grants.map((g) => g.userId));
  const candidates = directory.data?.filter((u) => !granted.has(u.id)) ?? [];

  function submit(e: FormEvent) {
    e.preventDefault();
    if (userId && !add.isPending) add.mutate();
  }

  if (directory.isPending) return null;
  if (directory.isError) {
    return (
      <div className="panel-foot">
        <FormError>{directory.error.message}</FormError>
      </div>
    );
  }
  if (candidates.length === 0) {
    return <p className="panel-foot">Everyone with an account already has access. A site admin can invite more people.</p>;
  }
  return (
    <form className="add-person panel-foot" onSubmit={submit}>
      <label className="field-label" htmlFor={id}>
        Add a person
      </label>
      <span className="select-wrap select-grow">
        <select id={id} className="select" value={userId} onChange={(e) => setUserId(e.target.value)}>
          <option value="">Choose someone…</option>
          {candidates.map((u) => (
            <option key={u.id} value={u.id}>
              {u.username}
            </option>
          ))}
        </select>
        <ChevronDownIcon size={14} />
      </span>
      <RoleSelect label="Role for the new person" value={role} onChange={setRole} />
      <label className="check check-inline" title={role === 'owner' ? 'Owners can always use emergency stop' : undefined}>
        <input
          type="checkbox"
          aria-label="E-stop for the new person"
          checked={role === 'owner' || estop}
          disabled={role === 'owner'}
          onChange={(e) => setEstop(e.target.checked)}
        />
        <span className="check-text" aria-hidden="true">
          E-stop
        </span>
      </label>
      <button type="submit" className="btn" disabled={!userId || add.isPending} aria-busy={add.isPending}>
        {add.isPending ? 'Adding…' : 'Add'}
      </button>
      {add.isError && <FormError>{add.error.message}</FormError>}
    </form>
  );
}

/** The Access tab of a printer page: who can use it, their roles and e-stop rights. */
export function PrinterAccess() {
  const { printer } = usePrinter();
  const id = printer.id;
  const name = printer.name;
  const me = useCurrentUser();
  const access = useQuery({ queryKey: queryKeys.access(id), queryFn: () => endpoints.access(id), retry: false });
  const [error, setError] = useState<string | null>(null);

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
      <section className="panel access-panel" aria-label="Access">
        {access.isPending && (
          <div className="panel-pad skeleton-stack" aria-busy="true" aria-label="Loading access">
            <span className="skeleton" />
            <span className="skeleton" />
          </div>
        )}
        {access.isError && (
          <div className="panel-pad load-error">
            <FormError>{access.error.message}</FormError>
            <button type="button" className="btn" onClick={() => void access.refetch()}>
              Try again
            </button>
          </div>
        )}
        {access.data && (
          <>
            {error && (
              <div className="panel-pad panel-pad-tight">
                <FormError>{error}</FormError>
              </div>
            )}
            <table className="dtable">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Role</th>
                  <th scope="col">Emergency stop</th>
                  <th scope="col" className="col-act">
                    <span className="sr-only">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {access.data.map((entry) => (
                  <GrantRow
                    key={entry.userId}
                    printerId={id}
                    printerName={name}
                    entry={entry}
                    isMe={entry.userId === me.id}
                    onError={setError}
                  />
                ))}
              </tbody>
            </table>
            <AddPerson printerId={id} grants={access.data} />
          </>
        )}
      </section>
    </>
  );
}
