import type { PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { groupSlots, slotLabel, unitReadings } from '../lib/filament';

type Row = PrinterSummary & { snapshot: PrinterSnapshot | null };

/**
 * Every printer's loaded filament in one table: where it is, colour, material and brand, how much is left, and each
 * AMS unit's humidity and temperature on its first row. Printers that report no filament are left out.
 */
export function FilamentOverview({ printers }: { printers: Row[] }) {
  const shown = printers.filter((p) => p.snapshot && p.snapshot.state !== 'offline' && p.snapshot.slots.length > 0);
  if (shown.length === 0) return null;
  return (
    <section className="fil" aria-labelledby="filament-title">
      <h2 className="grp" id="filament-title">
        Filament <span>· loaded in every printer</span>
      </h2>
      <div className="fil-wrap">
        <table className="fil-t">
          <thead>
            <tr>
              <th scope="col">Slot</th>
              <th scope="col">Filament</th>
              <th scope="col" className="fil-n">
                Left
              </th>
              <th scope="col">AMS</th>
            </tr>
          </thead>
          {shown.map((p) => {
            const snap = p.snapshot!;
            return (
              <tbody key={p.id}>
                <tr className="fil-printer">
                  <th scope="rowgroup" colSpan={4}>
                    {p.name}
                  </th>
                </tr>
                {groupSlots(snap.slots).flatMap((g) =>
                  g.slots.map((slot, i) => {
                    const readings = i === 0 && g.unit !== null ? unitReadings(snap.filamentUnits.find((u) => u.unit === g.unit)) : null;
                    const empty = slot.material === null;
                    return (
                      <tr key={slot.id} className={empty ? 'fil-empty' : undefined}>
                        <th scope="row">
                          {g.name} · {slotLabel(slot, i)}
                        </th>
                        <td>
                          <span className="fil-what">
                            <i
                              className={slot.colorHex ? undefined : 'fil-sw-none'}
                              style={slot.colorHex ? { background: slot.colorHex } : undefined}
                              aria-hidden="true"
                            />
                            {empty ? 'Empty' : slot.material}
                            {slot.brand && slot.brand !== slot.material && <span className="fil-brand">{slot.brand}</span>}
                            {slot.active && <em className="fil-use">In use</em>}
                          </span>
                        </td>
                        <td className="fil-n num">{slot.remainingPct !== null ? `${Math.round(slot.remainingPct)}%` : '—'}</td>
                        <td className="fil-env num">{readings ?? ''}</td>
                      </tr>
                    );
                  }),
                )}
              </tbody>
            );
          })}
        </table>
      </div>
    </section>
  );
}
