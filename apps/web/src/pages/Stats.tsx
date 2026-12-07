import { useState } from 'react';
import { ToggleGroup } from 'radix-ui';
import { useQuery } from '@tanstack/react-query';
import type { StatsGroup, StatsView } from '@printhub/shared';
import { EmptyState } from '../components/EmptyState';
import { FormError } from '../components/Field';
import { ChevronDownIcon } from '../components/Icons';
import { endpoints } from '../lib/api';
import { formatCost } from '../lib/history';
import { queryKeys } from '../lib/session';
import {
  RANGES,
  bucketLabel,
  formatFilament,
  formatHours,
  formatPercent,
  plural,
  useStats,
  type StatsRange,
} from '../lib/stats';

function headline(v: StatsView, words: string): string {
  const t = v.totals;
  const first = [`${plural(t.prints, 'print', 'prints')} ${words}`];
  if (t.successRate !== null) first.push(`${formatPercent(t.successRate)} finished`);
  const filament = `${formatFilament(t.grams)} of filament`;
  return `${first.join(', ')}. ${t.cost === null ? filament : `${filament}, ${formatCost(t.cost, v.currency)}`}.`;
}

const BAR_SLOT = 8;
const BAR_GAP = 2;
const PLOT_H = 100;

/** Prints per day (or per month): one series in the accent, a tooltip and a roomy hover target per bucket. */
function PrintsChart({ days }: { days: StatsView['byDay'] }) {
  const unit = days[0]!.day.length === 7 ? 'month' : 'day';
  const total = days.reduce((n, d) => n + d.prints, 0);
  const max = Math.max(...days.map((d) => d.prints));
  const busiest = days.find((d) => d.prints === max)!;
  const label = `Prints per ${unit}: ${plural(total, 'print', 'prints')} over ${plural(days.length, unit, `${unit}s`)}, busiest ${bucketLabel(busiest.day)} with ${max}.`;
  const slots = Math.max(days.length, 12);
  return (
    <figure className="schart">
      <figcaption className="schart-head">
        <h2 className="panel-title">Prints per {unit}</h2>
        <span className="schart-max num">Most in one {unit}: {max}</span>
      </figcaption>
      <svg
        className="schart-plot"
        viewBox={`0 0 ${slots * BAR_SLOT} ${PLOT_H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={label}
      >
        {days.map((d, i) => {
          const h = max === 0 ? 0 : (d.prints / max) * (PLOT_H - 4);
          return (
            <g key={d.day} data-bucket={d.day} className="schart-slot">
              <title>{`${bucketLabel(d.day)}: ${plural(d.prints, 'print', 'prints')}`}</title>
              <rect className="schart-hit" x={i * BAR_SLOT} y={0} width={BAR_SLOT} height={PLOT_H} />
              {d.prints > 0 && (
                <rect className="schart-bar" x={i * BAR_SLOT + BAR_GAP / 2} y={PLOT_H - h} width={BAR_SLOT - BAR_GAP} height={h} />
              )}
            </g>
          );
        })}
        <line className="schart-base" x1={0} x2={slots * BAR_SLOT} y1={PLOT_H} y2={PLOT_H} />
      </svg>
      <div className="schart-axis" aria-hidden="true">
        <span>{bucketLabel(days[0]!.day)}</span>
        {days.length > 1 && <span>{bucketLabel(days[days.length - 1]!.day)}</span>}
      </div>
    </figure>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="sfig">
      <dt className="sfig-label">{label}</dt>
      <dd className="sfig-value num">{value}</dd>
    </div>
  );
}

function GroupTable({ title, groups, currency, unassigned }: { title: string; groups: StatsGroup[]; currency: string; unassigned?: string }) {
  if (groups.length === 0) return null;
  return (
    <section className="panel stable-wrap" aria-label={title}>
      <h2 className="panel-title stable-title">{title}</h2>
      <div className="stable-scroll">
        <table className="stable" aria-label={title}>
          <thead>
            <tr>
              <th scope="col">{title.replace('By ', '')}</th>
              <th scope="col" className="stable-n">Prints</th>
              <th scope="col" className="stable-n">Finished %</th>
              <th scope="col" className="stable-n">Hours</th>
              <th scope="col" className="stable-n">Filament</th>
              <th scope="col" className="stable-n">Cost</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.id ?? 'none'}>
                <th scope="row" className={g.id === null ? 'stable-muted' : undefined}>
                  {g.id === null && unassigned ? unassigned : g.name}
                </th>
                <td className="stable-n num">{g.prints}</td>
                <td className="stable-n num">{formatPercent(g.successRate)}</td>
                <td className="stable-n num">{formatHours(g.printS)}</td>
                <td className="stable-n num">{formatFilament(g.grams)}</td>
                <td className="stable-n num">{formatCost(g.cost, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function StatsSkeleton() {
  return (
    <div className="skeleton-stack" aria-busy="true" aria-label="Loading stats">
      <span className="skeleton sfig-skel" />
      <span className="skeleton schart-skel" />
      <span className="skeleton" />
    </div>
  );
}

export function Stats() {
  const [range, setRange] = useState<StatsRange>('month');
  const [printerId, setPrinterId] = useState('');
  const stats = useStats(range, printerId);
  const printers = useQuery({ queryKey: queryKeys.printers, queryFn: endpoints.printers });
  const words = RANGES.find((r) => r.id === range)!.words;
  const v = stats.data;
  const hasPrints = v !== undefined && v.totals.prints > 0;

  const controls = (
    <div className="fleet-ctrls stats-ctrls">
      <span className="select-wrap">
        <select className="select" aria-label="Printer" value={printerId} onChange={(e) => setPrinterId(e.target.value)}>
          <option value="">All printers</option>
          {printers.data?.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <ChevronDownIcon size={14} />
      </span>
      <ToggleGroup.Root
        type="single"
        className="seg"
        aria-label="Range"
        value={range}
        onValueChange={(r) => {
          if (r) setRange(r as StatsRange);
        }}
      >
        {RANGES.map((r) => (
          <ToggleGroup.Item key={r.id} value={r.id} className="seg-item">
            {r.label}
          </ToggleGroup.Item>
        ))}
      </ToggleGroup.Root>
    </div>
  );

  let body;
  if (stats.isPending) {
    body = <StatsSkeleton />;
  } else if (stats.isError) {
    body = (
      <div className="panel panel-pad load-error">
        <FormError>{stats.error.message}</FormError>
        <button type="button" className="btn" onClick={() => void stats.refetch()}>
          Try again
        </button>
      </div>
    );
  } else if (!hasPrints) {
    body = <EmptyState title="No prints in this range.">Pick a longer range, or another printer.</EmptyState>;
  } else {
    const t = v.totals;
    body = (
      <>
        <dl className="panel sfigs" role="group" aria-label="Totals">
          <Figure label="Prints" value={String(t.prints)} />
          <Figure label="Finished" value={String(t.finished)} />
          <Figure label="Filament" value={formatFilament(t.grams)} />
          <Figure label="Cost" value={formatCost(t.cost, v.currency)} />
        </dl>
        {v.otherCurrencyPrints > 0 && (
          <p className="stats-note">
            {v.otherCurrencyPrints === 1
              ? '1 print priced in another currency isn’t in the cost.'
              : `${v.otherCurrencyPrints} prints priced in another currency aren’t in the cost.`}
          </p>
        )}
        {v.byDay.length > 0 && (
          <div className="panel panel-pad">
            <PrintsChart days={v.byDay} />
          </div>
        )}
        <GroupTable title="By person" groups={v.byUser} currency={v.currency} unassigned="Outside Printhub (not assigned)" />
        <GroupTable title="By printer" groups={v.byPrinter} currency={v.currency} />
      </>
    );
  }

  return (
    <div className="stats">
      <div className="page-head">
        <div>
          <h1 className={hasPrints ? 'page-title fleet-title' : 'sr-only'}>{hasPrints ? headline(v, words) : 'Stats'}</h1>
          {!hasPrints && <p className="page-lede">What got printed, by whom, and what it cost.</p>}
        </div>
        {controls}
      </div>
      {body}
    </div>
  );
}
