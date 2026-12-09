import type { HotendSample, HotendView } from '@printhub/shared';
import { FormError } from '../../components/Field';
import { endedAgo } from '../../lib/history';
import { formatRuntime, hotendPlace, hotendTitle, placeText, useHotends, withLive, type HotendPlace } from '../../lib/hotends';
import { usePrinter } from '../PrinterDetail';

/** Runtime over time as a small line; the figure beside it says the same in words. */
function RuntimeLine({ history }: { history: HotendSample[] }) {
  // One reading draws no line: leave the space empty until the runtime has moved on.
  if (history.length < 2) return <span className="hot-spark" aria-hidden="true" />;
  const t0 = history[0]!.at;
  const span = Math.max(1, history.at(-1)!.at - t0);
  const values = history.map((s) => s.runtimeS);
  const lo = Math.min(...values);
  const range = Math.max(1, Math.max(...values) - lo);
  const points = history.map((s) => `${(((s.at - t0) / span) * 100).toFixed(2)},${(30 - ((s.runtimeS - lo) / range) * 28).toFixed(2)}`).join(' ');
  return (
    <svg className="hot-spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={points} fill="none" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function HotendRow({ hotend, place }: { hotend: HotendView; place: HotendPlace }) {
  return (
    <li className="hot-row">
      <i
        className={`hot-sw${hotend.colorHex ? '' : ' hot-sw-none'}`}
        style={hotend.colorHex ? { background: hotend.colorHex } : undefined}
        aria-hidden="true"
      />
      <div className="hot-main">
        <span className="hot-name">{hotendTitle(hotend)}</span>
        <span className="hot-sub">
          <span>{placeText(place)}</span>
          <span className="mono">{hotend.serial}</span>
          {hotend.filamentId && <span>Last filament {hotend.filamentId}</span>}
          {place.kind === 'gone' || place.kind === 'offline' ? <span>Seen {endedAgo(hotend.lastSeenAt)}</span> : null}
        </span>
      </div>
      <RuntimeLine history={hotend.history} />
      <div className="hot-time">
        <b className="num">{formatRuntime(hotend.runtimeS)}</b>
        <span>runtime</span>
      </div>
    </li>
  );
}

/**
 * The printer's hotends by serial number, most used first, with each one's runtime from its own counter. A hotend
 * keeps its history when it moves between the nozzle and the rack, or leaves the printer.
 */
export function HotendsPanel() {
  const { printer, snapshot } = usePrinter();
  const live = snapshot && snapshot.state !== 'offline' ? snapshot.hotends : null;
  const hotends = useHotends(printer.id, printer.driver === 'bambu' || (live?.length ?? 0) > 0, live?.map((h) => h.serial) ?? []);
  const tools = snapshot?.tools ?? [];

  if (hotends.isPending) return null;
  if (hotends.isError) {
    return (
      <section className="hot" aria-labelledby="hotends-title">
        <h2 className="tab-title hot-title" id="hotends-title">Hotends</h2>
        <FormError>{hotends.error.message}</FormError>
      </section>
    );
  }
  if (hotends.data.length === 0) return null;

  const rows = hotends.data.map((h) => withLive(h, live));
  const since = Math.min(...rows.map((h) => h.firstSeenAt));
  const raw = rows.filter((h) => h.raw.tm !== null || h.raw.wear !== null || h.raw.stat !== null);
  return (
    <section className="hot" aria-labelledby="hotends-title">
      <h2 className="tab-title hot-title" id="hotends-title">Hotends</h2>
      <p className="hot-lede">
        Runtime comes from each hotend’s own counter, so it follows the hotend between the nozzle and the rack. History
        since {new Date(since).toLocaleDateString(undefined, { dateStyle: 'medium' })}.
      </p>
      <ul className="hot-list">
        {rows.map((h) => (
          <HotendRow key={h.serial} hotend={h} place={hotendPlace(h, live, tools)} />
        ))}
      </ul>
      {raw.length > 0 && (
        <details className="hot-raw">
          <summary>Other values the printer reports</summary>
          <p className="hot-lede">Bambu doesn’t document these, so they are shown exactly as reported.</p>
          <table className="hot-raw-t">
            <thead>
              <tr>
                <th scope="col">Serial number</th>
                <th scope="col">tm</th>
                <th scope="col">wear</th>
                <th scope="col">stat</th>
              </tr>
            </thead>
            <tbody>
              {raw.map((h) => (
                <tr key={h.serial}>
                  <td className="mono">{h.serial}</td>
                  <td className="num">{h.raw.tm ?? '—'}</td>
                  <td className="num">{h.raw.wear ?? '—'}</td>
                  <td className="num">{h.raw.stat ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}
