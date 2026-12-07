import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { MAX_PRICED_MATERIALS, normalizeMaterial } from '@printhub/shared';
import { FormError } from './Field';
import { currencySymbol } from '../lib/prices';

interface Row {
  key: number;
  material: string;
  price: string;
}

const BAD_PRICE = 'Prices are between 0 and 10000 per kg';

const isBlank = (r: Row) => r.material.trim() === '' && r.price.trim() === '';

/** The rows that carry something, as [MATERIAL, price text]. */
const entriesOf = (rows: Row[]): [string, string][] => rows.filter((r) => !isBlank(r)).map((r) => [r.material.trim().toUpperCase(), r.price.trim()]);

function sameAsStored(rows: Row[], stored: Record<string, number>): boolean {
  const mine = entriesOf(rows);
  const keys = Object.keys(stored);
  return mine.length === keys.length && mine.every(([m, p]) => p !== '' && stored[m] !== undefined && Number(p) === stored[m]);
}

/**
 * An editable list of material → price per kg. It is the whole form: `lead` (and `leadDirty`) let a page put its own
 * fields above the rows so one Save covers them, and `onSave` receives the cleaned-up list. The rows are the
 * component's own copy, so a refetch after saving never resets them.
 */
export function PriceList({
  title,
  headingLevel = 2,
  description,
  lead,
  leadDirty = false,
  leadEdits = 0,
  onEdit,
  legend,
  prices,
  currency,
  error,
  onSave,
}: {
  title: string;
  headingLevel?: 2 | 3;
  description?: ReactNode;
  lead?: ReactNode;
  leadDirty?: boolean;
  /** Counts edits to `lead`'s fields, so a change there clears the Saved. note even if it is changed back. */
  leadEdits?: number;
  /** Called on any edit, so the page can drop the server's last refusal. */
  onEdit?: () => void;
  legend: string;
  /** The stored list. */
  prices: Record<string, number>;
  currency: string;
  /** The server's refusal of the last save. */
  error?: string;
  onSave: (prices: Record<string, number>) => Promise<unknown>;
}) {
  const headingId = useId();
  const nextKey = useState({ n: 0 })[0];
  const makeRow = (material = '', price = ''): Row => ({ key: nextKey.n++, material, price });
  const [rows, setRows] = useState<Row[]>(() => Object.entries(prices).sort(([a], [b]) => a.localeCompare(b)).map(([m, p]) => makeRow(m, String(p))));
  const [savedAtEdit, setSavedAtEdit] = useState<number | null>(null);
  const [pending, setPending] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const symbol = currencySymbol(currency);

  const dirty = leadDirty || !sameAsStored(rows, prices);
  const edit = (change: (r: Row[]) => Row[]) => {
    setSavedAtEdit(null);
    setLocalError(null);
    onEdit?.();
    setRows(change);
  };
  const update = (key: number, patch: Partial<Row>) => edit((all) => all.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!dirty || pending) return;
    const list: Record<string, number> = {};
    for (const [material, text] of entriesOf(rows)) {
      const price = text === '' ? NaN : Number(text);
      if (Number.isNaN(price)) return setLocalError(BAD_PRICE);
      // Left for the server to refuse, so the copy for a bad name lives in one place.
      const key = normalizeMaterial(material) ?? material;
      if (key in list) return setLocalError('Each material can only be listed once.');
      list[key] = price;
    }
    setSavedAtEdit(null);
    setLocalError(null);
    setPending(true);
    onSave(list).then(
      () => {
        setPending(false);
        setSavedAtEdit(leadEdits);
      },
      () => setPending(false),
    );
  }

  const shownError = localError ?? error;
  return (
    <form className="panel panel-pad settings-section" aria-labelledby={headingId} onSubmit={submit} noValidate>
      <div>
        <Heading className="panel-title" id={headingId}>
          {title}
        </Heading>
        {description}
      </div>
      {lead}
      <fieldset className="field owner-pick" disabled={pending}>
        <legend className="field-label">{legend}</legend>
        {rows.length > 0 && (
          <ul className="price-rows">
            {rows.map((r, i) => (
              <li key={r.key} className="price-row">
                <input
                  className="input"
                  aria-label={`Material ${i + 1}`}
                  value={r.material}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={20}
                  placeholder="PLA"
                  onChange={(e) => update(r.key, { material: e.target.value })}
                  onBlur={() => {
                    const tidy = r.material.trim().toUpperCase();
                    if (tidy !== r.material) update(r.key, { material: tidy });
                  }}
                />
                <span className="price-input">
                  <span className="price-symbol" aria-hidden="true">
                    {symbol}
                  </span>
                  <input
                    className="input"
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step="any"
                    aria-label={`Price per kg ${i + 1}`}
                    value={r.price}
                    onChange={(e) => update(r.key, { price: e.target.value })}
                  />
                </span>
                <button type="button" className="btn btn-sm btn-ghost" aria-label={`Remove material ${i + 1}`} onClick={() => edit((all) => all.filter((x) => x.key !== r.key))}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <div>
          <button type="button" className="btn btn-sm" disabled={rows.length >= MAX_PRICED_MATERIALS} onClick={() => edit((all) => [...all, makeRow()])}>
            Add material
          </button>
        </div>
      </fieldset>
      {shownError && <FormError>{shownError}</FormError>}
      <div className="settings-save-row">
        <button type="submit" className="btn btn-primary" disabled={!dirty || pending} aria-busy={pending}>
          {pending ? 'Saving…' : 'Save'}
        </button>
        <span className="field-hint" aria-live="polite">
          {savedAtEdit === leadEdits && !dirty ? 'Saved.' : ''}
        </span>
      </div>
    </form>
  );
}
