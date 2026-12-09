import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { JobView, PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { snapshot, summary } from './fixtures';
import { sortPrinters } from '../src/lib/fleet';

afterEach(() => vi.unstubAllGlobals());

const printingJob = (printerId: string, username: string): JobView => ({
  id: `job-${printerId}`,
  printerId,
  status: 'printing',
  fileName: 'gridfinity.gcode',
  plate: 1,
  user: { id: username === 'robin' ? 'u1' : 'u2', username },
  createdAt: 0,
  startedAt: 0,
  endedAt: null,
  error: null,
  hasThumbnail: false,
  hasPhoto: false,
  source: 'printhub', progressPct: null, usedG: null, cost: null, costPartial: false, currency: null, timelapse: null,
});

const RUNOUT = { code: 'AMS_RUNOUT', message: 'Filament ran out in AMS slot 3', action: 'Load filament or switch slots, then resume' };

function fleet(role: PrinterSummary['grant']['role'] = 'owner') {
  const summaries = [summary('c5', 'Creator 5 Pro', 'owner'), summary('h2c', 'Bambu H2C', 'owner'), summary('p2s', 'Bambu P2S', role)];
  const snaps = [
    snapshot('c5', { job: { progressPct: 62, layer: 184, totalLayers: 297, remainingS: 6480, fileName: 'gridfinity.gcode' } }),
    snapshot('h2c', { job: { progressPct: 18, remainingS: 900 } }),
    snapshot('p2s', { state: 'paused', error: RUNOUT, job: { progressPct: 41, remainingS: 106 } }),
  ];
  return { summaries, snaps };
}

async function renderPrinters(summaries: PrinterSummary[], snaps: PrinterSnapshot[], extra: ApiMock = {}) {
  const api = mockApi({ ...signedIn(false), 'GET /api/printers': () => ({ status: 200, body: summaries }), ...extra });
  const utils = renderApp('/printers');
  await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
  const ws = FakeWebSocket.latest();
  act(() => {
    ws.open();
    for (const s of snaps) ws.message({ type: 'snapshot', snapshot: s });
  });
  return { ...api, ...utils, ws };
}

describe('Printers page', () => {
  it('opens the live socket on /api/live', async () => {
    await renderPrinters([], []);
    expect(FakeWebSocket.latest().url).toBe(`ws://${location.host}/api/live`);
  });

  it('headline counts printing and waiting printers', async () => {
    const { summaries, snaps } = fleet();
    await renderPrinters(summaries, snaps);
    const h1 = await screen.findByRole('heading', { level: 1 });
    await vi.waitFor(() => expect(h1).toHaveTextContent('2 of 3 printing. 1 waiting on you.'));
  });

  it('leaves out "waiting on you" when nothing needs attention', async () => {
    const { summaries, snaps } = fleet();
    await renderPrinters(summaries, snaps.slice(0, 2).concat(snapshot('p2s', { state: 'idle', job: null })));
    await vi.waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^2 of 3 printing\.$/));
  });

  it('puts attention printers first, then sorts by time left', async () => {
    const { summaries, snaps } = fleet();
    await renderPrinters(summaries, snaps);
    await vi.waitFor(() =>
      expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual([
        'Bambu P2S',
        'Bambu H2C',
        'Creator 5 Pro',
      ]),
    );
  });

  it('sortPrinters: attention, then printing by time left, then the rest by name', () => {
    const rows = [
      { id: 'a', name: 'Zed', snapshot: snapshot('a', { state: 'idle', job: null }) },
      { id: 'b', name: 'Long', snapshot: snapshot('b', { job: { remainingS: 5000 } }) },
      { id: 'c', name: 'Done', snapshot: snapshot('c', { state: 'finished', bedClear: false }) },
      { id: 'd', name: 'Short', snapshot: snapshot('d', { job: { remainingS: 100 } }) },
      { id: 'e', name: 'Alpha', snapshot: null },
    ];
    expect(sortPrinters(rows).map((r) => r.name)).toEqual(['Done', 'Short', 'Long', 'Alpha', 'Zed']);
  });

  it('shows the attention card with the plain-language problem and Resume for owners', async () => {
    const { summaries, snaps } = fleet();
    const { calls } = await renderPrinters(summaries, snaps, {
      'POST /api/printers/p2s/commands': () => ({ status: 202 }),
    });
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    expect(within(card).getByText('Filament ran out in AMS slot 3.')).toBeInTheDocument();
    expect(within(card).getByText(/Load filament or switch slots, then resume/)).toBeInTheDocument();
    await userEvent.setup().click(within(card).getByRole('button', { name: 'Resume' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'POST', path: '/api/printers/p2s/commands', body: { kind: 'resume' } }),
    );
  });

  it('shows a 409 from a command inline', async () => {
    const { summaries, snaps } = fleet();
    await renderPrinters(summaries, snaps, {
      'POST /api/printers/p2s/commands': () => ({ status: 409, body: { error: 'Cannot resume while printing' } }),
    });
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    await userEvent.setup().click(within(card).getByRole('button', { name: 'Resume' }));
    expect(await within(card).findByText('Cannot resume while printing')).toBeInTheDocument();
  });

  it('hides Resume from operators', async () => {
    const { summaries, snaps } = fleet('operator');
    await renderPrinters(summaries, snaps);
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    expect(within(card).queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
  });

  it('offers "Confirm bed clear" on a finished printer to operators', async () => {
    const { calls } = await renderPrinters(
      [summary('p2s', 'Bambu P2S', 'operator')],
      [snapshot('p2s', { state: 'finished', bedClear: false, job: { progressPct: 100, remainingS: 0 } })],
      { 'POST /api/printers/p2s/commands': () => ({ status: 202 }) },
    );
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    await userEvent.setup().click(within(card).getByRole('button', { name: 'Confirm bed clear' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'POST', path: '/api/printers/p2s/commands', body: { kind: 'confirmBedClear' } }),
    );
  });

  it('does not label read-only printers: that is explained in the printer’s settings', async () => {
    await renderPrinters(
      [summary('x', 'Bambu X1C')],
      [snapshot('x', { capabilities: { ...snapshot('x').capabilities, readOnlyReason: 'Needs Bambu Developer Mode' } })],
    );
    await screen.findByRole('article', { name: 'Bambu X1C' });
    expect(screen.queryByText('Needs Bambu Developer Mode')).not.toBeInTheDocument();
  });

  it('read-only attention printers say where to act instead of offering buttons', async () => {
    const caps = { ...snapshot('x').capabilities, readOnlyReason: 'Needs Bambu Developer Mode' };
    await renderPrinters(
      [summary('x', 'Bambu X1C')],
      [snapshot('x', { state: 'paused', error: RUNOUT, capabilities: caps })],
    );
    const card = await screen.findByRole('article', { name: 'Bambu X1C' });
    expect(within(card).getByText('Resume or cancel this print on the printer.')).toBeInTheDocument();
    expect(within(card).queryByText('Needs Bambu Developer Mode')).not.toBeInTheDocument();
    // only the ⋯ menu (Manage access); no command buttons
    expect(within(card).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['More actions for Bambu X1C']);
    expect(within(card).queryByText(/an owner needs to/i)).not.toBeInTheDocument();
  });

  it('shows progress, layers, time left and who started the job', async () => {
    const { summaries, snaps } = fleet();
    summaries[0] = { ...summaries[0]!, activeJob: printingJob('c5', 'sam') };
    await renderPrinters(summaries, snaps);
    const row = await screen.findByRole('article', { name: 'Creator 5 Pro' });
    await vi.waitFor(() => expect(within(row).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '62'));
    expect(within(row).getByText(/L184\/297/)).toBeInTheDocument();
    expect(within(row).getByText('1h 48m')).toBeInTheDocument();
    expect(within(row).getByText('Started by sam')).toBeInTheDocument();
    // A print without a Printhub job has nobody to name.
    expect(within(await screen.findByRole('article', { name: 'Bambu H2C' })).queryByText(/Started by/)).not.toBeInTheDocument();
  });

  it('cards show who started the job too', async () => {
    const { summaries, snaps } = fleet();
    summaries[0] = { ...summaries[0]!, activeJob: printingJob('c5', 'sam') };
    await renderPrinters(summaries, snaps);
    await userEvent.setup().click(screen.getByRole('radio', { name: 'Cards' }));
    const card = await screen.findByRole('article', { name: 'Creator 5 Pro' });
    expect(within(card).getByText('Started by sam')).toBeInTheDocument();
  });

  it('a printer sending a file says so in its row', async () => {
    const summaries = [{ ...summary('c5', 'Creator 5 Pro'), activeJob: { ...printingJob('c5', 'robin'), status: 'sending' as const } }];
    await renderPrinters(summaries, [snapshot('c5', { state: 'idle', job: null })]);
    const row = await screen.findByRole('article', { name: 'Creator 5 Pro' });
    expect(await within(row).findByText('Sending to the printer…')).toBeInTheDocument();
  });

  it('an operator can resume their own paused job from the attention card, not someone else\'s', async () => {
    const { summaries, snaps } = fleet('operator');
    summaries[2] = { ...summaries[2]!, activeJob: { ...printingJob('p2s', 'robin'), status: 'paused' } };
    const { ws } = await renderPrinters(summaries, snaps);
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    expect(await within(card).findByRole('button', { name: 'Resume' })).toBeInTheDocument();
    act(() => ws.message({ type: 'job', printerId: 'p2s', job: { ...printingJob('p2s', 'sam'), status: 'paused' } }));
    await vi.waitFor(() => expect(within(card).queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument());
  });

  it('offers "Manage access" in the row menu to owners only', async () => {
    const { summaries, snaps } = fleet('viewer');
    await renderPrinters(summaries, snaps);
    const user = userEvent.setup();
    expect(await screen.findByRole('article', { name: 'Bambu P2S' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More actions for Bambu P2S' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'More actions for Creator 5 Pro' }));
    const item = await screen.findByRole('menuitem', { name: 'Manage access' });
    expect(item).toHaveAttribute('href', '/printers/c5/access');
  });

  it('shows the empty state when no printers are shared with you', async () => {
    await renderPrinters([], []);
    expect(await screen.findByText('No printers shared with you yet')).toBeInTheDocument();
  });

  it('shows a non-blocking "Reconnecting…" banner when the socket drops', async () => {
    const { summaries, snaps } = fleet();
    const { ws } = await renderPrinters(summaries, snaps);
    expect(await screen.findByRole('article', { name: 'Creator 5 Pro' })).toBeInTheDocument();
    act(() => ws.serverClose());
    expect(await screen.findByRole('status')).toHaveTextContent('Reconnecting…');
    // the last known state stays on screen
    expect(screen.getByRole('article', { name: 'Creator 5 Pro' })).toBeInTheDocument();
  });

  it('keeps "Manage access" reachable on attention cards, and offers e-stop while paused', async () => {
    const { summaries, snaps } = fleet();
    await renderPrinters(summaries, snaps);
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    await userEvent.setup().click(within(card).getByRole('button', { name: 'More actions for Bambu P2S' }));
    expect(await screen.findByRole('menuitem', { name: 'Manage access' })).toHaveAttribute('href', '/printers/p2s/access');
    expect(screen.getByRole('menuitem', { name: 'Emergency stop' })).toBeInTheDocument();
  });

  it('hides e-stop for an idle printer', async () => {
    const { summaries, snaps } = fleet();
    await renderPrinters(summaries, snaps.slice(0, 2).concat(snapshot('p2s', { state: 'idle', job: null })));
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    await userEvent.setup().click(within(card).getByRole('button', { name: 'More actions for Bambu P2S' }));
    expect(await screen.findByRole('menuitem', { name: 'Manage access' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Emergency stop' })).not.toBeInTheDocument();
  });

  it('refetches printers when a role change keeps view access, and clears a stale removal on regrant', async () => {
    const { summaries, snaps } = fleet();
    const { calls, ws } = await renderPrinters(summaries, snaps);
    await screen.findByRole('article', { name: 'Creator 5 Pro' });
    const fetches = () => calls.filter((c) => c.method === 'GET' && c.path === '/api/printers').length;
    const before = fetches();
    act(() => ws.message({ type: 'grantChanged', printerId: 'c5' }));
    await vi.waitFor(() => expect(fetches()).toBeGreaterThan(before));

    act(() => ws.message({ type: 'removed', printerId: 'c5' }));
    await vi.waitFor(() => expect(screen.queryByRole('article', { name: 'Creator 5 Pro' })).not.toBeInTheDocument());
    act(() => ws.message({ type: 'snapshot', snapshot: snaps[0] }));
    expect(await screen.findByRole('article', { name: 'Creator 5 Pro' })).toBeInTheDocument();
  });

  it('asks before an emergency stop and only sends it after confirming', async () => {
    const { summaries, snaps } = fleet();
    const { calls } = await renderPrinters(summaries, snaps, {
      'POST /api/printers/c5/commands': () => ({ status: 202 }),
    });
    const user = userEvent.setup();
    const estops = () => calls.filter((c) => c.path === '/api/printers/c5/commands');
    await user.click(await screen.findByRole('button', { name: 'More actions for Creator 5 Pro' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Emergency stop' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Stop Creator 5 Pro now?' });
    await vi.waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    expect(estops()).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(estops()).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'More actions for Creator 5 Pro' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Emergency stop' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop printer' }));
    await vi.waitFor(() => expect(estops()).toEqual([{ method: 'POST', path: '/api/printers/c5/commands', body: { kind: 'estop' } }]));
  });

  it('says so when the live connection has never opened', async () => {
    const { summaries } = fleet();
    mockApi({ ...signedIn(false), 'GET /api/printers': () => ({ status: 200, body: summaries }) });
    renderApp('/printers');
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    act(() => FakeWebSocket.latest().serverClose());
    expect(await screen.findByRole('status')).toHaveTextContent('Can’t reach live status — retrying…');
  });

  it('drops a printer when the server says it was removed', async () => {
    const { summaries, snaps } = fleet();
    const { ws } = await renderPrinters(summaries, snaps);
    await screen.findByRole('article', { name: 'Bambu H2C' });
    act(() => ws.message({ type: 'removed', printerId: 'h2c' }));
    await vi.waitFor(() => expect(screen.queryByRole('article', { name: 'Bambu H2C' })).not.toBeInTheDocument());
  });
});
