import { useId, useState, type FormEvent } from 'react';
import { Switch } from 'radix-ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PrinterConfigView } from '@printhub/shared';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Field, FormError } from '../../components/Field';
import { endpoints } from '../../lib/api';
import { printerDiscordEndpoints } from '../../lib/notifications';
import { queryKeys } from '../../lib/session';

/**
 * A printer's Discord posts (owners): whether they go to the install's shared channel, and an optional channel of
 * the printer's own. Each change saves on its own, apart from the printer's connection settings.
 */
export function DiscordSettings({ printerId, view }: { printerId: string; view: PrinterConfigView }) {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [saved, setSaved] = useState(false);
  const sharedId = useId();

  // The connection form edits a copy of this view and must not reset mid-edit, so the cache is patched, not refetched.
  const patchView = (change: Partial<PrinterConfigView>) =>
    queryClient.setQueryData<PrinterConfigView>(queryKeys.printerConfig(printerId), (v) => (v ? { ...v, ...change } : v));

  const share = useMutation({
    mutationFn: (discordShared: boolean) => endpoints.updatePrinter(printerId, { discordShared }),
    onSuccess: (_r, discordShared) => patchView({ discordShared }),
  });
  const setWebhook = useMutation({
    mutationFn: (value: string | null) => printerDiscordEndpoints.set(printerId, value),
    onSuccess: (_r, value) => {
      patchView({ hasDiscordWebhook: value !== null });
      setUrl('');
      setSaved(value !== null);
    },
  });
  const test = useMutation({ mutationFn: () => printerDiscordEndpoints.test(printerId) });

  const busy = setWebhook.isPending;
  const error = share.error ?? setWebhook.error ?? test.error;
  const dirty = url.trim() !== '';

  function resetOutcomes() {
    share.reset();
    setWebhook.reset();
    test.reset();
    setSaved(false);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!dirty || busy) return;
    resetOutcomes();
    setWebhook.mutate(url.trim());
  }

  return (
    <form className="panel panel-pad settings-section notif-printer" aria-labelledby="set-discord" onSubmit={submit} noValidate>
      <div>
        <h3 className="panel-title" id="set-discord">
          Discord
        </h3>
        <p className="panel-text">Everyone in that channel sees these posts, including file names and who started each print.</p>
      </div>
      <div className="set-switch-row">
        <label htmlFor={sharedId} className="field-label">
          Post this printer’s notifications to the shared Discord channel
        </label>
        <Switch.Root
          id={sharedId}
          className="pd-switch"
          checked={share.isPending ? share.variables : view.discordShared}
          disabled={share.isPending}
          onCheckedChange={(on) => {
            resetOutcomes();
            share.mutate(on);
          }}
          aria-describedby={view.sharedDiscordConfigured ? undefined : `${sharedId}-hint`}
        >
          <Switch.Thumb className="pd-switch-thumb" />
        </Switch.Root>
        {!view.sharedDiscordConfigured && (
          <p className="field-hint" id={`${sharedId}-hint`}>
            No shared channel is set up yet.
          </p>
        )}
      </div>
      <Field
        label="Own webhook (optional)"
        type="password"
        value={url}
        disabled={busy}
        autoComplete="new-password"
        spellCheck={false}
        placeholder={view.hasDiscordWebhook ? 'Saved — paste a new URL to replace' : undefined}
        onChange={(e) => setUrl(e.target.value)}
      />
      {error && <FormError>{error.message}</FormError>}
      <div className="settings-save-row">
        <button type="submit" className="btn btn-primary" disabled={!dirty || busy} aria-busy={busy}>
          {busy ? 'Saving…' : 'Save webhook'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={!view.hasDiscordWebhook || dirty || busy || test.isPending}
          aria-busy={test.isPending}
          onClick={() => {
            resetOutcomes();
            test.mutate();
          }}
        >
          {test.isPending ? 'Sending…' : 'Send a test'}
        </button>
        {view.hasDiscordWebhook && (
          <button type="button" className="btn btn-danger-quiet notif-remove" disabled={busy} onClick={() => setConfirmRemove(true)}>
            Remove webhook
          </button>
        )}
        <span className="field-hint" aria-live="polite">
          {test.isSuccess ? 'Sent. Check the channel.' : saved && !dirty ? 'Saved.' : ''}
        </span>
      </div>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title="Remove this printer’s webhook?"
        description="Its notifications go to the shared channel instead, if you’ve turned that on."
        confirmLabel="Remove"
        onConfirm={() => {
          resetOutcomes();
          setWebhook.mutate(null);
        }}
      />
    </form>
  );
}
