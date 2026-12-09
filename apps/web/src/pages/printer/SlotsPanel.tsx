import { useState } from 'react';
import type { FilamentSlot, FilamentUnit, Tool } from '@printhub/shared';
import { groupSlots, slotLabel, unitReadings } from '../../lib/filament';
import { SpoolDialog } from './SpoolDialog';

/** Below this much left, the amount is drawn as a warning. */
const LOW_PCT = 10;

/** A slot whose spool Printhub can count: on a toolhead, and the printer itself doesn't say what is left. */
const countable = (slot: FilamentSlot): boolean => slot.source.kind === 'toolhead' && (slot.capacityG != null || slot.remainingPct === null);

/**
 * Filament by source (each AMS unit, toolheads, external spool): the real colour, material and brand, how much is
 * left, which slot is feeding right now, and each AMS unit's humidity and temperature. Swatch colours come from
 * the printer, so they are inline. With `editSpools`, a spool can be set on the slots Printhub can count for.
 */
export function SlotsPanel({
  slots,
  tools = [],
  units = [],
  editSpools,
}: {
  slots: FilamentSlot[];
  tools?: Tool[];
  units?: FilamentUnit[];
  /** The printer whose spools this person may set; omitted = read only. */
  editSpools?: string;
}) {
  const [editing, setEditing] = useState<{ id: string; label: string } | null>(null);
  const edited = editing ? (slots.find((x) => x.id === editing.id) ?? null) : null;
  // Which nozzle a slot feeds is only worth saying when there is a choice of two.
  const feeds = (slot: FilamentSlot) =>
    tools.length > 1 && slot.feedsTool !== null ? tools.find((t) => t.index === slot.feedsTool)?.label ?? null : null;
  const groups = groupSlots(slots);

  return (
    <section className="panel panel-pad" aria-label="Filament">
      <h2 className="pd-h2">Filament</h2>
      {slots.length === 0 && <p className="pd-muted">This printer doesn’t report its filament.</p>}
      {groups.map((g) => {
        const readings = g.unit === null ? null : unitReadings(units.find((u) => u.unit === g.unit));
        return (
          <div key={g.key} className="pd-slotgrp">
            {(groups.length > 1 || readings) && (
              <h3 className="pd-slotgrp-t">
                {g.name}
                {readings && <span className="pd-slotgrp-env num"> · {readings}</span>}
              </h3>
            )}
            <ul className="pd-slots" aria-label={g.name}>
              {g.slots.map((slot, i) => {
                const pct = slot.remainingPct === null ? null : Math.round(slot.remainingPct);
                const feeding = feeds(slot);
                const grams = slot.remainingG == null ? null : Math.round(slot.remainingG);
                const canSet = editSpools !== undefined && countable(slot);
                const where = feeding ?? slotLabel(slot, i);
                return (
                  <li key={slot.id} className={`pd-slot${slot.active ? ' pd-slot-act' : ''}`}>
                    <i
                      className={slot.colorHex ? undefined : 'pd-slot-empty'}
                      style={slot.colorHex ? { background: slot.colorHex } : undefined}
                      aria-hidden="true"
                    />
                    <div className="pd-slot-main">
                      <span className="pd-slot-name">
                        <b>{slot.material ?? 'Unknown'}</b>
                        {slot.brand && slot.brand !== slot.material && <span className="pd-slot-brand">{slot.brand}</span>}
                        {slot.active && <em className="pd-slot-use">In use</em>}
                      </span>
                      <span className="pd-slot-where">
                        {slotLabel(slot, i)}
                        {feeding && <span className="pd-slot-feeds">→ {feeding}</span>}
                      </span>
                    </div>
                    {(pct !== null || canSet) && (
                      <div className={`pd-slot-left${pct !== null && pct <= LOW_PCT ? ' pd-slot-low' : ''}`}>
                        {pct !== null && (
                          <>
                            <span className="num" title={slot.capacityG != null ? `Of a ${Math.round(slot.capacityG)} g spool` : undefined}>
                              {grams !== null ? `${grams} g left` : `${pct}% left`}
                            </span>
                            <span className="pd-slot-meter" aria-hidden="true">
                              <span style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
                            </span>
                          </>
                        )}
                        {canSet && (
                          <button type="button" className="pd-slot-set" onClick={() => setEditing({ id: slot.id, label: where })}>
                            {slot.capacityG != null ? 'Edit spool' : 'Set spool'}
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      {editSpools !== undefined && (
        <SpoolDialog printerId={editSpools} slot={edited} label={editing?.label ?? ''} onOpenChange={(o) => !o && setEditing(null)} />
      )}
    </section>
  );
}
