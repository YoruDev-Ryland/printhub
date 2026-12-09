import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { PrintObject } from '@printhub/shared';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { FormError } from '../../components/Field';
import { endpoints } from '../../lib/api';

/** Slicers name parts "Cube.stl_id_3_copy_0": the file name is the part worth reading. */
export function partLabel(name: string): string {
  const m = /^(.*?)(?:[._]stl)?_id_\d+_copy_(\d+)$/i.exec(name);
  if (!m) return name.replace(/_/g, ' ');
  const copy = Number(m[2]);
  return `${m[1]!.replace(/_/g, ' ')}${copy > 0 ? ` (copy ${copy + 1})` : ''}`;
}

/** Where the parts sit on the bed, seen from above with the front of the printer at the bottom. */
function BedMap({ objects, lit }: { objects: PrintObject[]; lit: string | null }) {
  const boxes = objects.filter((o) => o.box !== null);
  if (boxes.length < 2) return null;
  const minX = Math.min(...boxes.map((o) => o.box![0]));
  const minY = Math.min(...boxes.map((o) => o.box![1]));
  const maxX = Math.max(...boxes.map((o) => o.box![2]));
  const maxY = Math.max(...boxes.map((o) => o.box![3]));
  const pad = Math.max(maxX - minX, maxY - minY) * 0.06 + 1;
  const w = maxX - minX + pad * 2;
  const h = maxY - minY + pad * 2;
  return (
    <svg className="parts-map" viewBox={`0 0 ${w} ${h}`} role="img" aria-label="Where the parts sit on the bed">
      {boxes.map((o) => {
        const [x1, y1, x2, y2] = o.box!;
        const cls = `parts-rect${o.excluded ? ' parts-rect-out' : ''}${o.current ? ' parts-rect-now' : ''}${lit === o.name ? ' parts-rect-lit' : ''}`;
        // The bed's y axis points away from the viewer; the picture's points down.
        return <rect key={o.name} className={cls} x={x1 - minX + pad} y={maxY - y2 + pad} width={Math.max(x2 - x1, 0.5)} height={Math.max(y2 - y1, 0.5)} rx={0.8} />;
      })}
    </svg>
  );
}

/**
 * The parts of the running print. One that has come loose or failed can be left out while the rest carries on.
 * Shown only when there is a choice: a single part is just the print.
 */
export function PartsPanel({ printerId, objects, canExclude }: { printerId: string; objects: PrintObject[]; canExclude: boolean }) {
  const [lit, setLit] = useState<string | null>(null);
  const [asking, setAsking] = useState<PrintObject | null>(null);
  const exclude = useMutation({ mutationFn: (name: string) => endpoints.command(printerId, { kind: 'excludeObject', name }) });
  if (objects.length < 2) return null;
  const left = objects.filter((o) => !o.excluded).length;

  return (
    <section className="panel panel-pad" aria-label="Parts">
      <h2 className="pd-h2">
        Parts
        <span className="num">
          {left} of {objects.length} printing
        </span>
      </h2>
      <BedMap objects={objects} lit={lit} />
      {exclude.isError && <FormError>{exclude.error.message}</FormError>}
      <ul className="parts">
        {objects.map((o) => (
          <li
            key={o.name}
            className={`parts-row${o.excluded ? ' parts-row-out' : ''}`}
            onMouseEnter={() => setLit(o.name)}
            onMouseLeave={() => setLit(null)}
          >
            <span className="parts-name" title={o.name}>
              {partLabel(o.name)}
            </span>
            {o.excluded ? (
              <span className="parts-state">Left out</span>
            ) : (
              <>
                {o.current && <em className="pd-slot-use">Printing</em>}
                {canExclude && left > 1 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={exclude.isPending}
                    onFocus={() => setLit(o.name)}
                    onBlur={() => setLit(null)}
                    onClick={() => setAsking(o)}
                  >
                    Leave out
                  </button>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(o) => !o && setAsking(null)}
        title={`Leave out ${asking ? partLabel(asking.name) : ''}?`}
        description="The printer skips this part for the rest of the print. It can’t be brought back."
        confirmLabel="Leave it out"
        onConfirm={() => {
          if (asking) exclude.mutate(asking.name);
          setAsking(null);
        }}
      />
    </section>
  );
}
