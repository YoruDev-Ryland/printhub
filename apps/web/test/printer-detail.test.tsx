import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { JobView, PrinterAccessEntry, PrinterSnapshot, PrinterSummary, TempSample } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { FakeXhr } from './fake-xhr';
import { fileSummary, snapshot, summary } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const GRANTS: PrinterAccessEntry[] = [
  { userId: 'u1', username: 'robin', role: 'owner', estop: false },
  { userId: 'u2', username: 'sam', role: 'viewer', estop: true },
];

const TEMPS: TempSample[] = [0, 1, 2].map((i) => ({
  t: Date.now() - (3 - i) * 5_000,
  bed: 58 + i,
  chamber: null,
  tools: [200 + i, 150 + i],
  bedTarget: 60,
  chamberTarget: null,
  toolTargets: [220, 160],
}));

async function renderDetail(path: string, printers: PrinterSummary[], snaps: PrinterSnapshot[], extra: ApiMock = {}) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/printers': () => ({ status: 200, body: printers }),
    'GET /api/printers/c5/temps': () => ({ status: 200, body: [] }),
    'GET /api/printers/c5/access': () => ({ status: 200, body: GRANTS }),
    'POST /api/printers/c5/commands': () => ({ status: 202 }),
    ...extra,
  });
  const utils = renderApp(path);
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    for (const s of snaps) ws.message({ type: 'snapshot', snapshot: s });
  });
  return { ...api, ...utils, ws };
}

const posted = (calls: { method: string; path: string; body: unknown }[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === '/api/printers/c5/commands').map((c) => c.body);

const tools = (n: number): PrinterSnapshot['tools'] =>
  Array.from({ length: n }, (_, i) => ({
    index: i,
    label: `T${i}`,
    nozzleDiameterMm: 0.4,
    temp: { current: 200, target: 200 },
    active: i === 0,
    slotId: null,
  }));

describe('Printer detail page', () => {
  it('a viewer sees no controls, Access/Settings tabs, Pause, Cancel or E-stop', async () => {
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'viewer')], [snapshot('c5')]);
    expect(await screen.findByRole('heading', { level: 1, name: /Creator 5 Pro/ })).toBeInTheDocument();
    await screen.findByText('part.gcode');
    const tabs = screen.getByRole('navigation', { name: 'Printer sections' });
    expect(within(tabs).getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    expect(within(tabs).queryByRole('link', { name: 'Access' })).not.toBeInTheDocument();
    expect(within(tabs).queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Controls' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Who can use it' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel job' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Emergency stop' })).not.toBeInTheDocument();
  });

  it('an owner sees controls, every tab and every action', async () => {
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'owner')], [snapshot('c5')]);
    expect(await screen.findByRole('region', { name: 'Controls' })).toBeInTheDocument();
    const tabs = screen.getByRole('navigation', { name: 'Printer sections' });
    expect(within(tabs).getAllByRole('link').map((a) => a.textContent)).toEqual(['Overview', 'Queue', 'History', 'Timelapses', 'Maintenance', 'Access', 'Settings']);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel job' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Emergency stop' })).toBeInTheDocument();
    const people = await screen.findByRole('region', { name: 'Who can use it' });
    expect(await within(people).findByText('sam')).toBeInTheDocument();
    expect(within(people).getByRole('link', { name: 'Manage' })).toHaveAttribute('href', '/printers/c5/access');
  });

  it('cancels only after confirming', async () => {
    const { calls } = await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snapshot('c5')]);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Cancel job' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(posted(calls)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel print' }));
    await vi.waitFor(() => expect(posted(calls)).toEqual([{ kind: 'cancel' }]));
  });

  it('a viewer with the e-stop grant sees only E-stop while printing', async () => {
    const { calls } = await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'viewer', true)], [snapshot('c5')]);
    const stop = await screen.findByRole('button', { name: 'Emergency stop' });
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel job' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Controls' })).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(stop);
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop printer' }));
    await vi.waitFor(() => expect(posted(calls)).toEqual([{ kind: 'estop' }]));
  });

  it('hides E-stop when the printer is not printing', async () => {
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'viewer', true)], [snapshot('c5', { state: 'idle', job: null })]);
    await screen.findByText('Not printing');
    expect(screen.queryByRole('button', { name: 'Emergency stop' })).not.toBeInTheDocument();
  });

  const confirmBed = () => screen.queryByRole('button', { name: 'Confirm bed clear' });

  it.each(['finished', 'idle'] as const)('confirms the bed of a printer that is %s, from any tab, until it is clear', async (state) => {
    const snap = snapshot('c5', { state, bedClear: false });
    const { calls, ws } = await renderDetail('/printers/c5/access', [summary('c5', 'Creator 5 Pro')], [snap]);
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Confirm bed clear' }));
    expect(posted(calls)).toEqual([{ kind: 'confirmBedClear' }]);
    act(() => ws.message({ type: 'snapshot', snapshot: snapshot('c5', { state: 'idle', bedClear: true, job: null }) }));
    expect(confirmBed()).not.toBeInTheDocument();
  });

  it('shows why the bed could not be confirmed', async () => {
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'operator')], [snapshot('c5', { state: 'finished', bedClear: false })], {
      'POST /api/printers/c5/commands': () => ({ status: 409, body: { error: 'Printer is not connected' } }),
    });
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Confirm bed clear' }));
    expect(await screen.findByText('Printer is not connected')).toBeInTheDocument();
  });

  it('offers no bed confirmation to a viewer, during a print, or once the bed is clear', async () => {
    const { ws } = await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'operator')], [snapshot('c5', { bedClear: false })]);
    await screen.findByText('part.gcode');
    expect(confirmBed()).not.toBeInTheDocument();
    act(() => ws.message({ type: 'snapshot', snapshot: snapshot('c5', { state: 'idle', bedClear: true, job: null }) }));
    await screen.findByText('Bed is clear');
    expect(confirmBed()).not.toBeInTheDocument();
    cleanup();
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'viewer')], [snapshot('c5', { state: 'finished', bedClear: false })]);
    await screen.findByText('part.gcode');
    expect(confirmBed()).not.toBeInTheDocument();
  });

  it('sets a tool temperature: T3 to 210 posts setTemp for tool 3', async () => {
    const { calls } = await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snapshot('c5', { tools: tools(4) })]);
    const user = userEvent.setup();
    const input = await screen.findByRole('spinbutton', { name: 'T3 target' });
    await user.clear(input);
    await user.type(input, '210{Enter}');
    await vi.waitFor(() => expect(posted(calls)).toEqual([{ kind: 'setTemp', target: { tool: 3 }, celsius: 210 }]));
  });

  it('sets the bed target with the Set button', async () => {
    const { calls } = await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snapshot('c5')]);
    const user = userEvent.setup();
    const input = await screen.findByRole('spinbutton', { name: 'Bed target' });
    await user.clear(input);
    await user.type(input, '65');
    await user.click(screen.getByRole('button', { name: 'Set Bed target' }));
    await vi.waitFor(() => expect(posted(calls)).toEqual([{ kind: 'setTemp', target: 'bed', celsius: 65 }]));
  });

  it('cannot submit a speed of 301 %', async () => {
    const { calls } = await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snapshot('c5')]);
    const user = userEvent.setup();
    const input = await screen.findByRole('spinbutton', { name: 'Speed' });
    await user.clear(input);
    await user.type(input, '301');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Set Speed' })).toBeDisabled();
    await user.type(input, '{Enter}');
    await user.clear(input);
    await user.type(input, '150{Enter}');
    await vi.waitFor(() => expect(posted(calls)).toEqual([{ kind: 'setSpeed', pct: 150 }]));
  });

  it('sends fan and light changes', async () => {
    const snap = snapshot('c5', {
      fans: [{ id: 'part', label: 'Part fan', pct: 40 }],
      light: false,
      capabilities: { ...snapshot('c5').capabilities, light: true },
    });
    const { calls } = await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snap]);
    const user = userEvent.setup();
    const fan = await screen.findByRole('slider', { name: 'Part fan' });
    fireEvent.change(fan, { target: { value: '41' } });
    await vi.waitFor(() => expect(posted(calls)).toContainEqual({ kind: 'setFan', fan: 'part', pct: 41 }));
    await user.click(screen.getByRole('switch', { name: 'Light' }));
    await vi.waitFor(() => expect(posted(calls)).toContainEqual({ kind: 'setLight', on: true }));
  });

  it('a read-only printer has no banner and offers no adjustments, with a quiet pointer to Settings', async () => {
    const base = snapshot('c5');
    const snap = { ...base, capabilities: { ...base.capabilities, readOnlyReason: 'Needs Bambu Developer Mode' } };
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snap]);
    // the panel stays for the light, but offers no heater, fan or speed controls
    const controls = await screen.findByRole('region', { name: 'Controls' });
    expect(within(controls).getByText(/Connected read-only/)).toBeInTheDocument();
    expect(screen.queryByText('Needs Bambu Developer Mode')).not.toBeInTheDocument();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    expect(within(controls).queryByRole('spinbutton')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Emergency stop' })).not.toBeInTheDocument();
  });

  it('offline: the camera area says "Printer offline" and controls are disabled with the reason', async () => {
    const base = snapshot('c5', { state: 'offline', job: null });
    const snap = { ...base, capabilities: { ...base.capabilities, cameras: [{ id: 'chamber', label: 'Chamber' }] } };
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snap]);
    expect(await screen.findByText('Printer offline')).toBeInTheDocument();
    expect(document.querySelector('video-rtc')).toBeNull();
    const controls = screen.getByRole('region', { name: 'Controls' });
    expect(within(controls).getByText(/can’t reach the printer/i)).toBeInTheDocument();
    expect(within(controls).getByRole('spinbutton', { name: 'Bed target' })).toBeDisabled();
  });

  it('AGENT_OFFLINE: says which agent is not connected', async () => {
    const snap = snapshot('c5', {
      state: 'offline',
      job: null,
      error: { code: 'AGENT_OFFLINE', message: 'Agent is not connected', action: 'Check that the Printhub agent is running on that PC' },
    });
    const printer = { ...summary('c5', 'Creator 5 Pro'), driver: 'moonraker', agent: { id: 'a1', name: 'Garage PC' } };
    await renderDetail('/printers/c5', [printer], [snap]);
    expect((await screen.findAllByText('Garage PC agent is not connected')).length).toBeGreaterThan(0);
    expect(screen.getByText(/Check that the Printhub agent is running on that PC/)).toBeInTheDocument();
  });

  it('header shows driver, firmware, agent and latency', async () => {
    const snap = snapshot('c5', { info: { firmware: 'Klipper v0.12', latencyMs: 12.4, model: null } });
    const printer = { ...summary('c5', 'Creator 5 Pro'), driver: 'moonraker', agent: { id: 'a1', name: 'Garage PC' } };
    await renderDetail('/printers/c5', [printer], [snap]);
    expect(await screen.findByText(/Klipper · Klipper v0\.12 · Garage PC agent/)).toBeInTheDocument();
    expect(screen.getByText('12 ms')).toBeInTheDocument();
  });

  it('the temperature chart draws one line per heater plus dashed targets', async () => {
    const snap = snapshot('c5', {
      tools: [
        { ...tools(1)[0]!, temp: { current: 202, target: 220 } },
        { ...tools(2)[1]!, temp: { current: 152, target: 160 } },
      ],
    });
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snap], {
      'GET /api/printers/c5/temps': () => ({ status: 200, body: TEMPS }),
    });
    const chart = await screen.findByRole('region', { name: 'Temperatures' });
    await vi.waitFor(() => expect(chart.querySelectorAll('path.tchart-line')).toHaveLength(3));
    const targets = chart.querySelectorAll('path.tchart-target');
    expect(targets).toHaveLength(3);
    targets.forEach((p) => expect(p).toHaveAttribute('stroke-dasharray'));
    // the latest values, for screen readers
    const table = within(chart).getByRole('table');
    expect(within(table).getByRole('row', { name: /T1 152 160/ })).toBeInTheDocument();
    expect(within(table).getByRole('row', { name: /Bed 60 60/ })).toBeInTheDocument();
  });

  it('the temperature chart reaches back 6 hours, a day or a week from the hub’s saved readings', async () => {
    const { calls, fetchMock } = await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snapshot('c5')], {
      'GET /api/printers/c5/temps': () => ({ status: 200, body: TEMPS }),
    });
    const chart = await screen.findByRole('region', { name: 'Temperatures' });
    const ranges = within(chart).getByLabelText('Temperature history range');
    expect(within(ranges).getAllByRole('radio').map((r) => r.textContent)).toEqual(['30 min', '6 h', '24 h', '7 days']);
    expect(within(ranges).getByRole('radio', { name: '30 min' })).toHaveAttribute('aria-checked', 'true');
    expect(within(chart).getByText('30 min ago')).toBeInTheDocument();
    const asked = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((u) => u.includes('/temps'));
    expect(asked()).toEqual(['/api/printers/c5/temps?range=30m']);

    await userEvent.setup().click(within(ranges).getByRole('radio', { name: '24 h' }));
    await vi.waitFor(() => expect(asked()).toContain('/api/printers/c5/temps?range=24h'));
    expect(await within(chart).findByText('24 h ago')).toBeInTheDocument();
    expect(within(chart).getByRole('group', { name: /Temperature chart for the last 24 hours/ })).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/api/printers/c5/temps')).toHaveLength(2);
  });

  it('keeps drawing to "now" for a printer that holds steady and sends no new snapshots', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro')], [snapshot('c5', { state: 'idle', job: null })]);
      const chart = await screen.findByRole('region', { name: 'Temperatures' });
      // more than the 20 s gap rule, with no snapshots at all
      act(() => {
        vi.advanceTimersByTime(26_000);
      });
      await vi.waitFor(() => expect(chart.querySelectorAll('path.tchart-line').length).toBeGreaterThan(0));
      expect(within(chart).queryByText(/No temperature readings/)).not.toBeInTheDocument();
      const lastX = (d: string) => Number(d.match(/([\d.]+),[\d.]+$/)?.[1] ?? d.match(/[LMh]([\d.]+)[^LM]*$/)?.[1]);
      for (const path of chart.querySelectorAll('path.tchart-line')) {
        const d = path.getAttribute('d')!;
        expect(d).toContain('L'); // a line, not isolated points
        expect(lastX(d)).toBeGreaterThan(635); // within one 5 s sample of the right edge (640)
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows not-found for an unknown printer', async () => {
    await renderDetail('/printers/nope', [summary('c5', 'Creator 5 Pro')], []);
    expect(await screen.findByText('Printer not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Printers' })).toHaveAttribute('href', '/printers');
  });

  it('renders the access page inside the printer tabs', async () => {
    await renderDetail('/printers/c5/access', [summary('c5', 'Creator 5 Pro')], [snapshot('c5')]);
    const tabs = await screen.findByRole('navigation', { name: 'Printer sections' });
    await vi.waitFor(() => expect(within(tabs).getByRole('link', { name: 'Access' })).toHaveAttribute('aria-current', 'page'));
    expect(within(tabs).getByRole('link', { name: 'Overview' })).not.toHaveAttribute('aria-current');
    expect(await screen.findByRole('row', { name: /sam/ })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });
});

const jobView = (o: Partial<JobView> = {}): JobView => ({
  id: 'j1',
  printerId: 'c5',
  status: 'printing',
  fileName: 'part.gcode',
  plate: 1,
  user: { id: 'u1', username: 'robin' },
  createdAt: Date.now(),
  startedAt: Date.now(),
  endedAt: null,
  error: null,
  hasThumbnail: true,
  hasPhoto: false,
  source: 'printhub', progressPct: null, usedG: null, cost: null, costPartial: false, currency: null, timelapse: null,
  ...o,
});

const withJob = (p: PrinterSummary, job: JobView | null): PrinterSummary => ({ ...p, activeJob: job });
const idle = (id: string, o: Parameters<typeof snapshot>[1] = {}) => snapshot(id, { state: 'idle', job: null, ...o });

describe('Jobs on the printer page', () => {
  it('JobCard shows Started by and the sending line', async () => {
    await renderDetail(
      '/printers/c5',
      [withJob(summary('c5', 'Creator 5 Pro'), jobView({ status: 'sending', fileName: 'benchy.gcode.3mf', startedAt: null, user: { id: 'u2', username: 'sam' } }))],
      [idle('c5')],
    );
    const card = await screen.findByRole('region', { name: 'Job' });
    expect(await within(card).findByText('Sending to the printer…')).toBeInTheDocument();
    expect(within(card).getByText('benchy.gcode.3mf')).toBeInTheDocument();
    expect(within(card).getByText('Started by sam')).toBeInTheDocument();
    expect(card.querySelector('img')).toHaveAttribute('src', '/api/jobs/j1/thumbnail');
  });

  it('starting says the printer is about to start; a live job message moves the card on', async () => {
    const { ws } = await renderDetail('/printers/c5', [withJob(summary('c5', 'Creator 5 Pro'), jobView({ status: 'sending' }))], [idle('c5')]);
    const card = await screen.findByRole('region', { name: 'Job' });
    await within(card).findByText('Sending to the printer…');
    act(() => ws.message({ type: 'job', printerId: 'c5', job: jobView({ status: 'starting' }) }));
    expect(await within(card).findByText('Waiting for the printer to start…')).toBeInTheDocument();
    act(() => ws.message({ type: 'job', printerId: 'c5', job: jobView({ status: 'cancelled', endedAt: Date.now() }) }));
    expect(await within(card).findByText('Not printing')).toBeInTheDocument();
  });

  it('start_failed shows the error and Dismiss hides it', async () => {
    const error = 'Insert a USB stick (FAT32 or exFAT) into the printer, then try again';
    await renderDetail(
      '/printers/c5',
      [withJob(summary('c5', 'Creator 5 Pro'), jobView({ status: 'start_failed', error, endedAt: Date.now() }))],
      [idle('c5')],
    );
    const card = await screen.findByRole('region', { name: 'Job' });
    expect(await within(card).findByText(error)).toBeInTheDocument();
    await userEvent.setup().click(within(card).getByRole('button', { name: 'Dismiss' }));
    expect(within(card).queryByText(error)).not.toBeInTheDocument();
    expect(within(card).getByText('Not printing')).toBeInTheDocument();
  });

  it('a printing job shows who started it; a print without a job says it was started outside Printhub', async () => {
    const { ws } = await renderDetail('/printers/c5', [withJob(summary('c5', 'Creator 5 Pro'), jobView())], [snapshot('c5')]);
    const card = await screen.findByRole('region', { name: 'Job' });
    expect(await within(card).findByText('Started by robin')).toBeInTheDocument();
    act(() => ws.message({ type: 'job', printerId: 'c5', job: jobView({ status: 'finished' }) }));
    expect(await within(card).findByText('Started outside Printhub')).toBeInTheDocument();
  });

  it('a Printhub print that failed on the printer says nothing about who started it', async () => {
    const { ws } = await renderDetail('/printers/c5', [withJob(summary('c5', 'Creator 5 Pro'), jobView())], [snapshot('c5')]);
    const card = await screen.findByRole('region', { name: 'Job' });
    expect(await within(card).findByText('Started by robin')).toBeInTheDocument();
    act(() => {
      ws.message({ type: 'snapshot', snapshot: { ...snapshot('c5'), state: 'error' } });
      ws.message({ type: 'job', printerId: 'c5', job: jobView({ status: 'failed', endedAt: Date.now() }) });
    });
    expect(await within(card).findByText('Stopped')).toBeInTheDocument();
    expect(within(card).queryByText(/Started outside Printhub/)).not.toBeInTheDocument();
  });

  it("an operator sees Cancel on their own job and not on another's", async () => {
    const op = summary('c5', 'Creator 5 Pro', 'operator');
    const { ws } = await renderDetail('/printers/c5', [withJob(op, jobView())], [snapshot('c5')]);
    expect(await screen.findByRole('button', { name: 'Cancel job' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    act(() => ws.message({ type: 'job', printerId: 'c5', job: jobView({ user: { id: 'u2', username: 'sam' } }) }));
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel job' })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
  });

  it('while the file is being sent only Cancel shows', async () => {
    const { calls } = await renderDetail('/printers/c5', [withJob(summary('c5', 'Creator 5 Pro'), jobView({ status: 'sending' }))], [idle('c5')]);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Cancel job' }));
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel print' }));
    await vi.waitFor(() => expect(posted(calls)).toEqual([{ kind: 'cancel' }]));
  });

  it('Print a file… picks one of my files, then opens the start-print dialog for this printer', async () => {
    const snap = idle('c5');
    snap.capabilities.commands.start = true;
    const { calls } = await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'operator')], [snap], {
      'GET /api/files': () => ({ status: 200, body: [fileSummary('f1', 'benchy.gcode.3mf')] }),
      'POST /api/files/f1/check': () => ({
        status: 200,
        body: { blocks: [], warnings: [], mapping: ['s0', 's1'], mappingEditable: false, needsBedClearConfirm: false, canOverrideWarnings: false },
      }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Print a file…' }));
    const picker = await screen.findByRole('dialog', { name: 'Print a file' });
    expect(within(picker).getByRole('button', { name: 'Upload a file' })).toBeInTheDocument();
    await user.click(await within(picker).findByRole('button', { name: /benchy\.gcode\.3mf/ }));
    const dialog = await screen.findByRole('dialog', { name: /Print benchy\.gcode\.3mf/ });
    // The dialog shares the page's live connection: no second socket, and the printer is known at once.
    expect(FakeWebSocket.instances.filter((w) => w.url.includes('/api/live'))).toHaveLength(1);
    expect(within(dialog).getByRole('combobox', { name: 'Printer' })).toHaveTextContent('Creator 5 Pro');
    await vi.waitFor(() => expect(calls.some((c) => c.path === '/api/files/f1/check' && (c.body as { printerId: string }).printerId === 'c5')).toBe(true));
  });

  it('Print a file… can upload a new file, then opens the start-print dialog for it on this printer', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const snap = idle('c5');
    snap.capabilities.commands.start = true;
    const uploaded = fileSummary('f9', 'new-part.gcode');
    let files = [fileSummary('f1', 'benchy.gcode.3mf')];
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'operator')], [snap], {
      'GET /api/files': () => ({ status: 200, body: files }),
      'POST /api/files/f9/check': () => ({
        status: 200,
        body: { blocks: [], warnings: [], mapping: ['s0', 's1'], mappingEditable: false, needsBedClearConfirm: false, canOverrideWarnings: false },
      }),
    });
    const user = userEvent.setup({ applyAccept: false });
    await user.click(await screen.findByRole('button', { name: 'Print a file…' }));
    const picker = await screen.findByRole('dialog', { name: 'Print a file' });
    await user.upload(within(picker).getByLabelText('Upload a file', { selector: 'input' }), new File(['G28\n'], 'new-part.gcode'));
    // The picker steps aside; the upload shows in the tray.
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print a file' })).not.toBeInTheDocument());
    expect(await screen.findByRole('progressbar', { name: 'Uploading new-part.gcode' })).toBeInTheDocument();
    files = [uploaded, ...files];
    act(() => FakeXhr.latest().respond(201, uploaded));
    const dialog = await screen.findByRole('dialog', { name: /Print new-part\.gcode/ });
    expect(within(dialog).getByRole('combobox', { name: 'Printer' })).toHaveTextContent('Creator 5 Pro');
    FakeXhr.reset();
  });

  it('Print a file… is only for people who can print', async () => {
    await renderDetail('/printers/c5', [summary('c5', 'Creator 5 Pro', 'viewer')], [idle('c5')]);
    await screen.findByText('Not printing');
    expect(screen.queryByRole('button', { name: 'Print a file…' })).not.toBeInTheDocument();
  });
});
