import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Dialog } from 'radix-ui';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { EndedStatus } from '@printhub/shared';
import { endpoints } from '../lib/api';
import { fileTotals, formatDuration, useCanUpload } from '../lib/files';
import { OUTCOME_LABEL, OUTCOME_TONE, endedAgo } from '../lib/history';
import { useLiveSnapshots } from '../lib/live';
import { SEARCH_PAGES, isApplePlatform, rankMatches, usePrintSearch } from '../lib/search';
import { queryKeys, useCurrentUser } from '../lib/session';
import { useStartPrint } from '../lib/start-print';
import { SearchIcon } from './Icons';
import { StateBadge } from './StateBadge';

const LABEL = 'Search files, jobs, printers';

/** Text fields, where `/` is typing rather than a shortcut. */
function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest('[contenteditable]:not([contenteditable="false"])')) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(target.type);
}

/** Another dialog, menu or open select: shortcuts leave it be. */
const somethingOpen = () =>
  document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"][data-state="open"]') !== null;

/** An input method is composing: its keys pick and commit text, not results. Safari reports keyCode 229 instead. */
const composing = (e: { isComposing: boolean; keyCode: number }) => e.isComposing || e.keyCode === 229;

/** The top bar's search: the button, ⌘K / Ctrl+K and `/`, and the palette they open. */
export function Search() {
  const [open, setOpen] = useState(false);
  const [apple] = useState(isApplePlatform);
  const returnTo = useRef<HTMLElement | null>(null);
  // Here rather than in the palette: the shell already watches the printers, so opening fetches nothing new.
  const canUpload = useCanUpload();

  const show = useCallback(() => {
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || composing(e)) return;
      // `code` too, for layouts whose K key types another letter.
      const k = e.key.toLowerCase() === 'k' || e.code === 'KeyK';
      if ((apple ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && k) {
        // Also keeps the browser's own Ctrl+K (its search bar) away while the palette is open.
        e.preventDefault();
        if (!somethingOpen()) show();
        return;
      }
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTextField(e.target) && !somethingOpen()) {
        e.preventDefault();
        show();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [apple, show]);

  return (
    <>
      <button
        type="button"
        className="search"
        aria-label={LABEL}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-keyshortcuts={apple ? 'Meta+K' : 'Control+K'}
        onClick={show}
      >
        <SearchIcon className="search-icon" />
        <span className="search-text">{LABEL}…</span>
        <kbd>{apple ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content
            className="dialog search-dialog"
            aria-describedby={undefined}
            onEscapeKeyDown={(e) => {
              // Esc ends a composition first.
              if (composing(e)) e.preventDefault();
            }}
            onCloseAutoFocus={(e) => {
              // Back to wherever the shortcut was pressed, not only the button.
              e.preventDefault();
              if (returnTo.current?.isConnected) returnTo.current.focus();
            }}
          >
            <Dialog.Title className="sr-only">Search</Dialog.Title>
            <Palette canUpload={canUpload} onDone={() => setOpen(false)} />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

interface Option {
  key: string;
  name: string;
  sub?: ReactNode;
  end?: ReactNode;
  choose: () => void;
}

interface Group {
  label: string;
  options: Option[];
}

/** The input and its results, mounted fresh on each opening so it starts empty. */
function Palette({ canUpload, onDone }: { canUpload: boolean; onDone: () => void }) {
  const me = useCurrentUser();
  const navigate = useNavigate();
  const { openStartPrint } = useStartPrint();
  const [query, setQuery] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const baseId = useId();
  const listId = `${baseId}-list`;

  // From the cache when there is one; fetched once otherwise. The live socket keeps printers current; files only
  // follow the app's usual staleness, so a file deleted elsewhere drops out at the next opening.
  const printers = useQuery({ queryKey: queryKeys.printers, queryFn: endpoints.printers, staleTime: Infinity });
  const files = useQuery({ queryKey: queryKeys.files, queryFn: endpoints.files, enabled: canUpload });
  const live = useLiveSnapshots();
  const prints = usePrintSearch(query);

  const q = query.trim();
  const go = (to: string) => () => {
    onDone();
    navigate(to);
  };
  const enc = encodeURIComponent;

  const printerGroup: Group = {
    label: 'Printers',
    options: rankMatches(
      (printers.data ?? []).filter((p) => !live.removed.has(p.id)),
      q,
      (p) => [p.name],
    ).map((p) => ({
      key: `printer:${p.id}`,
      name: p.name,
      end: <StateBadge snapshot={live.snapshots.get(p.id) ?? null} />,
      choose: go(`/printers/${enc(p.id)}`),
    })),
  };

  const pages = SEARCH_PAGES.filter((p) => !p.adminOnly || me.isAdmin);
  const pageGroup: Group = {
    label: 'Pages',
    options: (q ? rankMatches(pages, q, (p) => [p.label, ...p.aka]) : pages).map((p) => ({
      key: `page:${p.to}`,
      name: p.label,
      choose: go(p.to),
    })),
  };

  /** Loading or failed prints: said in the status line, not in the list. */
  let printsNote: string | null = null;
  let groups: Group[];
  if (!q) {
    groups = [pageGroup, printerGroup];
  } else {
    const fileGroup: Group = {
      label: 'Files',
      options: canUpload
        ? rankMatches(files.data ?? [], q, (f) => [f.name]).map((f) => {
            const { seconds } = fileTotals(f.meta);
            return {
              key: `file:${f.id}`,
              name: f.name,
              end: seconds === null ? undefined : <span className="num">{formatDuration(seconds)}</span>,
              choose: () => {
                onDone();
                openStartPrint(f.id);
              },
            };
          })
        : [],
    };

    const printGroup: Group = { label: 'Prints', options: [] };
    if (prints.active) {
      const { result } = prints;
      if (!prints.settled || result.isPending) printsNote = 'Searching prints…';
      else if (result.isError) printsNote = 'Couldn’t search prints';
      else {
        const entries = result.data.entries;
        const ranked = rankMatches(entries, q, (e) => [e.fileName]);
        printGroup.options = [...ranked, ...entries.filter((e) => !ranked.includes(e))].map((e) => {
          const status = e.status as EndedStatus;
          return {
            key: `print:${e.id}`,
            name: e.fileName,
            sub: (
              <>
                <span>{e.printer.name}</span>
                <span className={`state state-${OUTCOME_TONE[status]}`}>
                  <span className="dot" aria-hidden="true" />
                  {OUTCOME_LABEL[status]}
                </span>
                <time dateTime={e.endedAt ? new Date(e.endedAt).toISOString() : undefined}>{endedAgo(e.endedAt)}</time>
              </>
            ),
            choose: go(`/printers/${enc(e.printer.id)}/history`),
          };
        });
      }
    }
    groups = [printerGroup, fileGroup, printGroup, pageGroup];
  }
  groups = groups.filter((g) => g.options.length > 0);
  const statusText = printsNote ?? (q && groups.length === 0 ? `No results for “${q}”` : '');

  const options = groups.flatMap((g) => g.options);
  const found = options.findIndex((o) => o.key === activeKey);
  const activeIndex = found === -1 ? 0 : found;
  const active = options[activeIndex];
  const optionId = (key: string) => `${baseId}-${key}`;
  const activeId = active ? optionId(active.key) : undefined;

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  function onKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (composing(e.nativeEvent)) return;
    const n = options.length;
    if (n === 0) return;
    const moveTo = (i: number) => {
      e.preventDefault();
      setActiveKey(options[(i + n) % n]!.key);
    };
    if (e.key === 'ArrowDown') moveTo(activeIndex + 1);
    else if (e.key === 'ArrowUp') moveTo(activeIndex - 1);
    else if (e.key === 'Home') moveTo(0);
    else if (e.key === 'End') moveTo(n - 1);
    else if (e.key === 'Enter' && active) {
      e.preventDefault();
      active.choose();
    }
  }

  return (
    <>
      <div className="search-field">
        <SearchIcon className="search-icon" />
        <input
          className="search-input"
          role="combobox"
          aria-label="Search"
          aria-expanded={options.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          autoComplete="off"
          spellCheck={false}
          maxLength={100}
          placeholder={`${LABEL}…`}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveKey(null);
          }}
          onKeyDown={onKeyDown}
        />
        {/* "Cancel" on phones, which have no Esc key; the Esc hint elsewhere. */}
        <Dialog.Close type="button" className="search-close" aria-label="Cancel (Esc)" aria-keyshortcuts="Escape">
          <kbd className="search-close-esc" aria-hidden="true">
            Esc
          </kbd>
          <span className="search-close-cancel" aria-hidden="true">
            Cancel
          </span>
        </Dialog.Close>
      </div>
      <div className="search-results" role="listbox" id={listId} aria-label="Results">
        {groups.map((g) => {
          const labelId = `${baseId}-group-${g.label}`;
          return (
            <div key={g.label} role="group" aria-labelledby={labelId} className="search-group">
              <div id={labelId} role="presentation" className="menu-label">
                {g.label}
              </div>
              {g.options.map((o) => (
                <div
                  key={o.key}
                  id={optionId(o.key)}
                  role="option"
                  aria-selected={o === active}
                  className="search-option"
                  onPointerMove={() => {
                    if (o !== active) setActiveKey(o.key);
                  }}
                  // Keep the focus in the input.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={o.choose}
                >
                  <span className="search-option-main">
                    <span className="search-option-name">{o.name}</span>
                    {o.sub && <span className="search-option-sub">{o.sub}</span>}
                  </span>
                  {o.end && <span className="search-option-end">{o.end}</span>}
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <div role="status" aria-live="polite" className={groups.length === 0 ? 'search-status search-status-alone' : 'search-status'}>
        {statusText}
      </div>
    </>
  );
}
