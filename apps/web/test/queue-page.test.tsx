import { describe, expect, it } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { QueueEntryView } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { queueEntry, summary } from './fixtures';
import { FakeWebSocket } from './fake-ws';
import { queueBadgeCount } from '../src/lib/queue';

const noContent = { status: 204 };

function renderQueue(entries: QueueEntryView[], extra: ApiMock = {}) {
  let list = entries;
  const api = mockApi({
    ...signedIn(false),
    'GET /api/queue': () => ({ status: 200, body: list }),
    ...extra,
  });
  const utils = renderApp('/queue');
  return { ...api, ...utils, setList: (l: QueueEntryView[]) => (list = l) };
}

const row = (name: string) => screen.findByRole('article', { name });

const approvable = queueEntry('wait-ok', {
  waiting: { code: 'approval', printerId: 'p1', message: "Waiting for H2C's owner to approve" },
  can: { remove: false, approveOn: ['p1'], reject: true, retry: false, moveToFront: false },
});

describe('Queue page', () => {
  it('renders the three sections in order, with their rows', async () => {
    const waiting = queueEntry('b', {
      plate: 2,
      printer: null,
      filaments: [
        { colorHex: '#d62828', material: 'PLA' },
        { colorHex: null, material: null },
      ],
      waiting: { code: 'any', printerId: null, message: 'Waiting for a compatible printer to be free' },
      can: { remove: true, approveOn: [], reject: false, retry: false, moveToFront: true },
    });
    const held = queueEntry('c', {
      status: 'held',
      reason: "You no longer have print access to H2C",
      waiting: null,
      can: { remove: true, approveOn: [], reject: false, retry: true, moveToFront: false },
    });
    renderQueue([waiting, held, approvable]);
    await screen.findByRole('heading', { name: 'Queue' });
    const headings = (await screen.findAllByRole('heading', { level: 2 })).map((h) => h.textContent);
    expect(headings).toEqual(['Needs your approval', 'Needs attention', 'Waiting']);

    const w = await row('b.gcode.3mf');
    expect(w).toHaveTextContent('Plate 2');
    expect(w).toHaveTextContent('1 h 2 min');
    expect(w).toHaveTextContent('SL');
    expect(w).toHaveTextContent('Any compatible printer');
    expect(w).toHaveTextContent('Waiting for a compatible printer to be free');
    expect(within(w).getByRole('img')).toHaveAttribute('src', '/api/queue/b/thumbnail');
    expect(within(w).getByRole('button', { name: 'Move to front' })).toBeInTheDocument();
    expect(within(w).getByRole('button', { name: 'Remove' })).toBeInTheDocument();

    const h = await row('c.gcode.3mf');
    expect(h).toHaveTextContent('You no longer have print access to H2C');
    expect(within(h).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(await row('wait-ok.gcode.3mf')).toHaveTextContent('Waiting for H2C');
  });

  it('hides empty sections', async () => {
    renderQueue([queueEntry('only')]);
    await row('only.gcode.3mf');
    expect(screen.queryByRole('heading', { name: 'Needs your approval' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Needs attention' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Waiting' })).toBeInTheDocument();
  });

  it('approves without warnings straight away', async () => {
    const { calls } = renderQueue([approvable], { 'POST /api/queue/wait-ok/approve': () => noContent });
    const r = await row('wait-ok.gcode.3mf');
    await userEvent.click(within(r).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls.find((c) => c.path === '/api/queue/wait-ok/approve')?.body).toEqual({ acceptWarnings: [] }));
  });

  it('shows warnings before approving and sends the warnings it showed', async () => {
    const warned = { ...approvable, approvalWarnings: ['Nozzle is 0.6 mm, the file expects 0.4 mm'] };
    const { calls } = renderQueue([warned], { 'POST /api/queue/wait-ok/approve': () => noContent });
    const r = await row('wait-ok.gcode.3mf');
    await userEvent.click(within(r).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Nozzle is 0.6 mm, the file expects 0.4 mm');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve with warnings' }));
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/api/queue/wait-ok/approve')?.body).toEqual({
        acceptWarnings: ['Nozzle is 0.6 mm, the file expects 0.4 mm'],
      }),
    );
  });

  it('asks which printer for an any-printer entry with several', async () => {
    const any = {
      ...approvable,
      printer: null,
      can: { ...approvable.can, approveOn: ['p1', 'p2'] },
    };
    const { calls } = renderQueue([any], {
      'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'H2C'), summary('p2', 'X1C')] }),
      'POST /api/queue/wait-ok/approve': () => noContent,
    });
    const r = await row('wait-ok.gcode.3mf');
    await userEvent.click(within(r).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Printer' }));
    await userEvent.click(await screen.findByRole('option', { name: 'X1C' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/api/queue/wait-ok/approve')?.body).toEqual({ printerId: 'p2', acceptWarnings: [] }),
    );
  });

  it('offers approval on an any-printer entry that another printer holds up on its bed', async () => {
    // The summary names the bed on another printer, yet the caller's own printer still waits for their approval.
    const any = queueEntry('any', {
      printer: null,
      waiting: { code: 'bed', printerId: 'p2', message: "Waiting for someone to confirm X1C's bed is clear" },
      can: { remove: false, approveOn: ['p1'], reject: false, retry: false, moveToFront: false },
    });
    const { calls } = renderQueue([any], { 'POST /api/queue/any/approve': () => noContent });
    expect(queueBadgeCount([any], 'someone-else')).toBe(1);
    expect(await screen.findByRole('heading', { name: 'Needs your approval' })).toBeInTheDocument();
    await userEvent.click(within(await row('any.gcode.3mf')).getByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/api/queue/any/approve')?.body).toEqual({ printerId: 'p1', acceptWarnings: [] }),
    );
  });

  it('a held entry is never one to approve', () => {
    const held = { ...approvable, status: 'held' as const, waiting: null, reason: 'Start failed' };
    expect(queueBadgeCount([held], 'someone-else')).toBe(0);
  });

  it('declines, retries, removes and moves to front', async () => {
    const held = queueEntry('h', {
      status: 'held',
      reason: 'Start failed',
      waiting: null,
      can: { remove: true, approveOn: [], reject: false, retry: true, moveToFront: false },
    });
    const front = queueEntry('f', { can: { remove: true, approveOn: [], reject: false, retry: false, moveToFront: true } });
    const { calls } = renderQueue([approvable, held, front], {
      'POST /api/queue/wait-ok/reject': () => noContent,
      'POST /api/queue/h/retry': () => noContent,
      'DELETE /api/queue/h': () => noContent,
      'POST /api/queue/f/front': () => noContent,
    });
    const click = async (r: string, name: string) =>
      userEvent.click(within(await row(r)).getByRole('button', { name }));
    await click('wait-ok.gcode.3mf', 'Decline');
    await click('h.gcode.3mf', 'Try again');
    await click('h.gcode.3mf', 'Remove');
    await click('f.gcode.3mf', 'Move to front');
    await waitFor(() => {
      const seen = calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);
      expect(seen).toEqual(['POST /api/queue/wait-ok/reject', 'POST /api/queue/h/retry', 'DELETE /api/queue/h', 'POST /api/queue/f/front']);
    });
  });

  it('shows the server message when an action fails', async () => {
    renderQueue([queueEntry('h', { status: 'held', reason: 'x', waiting: null, can: { remove: true, approveOn: [], reject: false, retry: true, moveToFront: false } })], {
      'POST /api/queue/h/retry': () => ({ status: 409, body: { error: 'Only a print that needs attention can be tried again' } }),
    });
    await userEvent.click(within(await row('h.gcode.3mf')).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only a print that needs attention can be tried again');
  });

  it('confirms the bed only for printers the caller may', async () => {
    const bed = (id: string, printerId: string) =>
      queueEntry(id, { waiting: { code: 'bed', printerId, message: 'Waiting for someone to confirm the bed is clear' } });
    const { calls } = renderQueue([bed('a', 'p1'), bed('b', 'p2')], {
      'GET /api/printers': () => ({
        status: 200,
        body: [summary('p1', 'H2C', 'operator'), summary('p2', 'X1C', 'viewer')],
      }),
      'POST /api/printers/p1/commands': () => noContent,
    });
    const a = await row('a.gcode.3mf');
    const b = await row('b.gcode.3mf');
    await waitFor(() => expect(within(a).getByRole('button', { name: 'Confirm bed clear' })).toBeInTheDocument());
    expect(within(b).queryByRole('button', { name: 'Confirm bed clear' })).not.toBeInTheDocument();
    await userEvent.click(within(a).getByRole('button', { name: 'Confirm bed clear' }));
    await waitFor(() => expect(calls.find((c) => c.path === '/api/printers/p1/commands')?.body).toEqual({ kind: 'confirmBedClear' }));
  });

  it('refetches on a live queue message', async () => {
    const { setList, calls } = renderQueue([queueEntry('one')]);
    await row('one.gcode.3mf');
    const ws = FakeWebSocket.latest();
    act(() => ws.open());
    setList([queueEntry('one'), queueEntry('two')]);
    act(() => ws.message({ type: 'queue' }));
    expect(await row('two.gcode.3mf')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/api/queue').length).toBeGreaterThan(1);
  });

  it('says so when the live connection is down', async () => {
    renderQueue([queueEntry('one')]);
    await row('one.gcode.3mf');
    const ws = FakeWebSocket.latest();
    act(() => ws.open());
    act(() => ws.serverClose());
    expect(await screen.findByText(/live status|reconnecting/i)).toBeInTheDocument();
  });

  it('shows the empty state with a link to Files', async () => {
    renderQueue([]);
    expect(await screen.findByRole('heading', { name: 'Nothing in the queue.' })).toBeInTheDocument();
    expect(screen.getByText('Pick a file and choose “Add to queue” to line a print up.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to Files' })).toHaveAttribute('href', '/files');
  });

  it('shows the error state with a retry', async () => {
    mockApi({ ...signedIn(false), 'GET /api/queue': () => ({ status: 500, body: { error: 'Database is locked' } }) });
    renderApp('/queue');
    expect(await screen.findByRole('alert')).toHaveTextContent('Database is locked');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('Queue badge', () => {
  it('counts approvals the caller can give and their own held or rejected entries', () => {
    const own = (id: string, status: 'held' | 'rejected', uid: string) =>
      queueEntry(id, { status, user: { id: uid, username: 'x' }, waiting: null });
    expect(queueBadgeCount([approvable, own('h', 'held', 'u1'), own('r', 'rejected', 'u1'), own('o', 'held', 'u2'), queueEntry('q')], 'u1')).toBe(3);
  });

  it('shows on Printers in the bar, where the queue is reached from', async () => {
    renderQueue([approvable]);
    expect(await screen.findByRole('link', { name: 'Printers, 1 need you' })).toBeInTheDocument();
  });

  it('is absent when nothing needs the caller', async () => {
    renderQueue([queueEntry('q')]);
    await row('q.gcode.3mf');
    expect(screen.getByRole('link', { name: 'Printers' })).toBeInTheDocument();
  });
});

describe('Queue tab on a printer’s page', () => {
  const printers = { 'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'H2C'), summary('p2', 'Voron')] }) };

  it('lists what waits for this printer or for any printer, not what waits for another, and counts it on the tab', async () => {
    mockApi({
      ...signedIn(false),
      ...printers,
      'GET /api/queue': () => ({
        status: 200,
        body: [
          queueEntry('here'),
          queueEntry('any', { printer: null, waiting: { code: 'any', printerId: null, message: 'Waiting for a compatible printer to be free' } }),
          queueEntry('elsewhere', { printer: { id: 'p2', name: 'Voron' } }),
        ],
      }),
    });
    renderApp('/printers/p1/queue');
    await row('here.gcode.3mf');
    expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual(['here.gcode.3mf', 'any.gcode.3mf']);
    const tabs = screen.getByRole('navigation', { name: 'Printer sections' });
    expect(within(tabs).getByRole('link', { name: 'Queue, 1 waiting' })).toHaveAttribute('aria-current', 'page');
  });

  it('says so when nothing is queued for it', async () => {
    mockApi({ ...signedIn(false), ...printers, 'GET /api/queue': () => ({ status: 200, body: [queueEntry('elsewhere', { printer: { id: 'p2', name: 'Voron' } })] }) });
    renderApp('/printers/p1/queue');
    expect(await screen.findByRole('heading', { name: 'Nothing queued for this printer.' })).toBeInTheDocument();
  });
});
