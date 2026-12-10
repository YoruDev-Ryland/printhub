import { useState } from 'react';
import type { BedMesh } from '@printhub/shared';

/** Signed millimetres the way a feeler gauge is read: "+0.042", "−0.110", "0.000". */
export function signedMm(v: number): string {
  const s = Math.abs(v).toFixed(3);
  if (Number(s) === 0) return s;
  return `${v > 0 ? '+' : '−'}${s}`;
}

export function meshStats(mesh: BedMesh): { min: number; max: number; range: number } {
  const all = mesh.points.flat();
  const min = Math.min(...all);
  const max = Math.max(...all);
  return { min, max, range: max - min };
}

/** Columns up to which each cell has room for its own number. */
const LABEL_MAX_COLS = 7;

/**
 * The bed's height map, seen from above with the front of the printer at the bottom. Colour shows which way a
 * point is off (blue low, red high, neutral flat), scaled to the furthest point either way.
 */
export function BedMeshPanel({ mesh }: { mesh: BedMesh }) {
  const [at, setAt] = useState<{ r: number; c: number } | null>(null);
  const { min, max, range } = meshStats(mesh);
  const extent = Math.max(Math.abs(min), Math.abs(max), 0.001);
  const rows = mesh.points.length;
  const cols = mesh.points[0]!.length;
  const labelled = cols <= LABEL_MAX_COLS;
  const xAt = (c: number) => mesh.min[0] + ((mesh.max[0] - mesh.min[0]) * c) / (cols - 1);
  const yAt = (r: number) => mesh.min[1] + ((mesh.max[1] - mesh.min[1]) * r) / (rows - 1);
  // Back of the bed first, so the picture's bottom edge is the edge nearest you.
  const order = mesh.points.map((_, r) => r).reverse();
  const picked = at ? mesh.points[at.r]![at.c]! : null;

  return (
    <section className="panel panel-pad" aria-label="Bed mesh">
      <h2 className="pd-h2">
        Bed mesh
        {mesh.profile && <span>{mesh.profile}</span>}
      </h2>
      <div className="mesh-head">
        <p className="mesh-range">
          <b className="num">{range.toFixed(3)}</b> mm between the lowest and highest point
        </p>
        <p className="mesh-ends num">
          {signedMm(min)} to {signedMm(max)}
        </p>
      </div>
      <table className="mesh" role="table" style={{ ['--cols' as string]: cols }} onMouseLeave={() => setAt(null)}>
        <caption className="sr-only" role="caption">
          Height of each probed point in millimetres, back of the bed first, left to right. {rows} by {cols} points.
        </caption>
        <tbody role="rowgroup">
          {order.map((r) => (
            <tr key={r} role="row">
              {mesh.points[r]!.map((v, c) => {
                const share = Math.round((Math.abs(v) / extent) * 100);
                return (
                  <td
                    key={c}
                    role="cell"
                    className={`mesh-cell num${v < 0 ? ' mesh-low' : ''}${share > 55 ? ' mesh-strong' : ''}`}
                    style={{ ['--share' as string]: `${share}%` }}
                    tabIndex={0}
                    aria-label={`${signedMm(v)} millimetres at X ${Math.round(xAt(c))}, Y ${Math.round(yAt(r))}`}
                    onMouseEnter={() => setAt({ r, c })}
                    onFocus={() => setAt({ r, c })}
                    onBlur={() => setAt(null)}
                  >
                    {labelled ? signedMm(v) : ''}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mesh-foot">
        <span className="mesh-key" aria-hidden="true">
          <i className="num">{signedMm(-extent)}</i>
          <span className="mesh-ramp" />
          <i className="num">{signedMm(extent)}</i>
        </span>
        <span className="mesh-readout num" aria-live="off">
          {at && picked !== null ? `${signedMm(picked)} mm at X ${Math.round(xAt(at.c))}, Y ${Math.round(yAt(at.r))}` : 'Front of the bed at the bottom'}
        </span>
      </div>
    </section>
  );
}
