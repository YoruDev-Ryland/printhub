import { useId, useState, type ReactNode } from 'react';
import { AlertDialog } from 'radix-ui';
import { FormError } from './Field';

/**
 * A confirmation step for destructive actions. Radix focuses Cancel when it opens, so Enter on a
 * stray keypress never confirms. The action only runs from the confirm button.
 *
 * With `requireText`, the confirm button stays disabled until that exact text is typed (deleting a printer).
 * `tone="primary"` is for privileged but non-destructive steps. `error` shows a failure of the action inside the dialog.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
  requireText,
  tone = 'danger',
  error,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  requireText?: string;
  tone?: 'danger' | 'primary';
  error?: string | null;
}) {
  const [typed, setTyped] = useState('');
  const inputId = useId();
  const blocked = requireText !== undefined && typed !== requireText;
  function change(o: boolean) {
    if (!o) setTyped('');
    onOpenChange(o);
  }
  return (
    <AlertDialog.Root open={open} onOpenChange={change}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="dialog-overlay" />
        <AlertDialog.Content className="dialog">
          <AlertDialog.Title className="dialog-title">{title}</AlertDialog.Title>
          <AlertDialog.Description className="dialog-text">{description}</AlertDialog.Description>
          {requireText !== undefined && (
            <div className="field dialog-field">
              <label className="field-label" htmlFor={inputId}>
                Type <b className="mono">{requireText}</b> to confirm
              </label>
              <input
                id={inputId}
                className="input"
                value={typed}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setTyped(e.target.value)}
              />
            </div>
          )}
          {error && <FormError>{error}</FormError>}
          <div className="dialog-acts">
            <AlertDialog.Cancel className="btn">Cancel</AlertDialog.Cancel>
            <AlertDialog.Action
              className={`btn ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}`}
              disabled={blocked}
              onClick={(e) => {
                if (blocked) {
                  e.preventDefault();
                  return;
                }
                setTyped('');
                onConfirm();
              }}
            >
              {confirmLabel}
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
