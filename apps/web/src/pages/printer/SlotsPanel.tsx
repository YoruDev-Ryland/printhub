import type { FilamentSlot, FilamentUnit, Tool } from '@printhub/shared';
import { groupSlots, slotLabel, unitReadings } from '../../lib/filament';

/**
 * Filament by source (each AMS unit, toolheads, external spool): the real colour, material and brand, how much is
 * left, which slot is feeding right now, and each AMS unit's humidity and temperature. Swatch colours come from
 * the printer, so they are inline.
 */
export function SlotsPanel({ slots, tools = [], units = [] }: { slots: FilamentSlot[]; tools?: Tool[]; units?: FilamentUnit[] }) {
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
                    {pct !== null && (
                      <div className="pd-slot-left">
                        <span className="num">{pct}% left</span>
                        <span className="pd-slot-meter" aria-hidden="true">
                          <span style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
                        </span>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
