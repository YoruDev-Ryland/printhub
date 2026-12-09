import { useId, useState, type FormEvent } from 'react';
import { Dialog } from 'radix-ui';
import { useMutation } from '@tanstack/react-query';
import { DEFAULT_SPOOL_G, type FilamentSlot } from '@printhub/shared';
import { Field, FormError } from '../../components/Field';
import { endpoints } from '../../lib/api';

const MATERIALS = ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PC', 'PLA-CF', 'PETG-CF'];
const NO_COLOUR = '#808080';

function SpoolForm({ printerId, slot, label, onDone }: { printerId: string; slot: FilamentSlot; label: string; onDone: () => void }) {
  const counted = slot.capacityG != null;
  const [material, setMaterial] = useState(slot.material ?? '');
  const [brand, setBrand] = useState(slot.brand ?? '');
  const [colour, setColour] = useState<string | null>(slot.colorHex);
  const [capacity, setCapacity] = useState(String(slot.capacityG ?? DEFAULT_SPOOL_G));
  const [left, setLeft] = useState(String(slot.remainingG ?? slot.capacityG ?? DEFAULT_SPOOL_G));
  const listId = useId();
  const colourId = useId();

  const save = useMutation({
    mutationFn: () =>
      endpoints.setSpool(printerId, slot.id, {
        material: material.trim() || null,
        brand: brand.trim() || null,
        colorHex: colour,
        capacityG: Number(capacity),
        remainingG: Number(left),
      }),
    onSuccess: onDone,
  });
  const remove = useMutation({ mutationFn: () => endpoints.removeSpool(printerId, slot.id), onSuccess: onDone });
  const busy = save.isPending || remove.isPending;
  const failed = save.error ?? remove.error;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!busy) save.mutate();
  }

  return (
    <form className="form dialog-body" onSubmit={submit} noValidate>
      <p className="dialog-text">
        Printhub takes what {label} prints off this spool, so it can show what is left. Put in what is on the spool now.
      </p>
      <div className="spool-pair">
        <Field label="Material" list={listId} value={material} placeholder="PETG" autoComplete="off" maxLength={32} onChange={(e) => setMaterial(e.target.value)} />
        <datalist id={listId}>
          {MATERIALS.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        <div className="field">
          <label className="field-label" htmlFor={colourId}>
            Colour
          </label>
          <div className="spool-colour">
            <input id={colourId} type="color" className="spool-swatch" value={colour ?? NO_COLOUR} onChange={(e) => setColour(e.target.value)} />
            {colour !== null && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setColour(null)}>
                Clear
              </button>
            )}
          </div>
        </div>
      </div>
      <Field label="Brand or name (optional)" value={brand} placeholder="Polymaker PolyLite" autoComplete="off" maxLength={64} onChange={(e) => setBrand(e.target.value)} />
      <div className="spool-pair">
        <Field
          label="Full spool, grams"
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          className="input num"
          value={capacity}
          onChange={(e) => setCapacity(e.target.value)}
        />
        <Field
          label="Left on it, grams"
          type="number"
          inputMode="numeric"
          min={0}
          step={1}
          className="input num"
          value={left}
          onChange={(e) => setLeft(e.target.value)}
        />
      </div>
      {counted && (
        <button type="button" className="btn btn-sm spool-new" onClick={() => setLeft(capacity)}>
          New spool: set to full
        </button>
      )}
      {failed && <FormError>{failed.message}</FormError>}
      <div className="dialog-acts">
        {counted && (
          <button type="button" className="btn btn-ghost spool-stop" disabled={busy} onClick={() => remove.mutate()}>
            Stop counting
          </button>
        )}
        <Dialog.Close className="btn" type="button">
          Cancel
        </Dialog.Close>
        <button type="submit" className="btn btn-primary" disabled={busy} aria-busy={save.isPending}>
          Save
        </button>
      </div>
    </form>
  );
}

/** Set or correct the spool Printhub counts down for one filament slot. Closing throws away what was typed. */
export function SpoolDialog({
  printerId,
  slot,
  label,
  onOpenChange,
}: {
  printerId: string;
  /** The slot being edited; null keeps the dialog closed. */
  slot: FilamentSlot | null;
  label: string;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog.Root open={slot !== null} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog" aria-describedby={undefined}>
          <Dialog.Title className="dialog-title">Spool on {label}</Dialog.Title>
          {slot && <SpoolForm key={slot.id} printerId={printerId} slot={slot} label={label} onDone={() => onOpenChange(false)} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
