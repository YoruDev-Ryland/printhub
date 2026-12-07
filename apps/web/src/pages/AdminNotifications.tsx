import { useState, type FormEvent } from 'react';
import { NOTIFY_KINDS, type NotifyKind } from '@printhub/shared';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Field, FormError } from '../components/Field';
import { useAdminDiscordActions, useAdminNotifications, type AdminDiscordActions } from '../lib/notifications';

const KIND_LABELS: Record<NotifyKind, string> = {
  finished: 'Finished prints',
  failed: 'Failed prints',
  attention: 'Pauses and errors',
  bed: 'Beds to clear',
  approval: 'Approval requests',
  maintenance: 'Maintenance due',
};

/** `saved` lives in the page: saving changes the stored values, which restarts this section under a new key. */
function DiscordSection({
  configured,
  kinds: stored,
  actions,
  saved,
  setSaved,
}: {
  configured: boolean;
  kinds: NotifyKind[];
  actions: AdminDiscordActions;
  saved: boolean;
  setSaved: (saved: boolean) => void;
}) {
  const [url, setUrl] = useState('');
  const [kinds, setKinds] = useState<NotifyKind[]>(stored);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const { save, test } = actions;

  const kindsChanged = NOTIFY_KINDS.some((k) => kinds.includes(k) !== stored.includes(k));
  const dirty = url.trim() !== '' || kindsChanged;
  const busy = save.isPending;
  const error = save.error ?? test.error;

  function toggle(kind: NotifyKind, on: boolean) {
    // Kept in the order the list is shown in, whatever order they were ticked in.
    setKinds(NOTIFY_KINDS.filter((k) => (k === kind ? on : kinds.includes(k))));
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!dirty || busy) return;
    setSaved(false);
    test.reset();
    save.mutate(url.trim() !== '' ? { url: url.trim(), kinds } : { kinds }, {
      onSuccess: () => {
        setUrl('');
        setSaved(true);
      },
    });
  }

  return (
    <form className="panel panel-pad settings-section" aria-labelledby="admin-discord" onSubmit={submit} noValidate>
      <div>
        <h2 className="panel-title" id="admin-discord">
          Discord
        </h2>
        <p className="panel-text">Post to a Discord channel. Each printer’s owner chooses whether their printer posts here.</p>
      </div>
      <Field
        label="Webhook URL"
        type="password"
        value={url}
        disabled={busy}
        autoComplete="new-password"
        spellCheck={false}
        placeholder={configured ? 'Saved — paste a new URL to replace' : undefined}
        onChange={(e) => setUrl(e.target.value)}
      />
      <fieldset className="field owner-pick">
        <legend className="field-label">Post about</legend>
        <div className="owner-list">
          {NOTIFY_KINDS.map((k) => (
            <label key={k} className="check">
              <input type="checkbox" checked={kinds.includes(k)} disabled={busy} onChange={(e) => toggle(k, e.target.checked)} />
              <span>{KIND_LABELS[k]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {error && <FormError>{error.message}</FormError>}
      <div className="settings-save-row">
        <button type="submit" className="btn btn-primary" disabled={!dirty || busy} aria-busy={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={!configured || dirty || busy || test.isPending}
          aria-busy={test.isPending}
          onClick={() => {
            setSaved(false);
            save.reset();
            test.mutate();
          }}
        >
          {test.isPending ? 'Sending…' : 'Send a test'}
        </button>
        {configured && (
          <button type="button" className="btn btn-danger-quiet notif-remove" disabled={busy} onClick={() => setConfirmRemove(true)}>
            Remove
          </button>
        )}
        <span className="field-hint" aria-live="polite">
          {test.isSuccess ? 'Sent. Check the channel.' : saved && !dirty ? 'Saved.' : ''}
        </span>
      </div>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title="Remove the Discord webhook?"
        description="Printhub stops posting to the shared channel. Printers with their own webhook keep posting there."
        confirmLabel="Remove webhook"
        onConfirm={() => {
          test.reset();
          save.mutate(
            { url: null },
            {
              onSuccess: () => {
                setUrl('');
                setSaved(false);
              },
            },
          );
        }}
      />
    </form>
  );
}

/** Settings → Notifications (site admins): the install-wide Discord webhook and which events post to it. */
export function AdminNotifications() {
  const view = useAdminNotifications();
  const actions = useAdminDiscordActions();
  const [saved, setSaved] = useState(false);
  if (view.isPending) {
    return (
      <div className="panel panel-pad skeleton-stack settings-form" aria-busy="true" aria-label="Loading notifications">
        <span className="skeleton" />
        <span className="skeleton" />
        <span className="skeleton skeleton-short" />
      </div>
    );
  }
  if (view.isError) {
    return (
      <div className="panel panel-pad load-error settings-form">
        <FormError>{view.error.message}</FormError>
        <button type="button" className="btn" onClick={() => void view.refetch()}>
          Try again
        </button>
      </div>
    );
  }
  const { configured, kinds } = view.data.discord;
  return (
    <div className="settings-form">
      {/* Keyed by what the server stores, so a saved or removed setup starts the form afresh. */}
      <DiscordSection key={`${configured}|${kinds.join(',')}`} configured={configured} kinds={kinds} actions={actions} saved={saved} setSaved={setSaved} />
    </div>
  );
}
