import type { CompatIssue } from '@printhub/shared';
import { AlertIcon, CheckIcon, InfoIcon } from './Icons';

export type CheckState = 'waiting' | 'checking' | 'done' | 'error';

/**
 * The pre-print check, read like a preflight list: what stops the print (needs-you red) above what only deserves a
 * second look (amber), or a quiet "Ready to print". While a newer check runs, the last answer stays, dimmed.
 */
export function CheckList({
  state,
  blocks,
  warnings,
  notes = [],
  okText = 'Ready to print',
  error,
}: {
  state: CheckState;
  blocks: CompatIssue[];
  warnings: CompatIssue[];
  /** Things worth knowing that don't stop anything (a busy printer a queued print will wait out): neutral, not red. */
  notes?: CompatIssue[];
  /** The line shown when nothing needs a look. */
  okText?: string;
  error: string | null;
}) {
  const issues = blocks.length + warnings.length + notes.length;
  const stale = state === 'checking';
  return (
    <section className={`preflight${stale ? ' preflight-stale' : ''}`} aria-label="Checks" aria-live="polite" aria-busy={stale} data-state={state}>
      {state === 'error' && error && (
        <p className="pre-row pre-block" role="alert">
          <AlertIcon />
          <span>{error}</span>
        </p>
      )}
      {state !== 'error' && issues > 0 && (
        <ul className="pre-rows">
          {blocks.map((b, i) => (
            <li key={`b${i}`} className="pre-row pre-block">
              <AlertIcon />
              <span>{b.message}</span>
            </li>
          ))}
          {notes.map((n, i) => (
            <li key={`n${i}`} className="pre-row pre-info">
              <InfoIcon />
              <span>{n.message}</span>
            </li>
          ))}
          {warnings.map((w, i) => (
            <li key={`w${i}`} className="pre-row pre-warn">
              <AlertIcon />
              <span>{w.message}</span>
            </li>
          ))}
        </ul>
      )}
      {state === 'done' && issues === 0 && (
        <p className="pre-row pre-ok">
          <CheckIcon />
          <span>{okText}</span>
        </p>
      )}
      {(state === 'waiting' || (stale && issues === 0)) && (
        <p className="pre-row pre-pending">
          <span className="pre-dot" aria-hidden="true" />
          <span>{state === 'waiting' ? 'Choose a printer to check the file against it' : 'Checking the file against the printer…'}</span>
        </p>
      )}
    </section>
  );
}
