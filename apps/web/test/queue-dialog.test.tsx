import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CheckResult, PrinterConfigView, PrinterSnapshot, PrinterSummary, QueueEntryView } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { fileSummary, queueEntry, snapshot, summary } from './fixtures';

afterEach(() => vi.unstubAllGlobals());


const benchy = fileSummary('f1', 'benchy.gcode.3mf');
const SLOTS = snapshot('x').slots;

const ready = (id: string, o: Parameters<typeof snapshot>[1] = {}): PrinterSnapshot => {
  const base = snapshot(id, { state: 'idle', job: null, slots: SLOTS, ...o });
  return { ...base, capabilities: { ...base.capabilities, commands: { ...base.capabilities.commands, upload: true, start: true } } };
};

const checked = (o: Partial<CheckResult> = {}): CheckResult => ({
  blocks: [],
  warnings: [],
  mapping: ['s0', 's1'],
  mappingEditable: true,
  needsBedClearConfirm: false,
  canOverrideWarnings: true,
  needsApproval: false,
  ...o,
});

const busyBlock = { code: 'not_ready', message: 'The printer is printing' };
const queued = queueEntry('q1');

async function openDialog({
  check = () => checked(),
  printers = [summary('h2c', 'Bambu H2C', 'owner')],
  snaps = [ready('h2c')],
  extra = {},
}: { check?: () => CheckResult; printers?: PrinterSummary[]; snaps?: PrinterSnapshot[]; extra?: ApiMock } = {}) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/files': () => ({ status: 200, body: [benchy] }),
    'GET /api/printers': () => ({ status: 200, body: printers }),
    'GET /api/queue': () => ({ status: 200, body: [] }),
    'POST /api/files/f1/check': () => ({ status: 200, body: check() }),
    'POST /api/queue': () => ({ status: 201, body: queued }),
    ...extra,
  });
  const utils = renderApp('/files');
  const user = userEvent.setup();
  const card = await screen.findByRole('article', { name: 'benchy.gcode.3mf' });
  await user.click(within(card).getByRole('button', { name: 'Print…' }));
  const dialog = await screen.findByRole('dialog');
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    for (const s of snaps) ws.message({ type: 'snapshot', snapshot: s });
  });
  return { ...api, ...utils, user, dialog, ws };
}

const settled = () => vi.waitFor(() => expect(screen.getByRole('region', { name: 'Checks' })).toHaveAttribute('data-state', 'done'));
const checkCalls = (calls: { method: string; path: string }[]) => calls.filter((c) => c.path === '/api/files/f1/check');

describe('Queueing from the start dialog', () => {
  it('a busy printer makes Add to queue the action and Print now unavailable', async () => {
    const { user, calls, router } = await openDialog({
      snaps: [ready('h2c', { state: 'printing', job: undefined })],
      check: () => checked({ blocks: [busyBlock] }),
    });
    await settled();
    expect(screen.getByRole('button', { name: 'Print now' })).toBeDisabled();
    const add = screen.getByRole('button', { name: 'Add to queue' });
    expect(add).toBeEnabled();
    expect(add).toHaveClass('btn-primary');
    expect(screen.getByText('The printer is printing')).toBeInTheDocument();
    expect(screen.getByText('It starts by itself when Bambu H2C is free and someone confirms the bed is clear.')).toBeInTheDocument();
    await user.click(add);
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/queue'));
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/queue')?.body).toEqual({
      fileId: 'f1',
      plate: 1,
      printerId: 'h2c',
      mapping: ['s0', 's1'],
      bedLeveling: true,
      acceptWarnings: false,
    });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('an offline printer can be picked for the queue', async () => {
    const { user, dialog } = await openDialog({
      printers: [summary('h2c', 'Bambu H2C', 'owner'), summary('c5', 'Creator 5', 'owner')],
      snaps: [ready('h2c'), snapshot('c5', { state: 'offline', job: null })],
    });
    await user.click(within(dialog).getByRole('combobox', { name: 'Printer' }));
    expect(await screen.findByRole('option', { name: /Creator 5/ })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('an operator on an approval printer can only ask for approval', async () => {
    const { user, calls } = await openDialog({
      printers: [summary('h2c', 'Bambu H2C', 'operator')],
      check: () => checked({ needsApproval: true, canOverrideWarnings: false, warnings: [{ code: 'nozzle', message: 'Sliced for a 0.6 mm nozzle' }] }),
    });
    await settled();
    expect(screen.queryByRole('button', { name: 'Print now' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add to queue' })).not.toBeInTheDocument();
    expect(screen.getByText('Bambu H2C’s owner approves prints first. It starts once they approve and the bed is clear.')).toBeInTheDocument();
    expect(screen.getByText('Sliced for a 0.6 mm nozzle')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /anyway/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Ask for approval' }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/queue')).toBe(true));
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/queue')?.body).toMatchObject({ printerId: 'h2c', acceptWarnings: false });
  });

  it('Any compatible printer skips the check and enqueues with no printer', async () => {
    const { user, calls, dialog } = await openDialog();
    await settled();
    const before = checkCalls(calls).length;
    await user.click(within(dialog).getByRole('combobox', { name: 'Printer' }));
    const any = await screen.findByRole('option', { name: /Any compatible printer/ });
    expect(any).toHaveTextContent('First one free');
    await user.click(any);
    expect(screen.getByText('Printhub starts it on the first of your printers that fits this file and is free.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Print now' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Checks' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Bed leveling' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add to queue' }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/queue')).toBe(true));
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/queue')?.body).toEqual({
      fileId: 'f1',
      plate: 1,
      printerId: null,
      bedLeveling: true,
      acceptWarnings: false,
    });
    expect(checkCalls(calls)).toHaveLength(before);
  });

  it('a free printer owner gets both buttons; Print now still prints', async () => {
    const { user, calls } = await openDialog({
      extra: {
        'POST /api/printers/h2c/print': () => ({
          status: 202,
          body: { id: 'j1', printerId: 'h2c', status: 'sending', fileName: 'benchy.gcode.3mf', plate: 1, user: null, createdAt: 0, startedAt: null, endedAt: null, error: null, hasThumbnail: false, source: 'printhub', progressPct: null, usedG: null, cost: null, costPartial: false, currency: null },
        }),
      },
    });
    await settled();
    expect(screen.getByRole('button', { name: 'Add to queue' })).not.toHaveClass('btn-primary');
    await user.click(screen.getByRole('button', { name: 'Print now' }));
    await vi.waitFor(() => expect(calls.some((c) => c.path === '/api/printers/h2c/print')).toBe(true));
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/queue')).toBe(false);
  });

  it('shows the server’s refusal inline and stays open', async () => {
    const msg = 'You have 50 prints in the queue. Remove some first';
    const { user } = await openDialog({
      snaps: [ready('h2c', { state: 'printing', job: undefined })],
      check: () => checked({ blocks: [busyBlock] }),
      extra: { 'POST /api/queue': () => ({ status: 409, body: { error: msg } }) },
    });
    await settled();
    await user.click(screen.getByRole('button', { name: 'Add to queue' }));
    expect(await screen.findByText(msg)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('Up next on the printer page', () => {
  async function renderDetail(entries: QueueEntryView[] | 'error') {
    mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [summary('c5', 'Creator 5', 'viewer')] }),
      'GET /api/queue': () => (entries === 'error' ? { status: 500, body: { error: 'Queue unavailable' } } : { status: 200, body: entries }),
    });
    renderApp('/printers/c5');
    await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
    const ws = FakeWebSocket.find('/api/live')!;
    act(() => {
      ws.open();
      ws.message({ type: 'snapshot', snapshot: snapshot('c5') });
    });
    return screen.findByRole('region', { name: 'Up next' });
  }

  const forC5 = (id: string, o: Partial<QueueEntryView> = {}) =>
    queueEntry(id, { printer: { id: 'c5', name: 'Creator 5' }, waiting: { code: 'busy', printerId: 'c5', message: 'Waiting for Creator 5 to finish' }, ...o });

  it('lists this printer’s entries in order, with who and why', async () => {
    const panel = await renderDetail([
      forC5('a'),
      queueEntry('other'),
      forC5('b', { user: { id: 'u3', username: 'kim' } }),
      queueEntry('any', { printer: null, waiting: { code: 'any', printerId: null, message: 'Waiting for a compatible printer to be free' } }),
    ]);
    const items = await within(panel).findAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('a.gcode.3mf'),
      expect.stringContaining('b.gcode.3mf'),
    ]);
    expect(items[0]).toHaveTextContent('sam.lee');
    expect(items[0]).toHaveTextContent('Waiting for Creator 5 to finish');
    expect(items[1]).toHaveTextContent('kim');
  });

  it('caps at five and links to the queue for the rest', async () => {
    const panel = await renderDetail(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => forC5(id)));
    expect(await within(panel).findAllByRole('listitem')).toHaveLength(5);
    expect(within(panel).getByRole('link', { name: '2 more in the queue' })).toHaveAttribute('href', '/queue');
  });

  it('says so when nothing is queued', async () => {
    const panel = await renderDetail([queueEntry('other')]);
    expect(await within(panel).findByText('Nothing queued for this printer.')).toBeInTheDocument();
  });

  it('shows a load failure inside the panel', async () => {
    const panel = await renderDetail('error');
    expect(await within(panel).findByText('Queue unavailable')).toBeInTheDocument();
  });
});

describe('Approval setting', () => {
  it('the switch saves through PATCH', async () => {
    const config: PrinterConfigView = {
      name: 'Voron',
      driver: 'moonraker',
      agent: null,
      model: null,
      config: { host: 'printer.lan', port: 7125, tls: false },
      secretKeys: ['apiKey'],
      requireApproval: true,
      discordShared: false,
      hasDiscordWebhook: false,
      sharedDiscordConfigured: false,
      timelapse: false,
    };
    const { calls } = mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [{ ...summary('p1', 'Voron'), driver: 'moonraker' }] }),
      'GET /api/printers/p1/config': () => ({ status: 200, body: config }),
      'PATCH /api/printers/p1': () => ({ status: 204 }),
    });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    const sw = await screen.findByRole('switch', { name: 'Operators’ prints need my approval' });
    expect(sw).toBeChecked();
    expect(screen.getByText('When on, prints from operators wait in the queue until an owner approves them.')).toBeInTheDocument();
    await user.click(sw);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: 'PATCH', path: '/api/printers/p1', body: { requireApproval: false } }));
  });
});

describe('Bed confirmation for the queue', () => {
  const waitingOnBed = (printerId: string) =>
    queueEntry('qb', {
      printer: { id: printerId, name: 'Bambu P2S' },
      waiting: { code: 'bed', printerId, message: 'Waiting for someone to confirm Bambu P2S’s bed is clear' },
    });

  async function renderFleet(role: PrinterSummary['grant']['role'], entries: QueueEntryView[], path = '/printers') {
    const api = mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [summary('p2s', 'Bambu P2S', role)] }),
      'GET /api/queue': () => ({ status: 200, body: entries }),
      'POST /api/printers/p2s/commands': () => ({ status: 202 }),
    });
    renderApp(path);
    await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
    const ws = FakeWebSocket.find('/api/live')!;
    act(() => {
      ws.open();
      ws.message({ type: 'snapshot', snapshot: snapshot('p2s', { state: 'idle', bedClear: true, job: null }) });
    });
    return api;
  }

  it('the fleet offers Confirm bed clear on an idle printer a queue entry waits on', async () => {
    const { calls } = await renderFleet('operator', [waitingOnBed('p2s')]);
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    await userEvent.setup().click(await within(card).findByRole('button', { name: 'Confirm bed clear' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'POST', path: '/api/printers/p2s/commands', body: { kind: 'confirmBedClear' } }),
    );
  });

  it('no button without a waiting entry, or without the permission', async () => {
    await renderFleet('operator', [queueEntry('x', { waiting: { code: 'busy', printerId: 'p2s', message: 'Waiting for Bambu P2S to finish' } })]);
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    expect(within(card).queryByRole('button', { name: 'Confirm bed clear' })).not.toBeInTheDocument();
  });

  it('a viewer gets no button', async () => {
    await renderFleet('viewer', [waitingOnBed('p2s')]);
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    expect(within(card).queryByRole('button', { name: 'Confirm bed clear' })).not.toBeInTheDocument();
  });

  it('the printer page shows it on the bed line', async () => {
    await renderFleet('operator', [waitingOnBed('p2s')], '/printers/p2s');
    const job = await screen.findByRole('region', { name: 'Job' });
    expect(await within(job).findByRole('button', { name: 'Confirm bed clear' })).toBeInTheDocument();
  });
});
