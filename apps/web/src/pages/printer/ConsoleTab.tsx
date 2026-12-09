import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { can, type PrinterSnapshot } from '@printhub/shared';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { EmptyState } from '../../components/EmptyState';
import { FormError } from '../../components/Field';
import { endpoints, type PrinterCommand } from '../../lib/api';
import { consoleTime, consoleTone, useConsole } from '../../lib/console';
import { usePrinter } from '../PrinterDetail';

/** How close to the end the log must be scrolled to keep following new lines. */
const FOLLOW_PX = 24;
/** A filter box is worth its space only for a long list. */
const FILTER_FROM = 12;

function useSend(printerId: string) {
  return useMutation({ mutationFn: (cmd: PrinterCommand) => endpoints.command(printerId, cmd) });
}

/** The log, newest last. It follows new lines until the reader scrolls up, and picks up again at the bottom. */
function Log({ printerId }: { printerId: string }) {
  const { data, isPending, isError, error } = useConsole(printerId, true);
  const box = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lines = data?.lines ?? [];
  const last = lines.at(-1);

  useLayoutEffect(() => {
    const el = box.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [lines.length, last?.t]);

  if (isError) return <FormError>{error.message}</FormError>;
  return (
    <div
      className="con-log mono"
      ref={box}
      role="log"
      aria-label="Printer console"
      tabIndex={0}
      onScroll={(e) => {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_PX;
      }}
    >
      {isPending && <p className="con-empty">Loading…</p>}
      {!isPending && lines.length === 0 && <p className="con-empty">Nothing yet. What the printer says shows up here.</p>}
      {lines.map((l, i) => (
        <div key={`${l.t}-${i}`} className={`con-line con-${consoleTone(l.kind, l.text)}`}>
          <time className="con-time">{consoleTime(l.t)}</time>
          <span className="con-text">{l.text}</span>
        </div>
      ))}
    </div>
  );
}

/** One line of G-code. Enter sends it; the arrow keys walk back through what was sent from this page. */
function Prompt({ printerId, snapshot }: { printerId: string; snapshot: PrinterSnapshot | null }) {
  const send = useSend(printerId);
  const [text, setText] = useState('');
  const sent = useRef<string[]>([]);
  const at = useRef(0);
  const ready = snapshot?.capabilities.commands.gcode === true;

  function submit(e: FormEvent) {
    e.preventDefault();
    const script = text.trim();
    if (!script || !ready) return;
    sent.current = [...sent.current.filter((s) => s !== script), script].slice(-50);
    at.current = sent.current.length;
    setText('');
    send.mutate({ kind: 'gcode', script });
  }

  function keyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const next = at.current + (e.key === 'ArrowUp' ? -1 : 1);
    if (next < 0 || next > sent.current.length) return;
    e.preventDefault();
    at.current = next;
    setText(sent.current[next] ?? '');
  }

  return (
    <form className="con-prompt" onSubmit={submit}>
      <div className="con-prompt-row">
        <span className="con-caret mono" aria-hidden="true">
          ›
        </span>
        <input
          className="input mono con-input"
          aria-label="G-code to send"
          placeholder={ready ? 'G28, M117 Hello, or a macro name' : 'The printer isn’t taking commands right now'}
          value={text}
          disabled={!ready}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={2000}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={keyDown}
        />
        <button type="submit" className="btn btn-primary" disabled={!ready || text.trim() === ''}>
          Send
        </button>
      </div>
      {send.isError ? (
        <FormError>{send.error.message}</FormError>
      ) : (
        <p className="con-hint">Commands go straight to the printer, during a print too.</p>
      )}
    </form>
  );
}

/** The printer's macros as buttons. While it prints, a macro asks first: one stray click could spoil the print. */
function Macros({ printerId, snapshot }: { printerId: string; snapshot: PrinterSnapshot }) {
  const send = useSend(printerId);
  const [filter, setFilter] = useState('');
  const [asking, setAsking] = useState<string | null>(null);
  const [ran, setRan] = useState<string | null>(null);
  const macros = useMemo(() => snapshot.macros ?? [], [snapshot.macros]);
  const busy = snapshot.state === 'printing' || snapshot.state === 'paused';
  const shown = macros.filter((m) => m.toLowerCase().includes(filter.trim().toLowerCase()));

  useEffect(() => {
    if (!ran) return;
    const t = setTimeout(() => setRan(null), 2000);
    return () => clearTimeout(t);
  }, [ran]);

  const run = (name: string) => send.mutate({ kind: 'macro', name }, { onSuccess: () => setRan(name) });

  return (
    <section className="panel panel-pad" aria-label="Macros">
      <h2 className="pd-h2">
        Macros <span className="num">{macros.length}</span>
      </h2>
      {macros.length >= FILTER_FROM && (
        <input
          className="input con-filter"
          type="search"
          aria-label="Find a macro"
          placeholder="Find a macro"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      {send.isError && <FormError>{send.error.message}</FormError>}
      {shown.length === 0 ? (
        <p className="pd-muted">{macros.length === 0 ? 'This printer has no macros.' : 'No macro matches.'}</p>
      ) : (
        <ul className="con-macros">
          {shown.map((m) => (
            <li key={m}>
              <button
                type="button"
                className={`con-macro mono${ran === m ? ' con-macro-ran' : ''}`}
                disabled={send.isPending}
                title={m}
                onClick={() => (busy ? setAsking(m) : run(m))}
              >
                {m}
              </button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(o) => !o && setAsking(null)}
        title={`Run ${asking ?? ''} while printing?`}
        description="The macro runs in the middle of the print. Some macros move the head or change temperatures."
        confirmLabel="Run macro"
        tone="primary"
        onConfirm={() => {
          if (asking) run(asking);
          setAsking(null);
        }}
      />
    </section>
  );
}

/** Console tab: the printer's own log with a prompt, beside its macros. */
export function ConsoleTab() {
  const { printer, snapshot } = usePrinter();
  const mayType = can(printer.grant, 'console');
  const mayRun = can(printer.grant, 'control');
  if (!mayType && !mayRun) {
    return <EmptyState title="Not available">Only this printer’s owners can use its console.</EmptyState>;
  }
  const supported = snapshot?.capabilities.commands.gcode !== undefined || printer.driver === 'moonraker';
  if (snapshot && !supported) {
    return <EmptyState title="No console">This printer doesn’t offer a console or macros.</EmptyState>;
  }
  return (
    <div className="pd-grid con-grid">
      {mayType && (
        <section className="panel con-panel" aria-label="Console">
          <Log key={printer.id} printerId={printer.id} />
          <Prompt key={`prompt-${printer.id}`} printerId={printer.id} snapshot={snapshot} />
        </section>
      )}
      <div className="pd-col">{mayRun && snapshot && <Macros key={printer.id} printerId={printer.id} snapshot={snapshot} />}</div>
    </div>
  );
}
