import { useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UserSummary } from '@printhub/shared';
import { initials } from '../lib/people';
import { EmptyState, PageHead } from '../components/EmptyState';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { FormError } from '../components/Field';
import { CheckIcon, CopyIcon } from '../components/Icons';
import { endpoints } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { queryKeys, useCurrentUser } from '../lib/session';

const dateFmt = (iso: string, withTime = false) =>
  new Date(iso).toLocaleString(undefined, withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' });

function InvitePanel() {
  const [makeAdmin, setMakeAdmin] = useState(false);
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const linkRef = useRef<HTMLInputElement>(null);
  const linkId = useId();
  const invite = useMutation({
    mutationFn: (admin: boolean) => endpoints.createInvite(admin),
    onMutate: () => setCopied(null),
  });

  // Built from the browser's origin so it is right behind any TLS-terminating proxy.
  const link = invite.data ? `${window.location.origin}${invite.data.path}` : null;

  async function copy() {
    if (!link) return;
    setCopied((await copyText(link, { input: linkRef.current })) ? 'yes' : 'failed');
  }

  return (
    <section className="panel panel-pad invite" aria-labelledby={`${linkId}-title`}>
      <h2 className="panel-title" id={`${linkId}-title`}>
        Invite someone
      </h2>
      <p className="panel-text">
        Create a one-time link. Whoever opens it picks their own username and password. They start with no printer
        access until an owner adds them.
      </p>
      <label className="check">
        <input type="checkbox" checked={makeAdmin} onChange={(e) => setMakeAdmin(e.target.checked)} />
        <span>Make them a site admin</span>
      </label>
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => invite.mutate(makeAdmin)}
        disabled={invite.isPending}
        aria-busy={invite.isPending}
      >
        {invite.isPending ? 'Creating link…' : invite.data ? 'Create another link' : 'Create invite link'}
      </button>
      {invite.isError && <FormError>{invite.error.message}</FormError>}
      {invite.data && !invite.isPending && (
        <div className="invite-result">
          <label className="field-label" htmlFor={linkId}>
            {invite.variables ? 'Invite link for a new site admin' : 'Invite link'}
          </label>
          <div className="copy-row">
            <input
              id={linkId}
              ref={linkRef}
              className="input mono"
              readOnly
              value={link ?? ''}
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="btn" onClick={() => void copy()}>
              {copied === 'yes' ? <CheckIcon /> : <CopyIcon />}
              {copied === 'yes' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="field-hint" aria-live="polite">
            {copied === 'failed'
              ? 'Couldn’t copy automatically. Select the link and copy it.'
              : `Works once, until ${dateFmt(invite.data.expiresAt, true)}. Send it privately.`}
          </p>
        </div>
      )}
    </section>
  );
}

function UserRow({ user, isMe, isLastAdmin, onError }: { user: UserSummary; isMe: boolean; isLastAdmin: boolean; onError: (m: string | null) => void }) {
  const queryClient = useQueryClient();
  const [confirmDisable, setConfirmDisable] = useState(false);
  const update = useMutation({
    mutationFn: (patch: { isAdmin?: boolean; disabled?: boolean }) => endpoints.updateUser(user.id, patch),
    onMutate: () => onError(null),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.users });
      // Disabling someone removes them from the directory owners pick from.
      await queryClient.invalidateQueries({ queryKey: queryKeys.directory });
    },
    onError: (e) => onError(e.message),
  });

  // Your own row offers nothing: demoting or disabling yourself is a job for another admin.
  let actions = null;
  if (!isMe) {
    actions = (
      <div className="row-acts">
        {user.isAdmin && !isLastAdmin && (
          <button type="button" className="btn btn-sm" onClick={() => update.mutate({ isAdmin: false })} disabled={update.isPending}>
            Remove admin
          </button>
        )}
        {!user.isAdmin && (
          <button type="button" className="btn btn-sm" onClick={() => update.mutate({ isAdmin: true })} disabled={update.isPending}>
            Make admin
          </button>
        )}
        {user.disabled ? (
          <button
            type="button"
            className="btn btn-sm"
            aria-label={`Enable ${user.username}`}
            onClick={() => update.mutate({ disabled: false })}
            disabled={update.isPending}
          >
            Enable
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            aria-label={`Disable ${user.username}`}
            onClick={() => setConfirmDisable(true)}
            disabled={update.isPending}
          >
            Disable
          </button>
        )}
      </div>
    );
  }

  return (
    <tr aria-busy={update.isPending || undefined}>
      <td>
        <div className="person">
          <span className="avatar avatar-sm" aria-hidden="true">
            {initials(user.username)}
          </span>
          <span className="person-name">{user.username}</span>
          {isMe && <span className="person-you">you</span>}
        </div>
      </td>
      <td>
        <div className="pills">
          {user.isAdmin ? <span className="pill pill-strong">Site admin</span> : <span className="pill">Member</span>}
          {user.disabled && <span className="pill pill-fault">Disabled</span>}
        </div>
      </td>
      <td className="col-joined num">{dateFmt(user.createdAt)}</td>
      <td className="col-act">
        {actions ??
          (isLastAdmin ? (
            <span className="cell-note" title="Printhub needs at least one site admin">
              Only admin
            </span>
          ) : null)}
        <ConfirmDialog
          open={confirmDisable}
          onOpenChange={setConfirmDisable}
          title={`Disable ${user.username}?`}
          description={`${user.username} is signed out everywhere and can’t sign in until you enable the account again. Their printer access is kept.`}
          confirmLabel="Disable account"
          onConfirm={() => update.mutate({ disabled: true })}
        />
      </td>
    </tr>
  );
}

function PeopleAdmin() {
  const me = useCurrentUser();
  const users = useQuery({ queryKey: queryKeys.users, queryFn: endpoints.users });
  const [error, setError] = useState<string | null>(null);
  const activeAdmins = users.data?.filter((u) => u.isAdmin && !u.disabled).length ?? 0;

  return (
    <>
      <PageHead title="People & access">
        Invite people and choose who helps run Printhub. Who can use each printer is set by its owners, from the
        printer’s menu on the Printers page.
      </PageHead>
      <div className="people-grid">
        <section className="panel" aria-label="People">
          {users.isPending && (
            <div className="panel-pad skeleton-stack" aria-busy="true" aria-label="Loading people">
              <span className="skeleton" />
              <span className="skeleton" />
              <span className="skeleton skeleton-short" />
            </div>
          )}
          {users.isError && (
            <div className="panel-pad load-error">
              <FormError>{users.error.message}</FormError>
              <button type="button" className="btn" onClick={() => void users.refetch()}>
                Try again
              </button>
            </div>
          )}
          {users.data && (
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
                    <th scope="col">Site role</th>
                    <th scope="col" className="col-joined">
                      Joined
                    </th>
                    <th scope="col" className="col-act">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {users.data.map((u) => (
                    <UserRow
                      key={u.id}
                      user={u}
                      isMe={u.id === me.id}
                      isLastAdmin={u.isAdmin && !u.disabled && activeAdmins <= 1}
                      onError={setError}
                    />
                  ))}
                </tbody>
              </table>
            </>
          )}
        </section>
        <InvitePanel />
      </div>
    </>
  );
}

export function People() {
  const me = useCurrentUser();
  if (!me.isAdmin) {
    return (
      <>
        <PageHead title="People & access" />
        <EmptyState title="Only site admins can manage people">Ask a site admin if you need access to a printer.</EmptyState>
      </>
    );
  }
  return <PeopleAdmin />;
}
