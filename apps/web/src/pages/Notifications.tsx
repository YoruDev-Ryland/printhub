import { useId, useState, type FormEvent } from 'react';
import { Switch } from 'radix-ui';
import { DEFAULT_NTFY_SERVER, NOTIFY_KINDS, type MyNotificationsView, type NotifyKind, type NotifyScope } from '@printhub/shared';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { PageHead } from '../components/EmptyState';
import { Field, FormError } from '../components/Field';
import { ChevronDownIcon } from '../components/Icons';
import { randomTopic, useMyNotifications, useNotificationActions, type NotificationActions } from '../lib/notifications';

type Ntfy = NonNullable<MyNotificationsView['ntfy']>;

const SCOPE_OPTIONS: readonly { value: NotifyScope; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'mine', label: 'My prints' },
  { value: 'owned', label: 'My prints and printers I own' },
  { value: 'all', label: 'Everything I can see' },
];
/** Approval requests and maintenance reminders are about printers a person owns, never about their own prints. */
const OWNER_OPTIONS: readonly { value: NotifyScope; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'owned', label: 'On' },
];

const KIND_LABELS: Record<NotifyKind, string> = {
  finished: 'A print finishes',
  failed: 'A print fails or doesn’t start',
  attention: 'A printer pauses or reports an error',
  bed: 'A printer waits for its bed to be cleared',
  approval: 'A print waits for my approval',
  maintenance: 'Maintenance due',
};

/** `saved` lives in the page: saving changes the stored values, which restarts this section under a new key. */
function NtfySection({
  ntfy,
  actions,
  saved,
  setSaved,
}: {
  ntfy: Ntfy | null;
  actions: NotificationActions;
  saved: boolean;
  setSaved: (saved: boolean) => void;
}) {
  const [server, setServer] = useState(ntfy?.server ?? DEFAULT_NTFY_SERVER);
  const [topic, setTopic] = useState(ntfy?.topic ?? '');
  const [token, setToken] = useState('');
  const [enabled, setEnabled] = useState(ntfy?.enabled ?? true);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const enabledId = useId();
  const { saveNtfy, removeNtfy, test } = actions;

  const dirty = !ntfy || server.trim() !== ntfy.server || topic.trim() !== ntfy.topic || enabled !== ntfy.enabled || token !== '';
  const ready = server.trim() !== '' && topic.trim() !== '';
  const busy = saveNtfy.isPending || removeNtfy.isPending;
  const error = saveNtfy.error ?? removeNtfy.error ?? test.error;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!dirty || !ready || busy) return;
    setSaved(false);
    removeNtfy.reset();
    test.reset();
    // Omitting `token` keeps the stored one.
    saveNtfy.mutate(
      {
        server: server.trim(),
        topic: topic.trim(),
        enabled,
        ...(token !== '' ? { token } : {}),
      },
      {
        onSuccess: () => {
          setToken('');
          setSaved(true);
        },
      },
    );
  }

  return (
    <form className="panel panel-pad settings-section" aria-labelledby="notif-ntfy" onSubmit={submit} noValidate>
      <div>
        <h2 className="panel-title" id="notif-ntfy">
          Your phone or desktop (ntfy)
        </h2>
        <p className="panel-text">Install the ntfy app, subscribe to your topic, and Printhub sends notifications there.</p>
      </div>
      <Field
        label="Server"
        value={server}
        disabled={busy}
        required
        autoComplete="off"
        spellCheck={false}
        inputMode="url"
        onChange={(e) => setServer(e.target.value)}
      />
      <div className="notif-topic">
        <Field
          label="Topic"
          value={topic}
          disabled={busy}
          required
          autoComplete="off"
          spellCheck={false}
          hint="Anyone who knows the topic can read it on a public server. Use something hard to guess."
          onChange={(e) => setTopic(e.target.value)}
        />
        <button type="button" className="btn" disabled={busy} onClick={() => setTopic(randomTopic())}>
          Make one up
        </button>
      </div>
      <Field
        label="Access token"
        type="password"
        value={token}
        disabled={busy}
        autoComplete="new-password"
        placeholder={ntfy?.hasToken ? 'Saved — leave empty to keep' : undefined}
        hint="Optional. Only needed for servers that require a login."
        onChange={(e) => setToken(e.target.value)}
      />
      <div className="set-switch-row">
        <label htmlFor={enabledId} className="field-label">
          Send notifications here
        </label>
        <Switch.Root id={enabledId} className="pd-switch" checked={enabled} disabled={busy} onCheckedChange={setEnabled}>
          <Switch.Thumb className="pd-switch-thumb" />
        </Switch.Root>
      </div>
      {error && <FormError>{error.message}</FormError>}
      <div className="settings-save-row">
        <button type="submit" className="btn btn-primary" disabled={!dirty || !ready || busy} aria-busy={saveNtfy.isPending}>
          {saveNtfy.isPending ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={!ntfy || dirty || busy || test.isPending}
          aria-busy={test.isPending}
          onClick={() => {
            setSaved(false);
            saveNtfy.reset();
            removeNtfy.reset();
            test.mutate();
          }}
        >
          {test.isPending ? 'Sending…' : 'Send a test'}
        </button>
        {ntfy && (
          <button type="button" className="btn btn-danger-quiet notif-remove" disabled={busy} onClick={() => setConfirmRemove(true)}>
            Remove
          </button>
        )}
        <span className="field-hint" aria-live="polite">
          {test.isSuccess ? 'Sent. Check your phone.' : saved && !dirty ? 'Saved.' : ''}
        </span>
      </div>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title="Remove ntfy?"
        description="Printhub stops sending you notifications there and forgets the topic and access token."
        confirmLabel="Remove ntfy"
        onConfirm={() => {
          saveNtfy.reset();
          test.reset();
          removeNtfy.mutate(undefined, {
            onSuccess: () => {
              setTopic('');
              setToken('');
              setServer(DEFAULT_NTFY_SERVER);
              setEnabled(true);
              setSaved(false);
              test.reset();
            },
          });
        }}
      />
    </form>
  );
}

function PrefRow({ kind, value, actions }: { kind: NotifyKind; value: NotifyScope; actions: NotificationActions }) {
  const id = useId();
  const { setPref } = actions;
  const mine = setPref.variables?.kind === kind;
  const pending = mine && setPref.isPending;
  const failed = mine && setPref.isError;
  const shown = pending ? setPref.variables.scope : value;
  const options = kind === 'approval' || kind === 'maintenance' ? OWNER_OPTIONS : SCOPE_OPTIONS;
  return (
    <div className="notif-row">
      <label className="notif-row-label" htmlFor={id}>
        {KIND_LABELS[kind]}
      </label>
      <span className="select-wrap select-grow">
        <select
          id={id}
          className="select select-field"
          value={shown}
          aria-describedby={failed ? `${id}-err` : undefined}
          onChange={(e) => setPref.mutate({ kind, scope: e.target.value as NotifyScope })}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <ChevronDownIcon size={14} />
      </span>
      <span className="notif-row-state field-hint" aria-live="polite">
        {mine && setPref.isSuccess ? 'Saved' : ''}
      </span>
      {failed && (
        <p className="field-error notif-row-error" id={`${id}-err`}>
          {setPref.error.message}
        </p>
      )}
    </div>
  );
}

export function Notifications() {
  const view = useMyNotifications();
  const actions = useNotificationActions();
  const [ntfySaved, setNtfySaved] = useState(false);

  let body;
  if (view.isPending) {
    body = (
      <div className="panel panel-pad skeleton-stack settings-form" aria-busy="true" aria-label="Loading notifications">
        <span className="skeleton" />
        <span className="skeleton" />
        <span className="skeleton skeleton-short" />
      </div>
    );
  } else if (view.isError) {
    body = (
      <div className="panel panel-pad load-error settings-form">
        <FormError>{view.error.message}</FormError>
        <button type="button" className="btn" onClick={() => void view.refetch()}>
          Try again
        </button>
      </div>
    );
  } else {
    const { prefs, ntfy, linksEnabled } = view.data;
    body = (
      <div className="settings-form">
        {/* Keyed by what the server stores, so a removed or re-saved setup starts the form afresh. */}
        <NtfySection key={ntfy ? `${ntfy.server}|${ntfy.topic}|${ntfy.enabled}|${ntfy.hasToken}` : 'none'} ntfy={ntfy} actions={actions} saved={ntfySaved} setSaved={setNtfySaved} />
        <section className="panel panel-pad settings-section" aria-labelledby="notif-kinds">
          <div>
            <h2 className="panel-title" id="notif-kinds">
              What to tell you
            </h2>
            {!ntfy && <p className="panel-text">These apply once ntfy is set up. Discord posts are set up by each printer’s owner.</p>}
          </div>
          <div className="notif-rows">
            {NOTIFY_KINDS.map((k) => (
              <PrefRow key={k} kind={k} value={prefs[k]} actions={actions} />
            ))}
          </div>
        </section>
        {!linksEnabled && <p className="field-hint">Notifications won’t include links until your admin sets PRINTHUB_PUBLIC_URL.</p>}
      </div>
    );
  }

  return (
    <>
      <PageHead title="Notifications">Choose what Printhub tells you about, and where.</PageHead>
      {body}
    </>
  );
}
