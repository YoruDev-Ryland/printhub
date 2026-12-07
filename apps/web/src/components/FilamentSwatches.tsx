import type { FilamentSlot, SlicedFilament } from '@printhub/shared';

function slotName(slot: FilamentSlot, indexInUnit: number): string {
  switch (slot.source.kind) {
    case 'ams':
      return `AMS ${slot.source.unit + 1} slot ${indexInUnit + 1}`;
    case 'toolhead':
      return `Toolhead ${slot.source.unit + 1}`;
    case 'external':
      return 'External spool';
  }
}

/**
 * One small swatch per filament slot, grouped by source unit (each AMS is its own group).
 * Swatch colours are the real filament colours from the printer, so they are inline styles.
 */
export function FilamentSwatches({ slots }: { slots: FilamentSlot[] }) {
  if (slots.length === 0) return <span className="swatches-none">No filament info</span>;
  const groups = new Map<string, FilamentSlot[]>();
  for (const s of slots) {
    const key = s.source.kind === 'ams' ? `ams-${s.source.unit}` : s.source.kind;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return (
    <ul className="swatches" aria-label="Filament">
      {[...groups.values()].map((group, gi) =>
        group.map((slot, i) => {
          const parts = [
            slot.material ?? 'Unknown material',
            slotName(slot, i),
            slot.remainingPct !== null ? `${Math.round(slot.remainingPct)}% left` : null,
            slot.active ? 'in use' : null,
          ].filter(Boolean);
          const label = parts.join(', ');
          return (
            <li
              key={slot.id}
              className={`swatch${slot.active ? ' swatch-active' : ''}${slot.colorHex ? '' : ' swatch-empty'}${gi > 0 && i === 0 ? ' swatch-group' : ''}`}
              style={slot.colorHex ? { background: slot.colorHex } : undefined}
              aria-label={label}
              title={label}
            />
          );
        }),
      )}
    </ul>
  );
}

/** The filaments a sliced file uses, one swatch each, in slicer order ("Filament 1, PLA"). */
export function SlicedSwatches({ filaments }: { filaments: SlicedFilament[] }) {
  if (filaments.length === 0) return <span className="swatches-none">No filament info</span>;
  return (
    <ul className="swatches" aria-label="Filaments">
      {filaments.map((f) => {
        const label = `Filament ${f.id}, ${f.material ?? 'unknown material'}`;
        return (
          <li
            key={f.id}
            className={`swatch${f.colorHex ? '' : ' swatch-empty'}`}
            style={f.colorHex ? { background: f.colorHex } : undefined}
            aria-label={label}
            title={label}
          />
        );
      })}
    </ul>
  );
}

/** A plan's filaments (colour and material only), one swatch each, in slicer order. */
export function PlannedSwatches({ filaments }: { filaments: { material: string | null; colorHex: string | null }[] }) {
  return (
    <ul className="swatches" aria-label="Filaments">
      {filaments.map((f, i) => {
        const label = `Filament ${i + 1}, ${f.material ?? 'unknown material'}`;
        return (
          <li
            key={i}
            className={`swatch${f.colorHex ? '' : ' swatch-empty'}`}
            style={f.colorHex ? { background: f.colorHex } : undefined}
            aria-label={label}
            title={label}
          />
        );
      })}
    </ul>
  );
}
