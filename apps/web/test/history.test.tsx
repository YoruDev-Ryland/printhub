import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HistoryEntry, HistoryPage } from '@printhub/shared';
import { mockApi, renderApp, signedIn } from './helpers';
import { summary } from './fixtures';

const entry = (id: string, o: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id,
  printerId: 'p1',
  printer: { id: 'p1', name: 'H2C' },
  status: 'finished',
  fileName: `${id}.gcode.3mf`,
  plate: 1,
  user: { id: 'u2', username: 'sam' },
  createdAt: 1,
  startedAt: Date.now() - 5_000_000,
  endedAt: Date.now() - 3_600_000,
  error: null,
  hasThumbnail: true,
  hasPhoto: false,
  source: 'printhub',
  progressPct: 100,
  usedG: 38,
  cost: 1.25,
  costPartial: false,
  currency: 'USD',
  timelapse: null,
  durationS: 5040,
  filaments: [{ material: 'PLA', colorHex: '#d62828' }],
  canAssign: false,
  ...o,
});

const page = (entries: HistoryEntry[], nextCursor: string | null = null): { status: number; body: HistoryPage } => ({
  status: 200,
  body: { entries, nextCursor },
});

const directory = [
  { id: 'u1', username: 'robin' },
  { id: 'u2', username: 'sam' },
];

function setup(history: (query: URLSearchParams) => ReturnType<typeof page>, extra = {}) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'H2C')] }),
    'GET /api/users/directory': () => ({ status: 200, body: directory }),
    ...extra,
    'GET /api/history': () => history(new URLSearchParams(lastSearch())),
  });
  return api;
}
// The mock only sees the path, so read the query from the fetch call itself.
const lastSearch = () => {
  const calls = (globalThis.fetch as unknown as { mock: { calls: [RequestInfo | URL][] } }).mock.calls;
  const hist = calls.filter(([u]) => String(u).startsWith('/api/history'));
  return new URL(String(hist[hist.length - 1]![0]), 'http://x').search;
};
const historyUrls = () =>
  (globalThis.fetch as unknown as { mock: { calls: [RequestInfo | URL][] } }).mock.calls
    .map(([u]) => String(u))
    .filter((u) => u.startsWith('/api/history'));

describe('History page', () => {
  it('shows each outcome label, the dash for missing grams and cost, and the partial marker', async () => {
    setup(() =>
      page([
        entry('a', { status: 'finished' }),
        entry('b', { status: 'failed', usedG: null, cost: null, currency: null }),
        entry('c', { status: 'cancelled', cost: 2.5, costPartial: true }),
        entry('d', { status: 'start_failed', user: null, source: 'outside' }),
      ]),
    );
    renderApp('/history');
    expect(await screen.findByText('Every print on the printers you can see.')).toBeInTheDocument();
    const a = await screen.findByRole('listitem', { name: 'a.gcode.3mf' });
    expect(within(a).getByText('Finished')).toBeInTheDocument();
    expect(a).toHaveTextContent('38 g');
    expect(a).toHaveTextContent('$1.25');
    expect(a).toHaveTextContent('1 h 24 min');
    expect(a).toHaveTextContent('H2C');
    const b = screen.getByRole('listitem', { name: 'b.gcode.3mf' });
    expect(within(b).getByText('Failed')).toBeInTheDocument();
    expect(within(b).getByLabelText('Filament used')).toHaveTextContent('—');
    expect(within(b).getByLabelText('Cost')).toHaveTextContent('—');
    const c = screen.getByRole('listitem', { name: 'c.gcode.3mf' });
    expect(within(c).getByText('Cancelled')).toBeInTheDocument();
    expect(within(c).getByTitle('Some filaments have no price')).toHaveTextContent('*');
    const d = screen.getByRole('listitem', { name: 'd.gcode.3mf' });
    expect(within(d).getByText('Didn’t start')).toBeInTheDocument();
    expect(within(d).getByText('Outside Printhub')).toBeInTheDocument();
  });

  it('refetches with the query string when a filter changes', async () => {
    setup(() => page([entry('a')]));
    renderApp('/history');
    await screen.findByRole('listitem', { name: 'a.gcode.3mf' });
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Outcome'), 'Failed');
    await waitFor(() => expect(historyUrls().at(-1)).toContain('outcome=failed'));
    await user.selectOptions(screen.getByLabelText('Person'), 'Not assigned');
    await waitFor(() => expect(historyUrls().at(-1)).toContain('userId=none'));
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Printer' }), 'H2C');
    await waitFor(() => expect(historyUrls().at(-1)).toContain('printerId=p1'));
  });

  it('sends the date range, with the end day counted whole', async () => {
    setup(() => page([entry('a')]));
    renderApp('/history');
    await screen.findByRole('listitem', { name: 'a.gcode.3mf' });
    await userEvent.type(screen.getByLabelText('From'), '2026-03-01');
    await userEvent.type(screen.getByLabelText('To'), '2026-03-31');
    await waitFor(() => {
      const q = new URL(historyUrls().at(-1)!, 'http://x').searchParams;
      expect(Number(q.get('from'))).toBe(new Date(2026, 2, 1).getTime());
      expect(Number(q.get('to'))).toBe(new Date(2026, 3, 1).getTime());
    });
  });

  it('shows a dash for a Printhub print with no user', async () => {
    setup(() => page([entry('a', { user: null })]));
    renderApp('/history');
    const row = await screen.findByRole('listitem', { name: 'a.gcode.3mf' });
    expect(within(row).queryByText('Outside Printhub')).not.toBeInTheDocument();
  });

  it('keeps the list and offers a retry when Load more fails', async () => {
    let fail = false;
    setup(() => (lastSearch().includes('cursor=c1') && fail ? { status: 500, body: undefined as never } : lastSearch().includes('cursor=c1') ? page([entry('b')]) : page([entry('a')], 'c1')));
    renderApp('/history');
    await screen.findByRole('listitem', { name: 'a.gcode.3mf' });
    fail = true;
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('listitem', { name: 'a.gcode.3mf' })).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('listitem', { name: 'b.gcode.3mf' })).toBeInTheDocument();
  });

  it('loads more from the cursor and appends', async () => {
    setup(() => (lastSearch().includes('cursor=c1') ? page([entry('b')]) : page([entry('a')], 'c1')));
    renderApp('/history');
    await screen.findByRole('listitem', { name: 'a.gcode.3mf' });
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('listitem', { name: 'b.gcode.3mf' })).toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'a.gcode.3mf' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('assigns an outside print and updates the row', async () => {
    const outside = entry('o', { user: null, source: 'outside', canAssign: true, cost: null });
    const assigned = { ...outside, user: { id: 'u2', username: 'sam' } };
    let current = outside;
    const api = setup(() => page([current]), {
      'PATCH /api/jobs/o': () => {
        current = assigned;
        return { status: 200, body: assigned };
      },
    });
    renderApp('/history');
    const row = await screen.findByRole('listitem', { name: 'o.gcode.3mf' });
    expect(within(row).getByText('Outside Printhub')).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: /Assign/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'sam' }));
    await waitFor(() => expect(within(row).queryByText('Outside Printhub')).not.toBeInTheDocument());
    expect(within(row).getByText('sam')).toBeInTheDocument();
    expect(api.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ userId: 'u2' });
  });

  it('an assignment refreshes the list and the stats', async () => {
    const outside = entry('o', { user: null, source: 'outside', canAssign: true, cost: null });
    let assigned = false;
    setup((q) => page(q.get('userId') === 'none' && assigned ? [] : [outside]), {
      'PATCH /api/jobs/o': () => {
        assigned = true;
        return { status: 200, body: { ...outside, user: { id: 'u2', username: 'sam' } } };
      },
    });
    const { queryClient } = renderApp('/history');
    queryClient.setQueryData(['stats', 'month', ''], { prints: 1 });
    const user = userEvent.setup();
    await screen.findByRole('listitem', { name: 'o.gcode.3mf' });
    await user.selectOptions(screen.getByLabelText('Person'), 'Not assigned');
    await waitFor(() => expect(historyUrls().at(-1)).toContain('userId=none'));
    const row = await screen.findByRole('listitem', { name: 'o.gcode.3mf' });
    await user.click(within(row).getByRole('button', { name: /Assign/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'sam' }));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'o.gcode.3mf' })).not.toBeInTheDocument());
    expect(queryClient.getQueryState(['stats', 'month', ''])?.isInvalidated).toBe(true);
  });

  it('shows the server message when an assignment is refused', async () => {
    const outside = entry('o', { user: null, source: 'outside', canAssign: true });
    setup(() => page([outside]), {
      'PATCH /api/jobs/o': () => ({ status: 409, body: { error: "That person can't see this printer" } }),
    });
    renderApp('/history');
    const row = await screen.findByRole('listitem', { name: 'o.gcode.3mf' });
    await userEvent.click(within(row).getByRole('button', { name: /Assign/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'robin' }));
    expect(await within(row).findByText("That person can't see this printer")).toBeInTheDocument();
  });

  it('has two empty states', async () => {
    setup(() => page([]));
    renderApp('/history');
    expect(await screen.findByText('No prints yet.')).toBeInTheDocument();
    expect(screen.getByText('Finished, failed and cancelled prints show up here.')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Outcome'), 'Failed');
    expect(await screen.findByText('No prints match these filters.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('No prints yet.')).toBeInTheDocument();
  });

  it('offers a retry when loading fails', async () => {
    let fail = true;
    setup(() => (fail ? { status: 500, body: undefined as never } : page([entry('a')])));
    renderApp('/history');
    const retry = await screen.findByRole('button', { name: 'Try again' });
    fail = false;
    await userEvent.click(retry);
    expect(await screen.findByRole('listitem', { name: 'a.gcode.3mf' })).toBeInTheDocument();
  });
});

describe('printer History tab', () => {
  it('fixes the printer, hides the printer filter and column', async () => {
    setup(() => page([entry('a')]));
    renderApp('/printers/p1/history');
    const row = await screen.findByRole('listitem', { name: 'a.gcode.3mf' });
    expect(screen.queryByLabelText('Printer')).not.toBeInTheDocument();
    expect(within(row).queryByText('H2C')).not.toBeInTheDocument();
    expect(historyUrls().at(-1)).toContain('printerId=p1');
  });
});
