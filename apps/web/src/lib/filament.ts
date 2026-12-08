import type { FilamentSlot, FilamentUnit } from '@printhub/shared';

/** "AMS 1", "Toolheads", "External". */
export function sourceName(slot: FilamentSlot): string {
  switch (slot.source.kind) {
    case 'ams':
      return `AMS ${slot.source.unit + 1}`;
    case 'toolhead':
      return 'Toolheads';
    case 'external':
      return 'External';
  }
}

/** "Humidity 29%" (or "Humidity 2 of 5" from older units, 1 being dry); null when the unit reports neither. */
export function humidityText(u: FilamentUnit): string | null {
  if (u.humidityPct !== null) return `Humidity ${u.humidityPct}%`;
  if (u.humidityLevel !== null) return `Humidity ${u.humidityLevel} of 5`;
  return null;
}

/** "Humidity 29% · 44 °C"; null when the unit reports nothing. */
export function unitReadings(u: FilamentUnit | undefined): string | null {
  if (!u) return null;
  const parts = [humidityText(u), u.tempC !== null ? `${u.tempC} °C` : null].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** Slots grouped by where they are (each AMS unit, the toolheads, the external spool), in report order. */
export function groupSlots(slots: FilamentSlot[]): { key: string; name: string; unit: number | null; slots: FilamentSlot[] }[] {
  const groups = new Map<string, { key: string; name: string; unit: number | null; slots: FilamentSlot[] }>();
  for (const s of slots) {
    const key = s.source.kind === 'ams' ? `ams-${s.source.unit}` : s.source.kind;
    const g = groups.get(key) ?? { key, name: sourceName(s), unit: s.source.kind === 'ams' ? s.source.unit : null, slots: [] };
    g.slots.push(s);
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** "Slot 3" within its group, or "Spool" for an external one. */
export const slotLabel = (slot: FilamentSlot, indexInGroup: number): string =>
  slot.source.kind === 'external' ? 'Spool' : `Slot ${indexInGroup + 1}`;
