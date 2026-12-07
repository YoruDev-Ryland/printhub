import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StatsGroup, StatsView } from '@printhub/shared';
import { mockApi, renderApp, signedIn } from './helpers';
import { summary } from './fixtures';

const group = (o: Partial<StatsGroup> = {}): StatsGroup => ({
  id: null,
  name: '',
  prints: 10,
  finished: 9,
  failed: 1,
  cancelled: 0,
  successRate: 0.9,
  printS: 36_000,
  grams: 420,
  cost: 12.5,
  ...o,
});

const view = (o: Partial<StatsView> = {}): StatsView => ({
  from: 0,
  to: 1,
  currency: 'USD',
  otherCurrencyPrints: 0,
  totals: group({ prints: 38, finished: 35, failed: 3, successRate: 35 / 38, grams: 1400, cost: 31.2 }),
  byUser: [group({ id: 'u2', name: 'sam', prints: 30, successRate: 1, cost: 20 }), group({ id: null, name: '', prints: 8, successRate: 0.5, cost: null })],
  byPrinter: [group({ id: 'p1', name: 'H2C', prints: 38 })],
  byDay: [
    { day: '2026-12-01', prints: 2, grams: 40 },
    { day: '2026-12-02', prints: 0, grams: 0 },
    { day: '2026-12-03', prints: 5, grams: 120 },
  ],
  ...o,
});

const queries = () =>
  (globalThis.fetch as unknown as { mock: { calls: [RequestInfo | URL][] } }).mock.calls
    .map(([u]) => new URL(String(u), 'http://x'))
    .filter((u) => u.pathname === '/api/stats')
    .map((u) => u.searchParams);

function setup(stats: () => { status: number; body: unknown } = () => ({ status: 200, body: view() })) {
  return mockApi({
    ...signedIn(false),
    'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'H2C')] }),
    'GET /api/stats': stats,
  });
}

describe('Stats page', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 15, 14, 30) });
  });
  afterEach(() => vi.useRealTimers());

  it('asks for this month in the browser’s local time by default', async () => {
    setup();
    renderApp('/stats');
    await screen.findByText(/38 prints this month/);
    const q = queries()[0]!;
    expect(Number(q.get('from'))).toBe(new Date(2026, 11, 1).getTime());
    expect(Number(q.get('to'))).toBe(new Date(2027, 0, 1).getTime());
    expect(q.has('printerId')).toBe(false);
  });

  it('changes the query with the preset and the printer', async () => {
    setup();
    renderApp('/stats');
    await screen.findByText(/this month/);
    const user = userEvent.setup({ advanceTimers: () => {} });
    await user.click(screen.getByRole('radio', { name: 'Last 30 days' }));
    await waitFor(() => expect(queries().length).toBe(2));
    expect(Number(queries()[1]!.get('from'))).toBe(new Date(2026, 10, 16).getTime());
    expect(Number(queries()[1]!.get('to'))).toBe(new Date(2026, 11, 16).getTime());
    await user.click(screen.getByRole('radio', { name: 'All time' }));
    await waitFor(() => expect(queries().length).toBe(3));
    expect(queries()[2]!.get('from')).toBe('0');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Printer' }), 'p1');
    await waitFor(() => expect(queries().length).toBe(4));
    expect(queries()[3]!.get('printerId')).toBe('p1');
  });

  it('words the headline for the range, with and without cost', async () => {
    setup();
    const { unmount } = renderApp('/stats');
    expect(await screen.findByRole('heading', { level: 1, name: '38 prints this month, 92% finished. 1.4 kg of filament, $31.20.' })).toBeInTheDocument();
    await userEvent.setup({ advanceTimers: () => {} }).click(screen.getByRole('radio', { name: 'This year' }));
    expect(await screen.findByRole('heading', { level: 1, name: /38 prints this year/ })).toBeInTheDocument();
    unmount();

    setup(() => ({ status: 200, body: view({ totals: group({ prints: 1, finished: 1, successRate: 1, grams: 82, cost: null }) }) }));
    renderApp('/stats');
    expect(await screen.findByRole('heading', { level: 1, name: '1 print this month, 100% finished. 82 g of filament.' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Totals' })).toHaveTextContent('—');
  });

  it('shows the totals row', async () => {
    setup();
    renderApp('/stats');
    const totals = await screen.findByRole('group', { name: 'Totals' });
    expect(totals).toHaveTextContent('38');
    expect(totals).toHaveTextContent('35');
    expect(totals).toHaveTextContent('1.4 kg');
    expect(totals).toHaveTextContent('$31.20');
  });

  it('notes prints priced in another currency only when there are some', async () => {
    setup(() => ({ status: 200, body: view({ otherCurrencyPrints: 1 }) }));
    const { unmount } = renderApp('/stats');
    expect(await screen.findByText('1 print priced in another currency isn’t in the cost.')).toBeInTheDocument();
    unmount();
    setup(() => ({ status: 200, body: view({ otherCurrencyPrints: 3 }) }));
    renderApp('/stats');
    expect(await screen.findByText('3 prints priced in another currency aren’t in the cost.')).toBeInTheDocument();
  });

  it('has no currency note by default', async () => {
    setup();
    renderApp('/stats');
    await screen.findByText(/38 prints/);
    expect(screen.queryByText(/another currency/)).toBeNull();
  });

  it('lists people and printers, with the unassigned row and dashes for missing values', async () => {
    setup();
    renderApp('/stats');
    const people = await screen.findByRole('table', { name: 'By person' });
    expect(within(people).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['person', 'Prints', 'Finished %', 'Hours', 'Filament', 'Cost']);
    const sam = within(people).getByRole('row', { name: /sam/ });
    expect(sam).toHaveTextContent('30');
    expect(sam).toHaveTextContent('100%');
    expect(sam).toHaveTextContent('$20.00');
    const outside = within(people).getByRole('row', { name: /Outside Printhub \(not assigned\)/ });
    expect(outside).toHaveTextContent('50%');
    expect(outside).toHaveTextContent('—');
    expect(outside).not.toHaveTextContent('0.00');
    const printers = screen.getByRole('table', { name: 'By printer' });
    expect(within(printers).getByRole('row', { name: /H2C/ })).toHaveTextContent('10.0 h');
  });

  it('shows the empty state when nothing was printed', async () => {
    setup(() => ({
      status: 200,
      body: view({ totals: group({ prints: 0, finished: 0, failed: 0, successRate: null, grams: 0, cost: null }), byUser: [], byPrinter: [], byDay: [] }),
    }));
    renderApp('/stats');
    expect(await screen.findByText('No prints in this range.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows an error and retries', async () => {
    let fail = true;
    setup(() => (fail ? { status: 500, body: { error: 'Boom' } } : { status: 200, body: view() }));
    renderApp('/stats');
    expect(await screen.findByText('Boom')).toBeInTheDocument();
    fail = false;
    await userEvent.setup({ advanceTimers: () => {} }).click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/38 prints this month/)).toBeInTheDocument();
  });

  it('draws one bar slot per bucket with an accessible summary and tooltips', async () => {
    setup();
    renderApp('/stats');
    const chart = await screen.findByRole('img', { name: /Prints per day/ });
    expect(chart.getAttribute('aria-label')).toMatch(/7 prints/);
    expect(chart.getAttribute('aria-label')).toMatch(/busiest/i);
    const slots = chart.querySelectorAll('[data-bucket]');
    expect(slots).toHaveLength(3);
    expect(slots[2]!.querySelector('title')!.textContent).toMatch(/Dec 3.*5 prints/);
    expect(slots[0]!.querySelector('title')!.textContent).toMatch(/2 prints/);
    expect(slots[1]!.querySelector('title')!.textContent).toMatch(/0 prints/);
  });

  it('charts months when the buckets are months', async () => {
    setup(() => ({
      status: 200,
      body: view({ byDay: [{ day: '2026-10', prints: 4, grams: 1 }, { day: '2026-11', prints: 1, grams: 1 }] }),
    }));
    renderApp('/stats');
    const chart = await screen.findByRole('img', { name: /Prints per month/ });
    expect(chart.querySelectorAll('[data-bucket]')).toHaveLength(2);
    expect(chart.querySelector('title')!.textContent).toMatch(/Oct 2026.*4 prints/);
  });
});
