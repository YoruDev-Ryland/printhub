import type { FilamentSlot, Tool } from '@printhub/shared';

function groupName(slot: FilamentSlot): string {
  switch (slot.source.kind) {
    case 'ams':
      return `AMS ${slot.source.unit + 1}`;
    case 'toolhead':
      return 'Toolheads';
    case 'external':
      return 'External';
  }
}

/**
 * Filament by source (each AMS unit, toolheads, external spool): the real colour, material, how much is
 * left, and which slot is feeding right now. Swatch colours come from the printer, so they are inline.
 */
export function SlotsPanel({ slots, tools = [] }: { slots: FilamentSlot[]; tools?: Tool[] }) {
  // Which nozzle a slot feeds is only worth saying when there is a choice of two.
  const feeds = (slot: FilamentSlot) =>
    tools.length > 1 && slot.feedsTool !== null ? tools.find((t) => t.index === slot.feedsTool)?.label ?? null : null;
  const groups = new Map<string, { name: string; slots: FilamentSlot[] }>();
  for (const s of slots) {
    const key = s.source.kind === 'ams' ? `ams-${s.source.unit}` : s.source.kind;
    const g = groups.get(key) ?? { name: groupName(s), slots: [] };
    g.slots.push(s);
    groups.set(key, g);
  }

  return (
    <section className="panel panel-pad" aria-label="Filament">
      <h2 className="pd-h2">Filament</h2>
      {slots.length === 0 && <p className="pd-muted">This printer doesn’t report its filament.</p>}
      {[...groups.entries()].map(([key, g]) => (
        <div key={key} className="pd-slotgrp">
          {groups.size > 1 && <h3 className="pd-slotgrp-t">{g.name}</h3>}
          <ul className="pd-slots" aria-label={g.name}>
            {g.slots.map((slot, i) => (
              <li key={slot.id} className={`pd-slot${slot.active ? ' pd-slot-act' : ''}`}>
                <i
                  className={slot.colorHex ? undefined : 'pd-slot-empty'}
                  style={slot.colorHex ? { background: slot.colorHex } : undefined}
                  aria-hidden="true"
                />
                <b>{slot.material ?? 'Unknown'}</b>
                <span>{slot.source.kind === 'external' ? 'Spool' : `Slot ${i + 1}`}</span>
                {slot.remainingPct !== null && <span className="num">{Math.round(slot.remainingPct)}% left</span>}
                {feeds(slot) && <span className="pd-slot-feeds">→ {feeds(slot)}</span>}
                {slot.active && <em className="pd-slot-use">In use</em>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
