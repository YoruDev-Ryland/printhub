import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  CheckResult,
  HistoryEntry,
  PrinterConfigView,
  PrinterSnapshot,
  PrinterSummary,
  TimelapseListEntry,
  TimelapseView,
} from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { fileSummary, queueEntry, snapshot, summary } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const CAMERA = [{ id: 'chamber', label: 'Chamber' }];

const withCamera = (s: PrinterSnapshot): PrinterSnapshot => ({ ...s, capabilities: { ...s.capabilities, cameras: CAMERA } });

const view = (o: Partial<TimelapseView> = {}): TimelapseView => ({ status: 'ready', frames: 120, bytes: 4_000_000, canDelete: true, ...o });

const tl = (jobId: string, o: Partial<Omit<TimelapseListEntry, 'timelapse'>> & { timelapse?: Partial<TimelapseView> } = {}): TimelapseListEntry => {
  const { timelapse, ...rest } = o;
  return {
    jobId,
    fileName: `${jobId}.gcode.3mf`,
    endedAt: Date.now() - 3_600_000,
    durationS: 5040,
    user: { id: 'u2', username: 'sam' },
    ...rest,
    timelapse: view(timelapse),
  };
};

const config = (o: Partial<PrinterConfigView> = {}): PrinterConfigView => ({
  name: 'Voron',
  driver: 'moonraker',
  agent: null,
  model: null,
  config: { host: 'printer.lan', port: 7125, tls: false },
  secretKeys: ['apiKey'],
  requireApproval: false,
  discordShared: false,
  hasDiscordWebhook: false,
  sharedDiscordConfigured: false,
  timelapse: false,
  ...o,
});

async function openPage(path: string, printers: PrinterSummary[], snaps: PrinterSnapshot[], extra: ApiMock = {}) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/printers': () => ({ status: 200, body: printers }),
    'GET /api/users/directory': () => ({ status: 200, body: [] }),
    ...extra,
  });
  const utils = renderApp(path);
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    for (const s of snaps) ws.message({ type: 'snapshot', snapshot: s });
  });
  return { ...api, ...utils, ws, user: userEvent.setup() };
}

describe('Timelapse settings', () => {
  const settings = (cfg: PrinterConfigView, snaps = [withCamera(snapshot('v1'))], extra: ApiMock = {}) =>
    openPage('/printers/v1/settings', [summary('v1', 'Voron', 'owner')], snaps, {
      'GET /api/printers/v1/config': () => ({ status: 200, body: cfg }),
      'GET /api/printers/v1/prices': () => ({ status: 200, body: { currency: 'USD', installPrices: {}, prices: [] } }),
      ...extra,
    });

  it('the owner turns timelapses on and the setting is saved on its own', async () => {
    let stored = config();
    const { user, calls } = await settings(config(), undefined, {
      'GET /api/printers/v1/config': () => ({ status: 200, body: stored }),
      'PATCH /api/printers/v1': () => {
        stored = config({ timelapse: true });
        return { status: 200, body: { ...summary('v1', 'Voron'), timelapse: true } };
      },
    });
    const toggle = await screen.findByRole('switch', { name: 'Record a timelapse of every print' });
    expect(screen.getByRole('heading', { name: 'Timelapses' })).toBeInTheDocument();
    expect(screen.getByText('Takes a camera picture every few seconds and makes a video when the print ends.')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await user.click(toggle);
    await waitFor(() => expect(calls.find((c) => c.method === 'PATCH' && c.path === '/api/printers/v1')?.body).toEqual({ timelapse: true }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Record a timelapse of every print' })).toHaveAttribute('aria-checked', 'true'));
  });

  it('a read-only printer’s settings say what works and how to control more', async () => {
    const base = withCamera(snapshot('v1'));
    await settings(config(), [{ ...base, capabilities: { ...base.capabilities, readOnlyReason: 'Needs Bambu Developer Mode' } }]);
    const section = (await screen.findByRole('heading', { name: 'Control from Printhub' })).closest('section')!;
    expect(section).toHaveTextContent(/connected read-only/);
    expect(section).toHaveTextContent(/records timelapses/);
    expect(section).toHaveTextContent(/Developer Mode/);
  });

  it('says nothing about read-only for a printer that takes commands', async () => {
    await settings(config());
    await screen.findByRole('heading', { name: 'Timelapses' });
    expect(screen.queryByRole('heading', { name: 'Control from Printhub' })).not.toBeInTheDocument();
  });

  it('is disabled with a hint when the printer has no camera', async () => {
    await settings(config(), [snapshot('v1')]);
    const toggle = await screen.findByRole('switch', { name: 'Record a timelapse of every print' });
    expect(toggle).toBeDisabled();
    expect(screen.getByText('This printer has no camera.')).toBeInTheDocument();
  });
});

describe('Timelapse switch while the camera is unknown', () => {
  it('stays usable with the normal hint when the printer is offline', async () => {
    await openPage('/printers/v1/settings', [summary('v1', 'Voron', 'owner')], [{ ...snapshot('v1'), state: 'offline' }], {
      'GET /api/printers/v1/config': () => ({ status: 200, body: config() }),
      'GET /api/printers/v1/prices': () => ({ status: 200, body: { currency: 'USD', installPrices: {}, prices: [] } }),
    });
    const toggle = await screen.findByRole('switch', { name: 'Record a timelapse of every print' });
    expect(toggle).toBeEnabled();
    expect(screen.getByText('Takes a camera picture every few seconds and makes a video when the print ends.')).toBeInTheDocument();
    expect(screen.queryByText('This printer has no camera.')).not.toBeInTheDocument();
  });
});

describe('Start and queue dialog', () => {
  const bambu = (id: string, o: Partial<PrinterSummary> = {}): PrinterSummary => ({ ...summary(id, 'Bambu H2C', 'owner'), driver: 'bambu', ...o });
  const SLOTS = snapshot('x').slots;
  const ready = (id: string, camera = true): PrinterSnapshot => {
    const base = snapshot(id, { state: 'idle', job: null, slots: SLOTS });
    const caps = { ...base.capabilities, cameras: camera ? CAMERA : [], commands: { ...base.capabilities.commands, upload: true, start: true } };
    return { ...base, capabilities: caps };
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

  async function openDialog(printer: PrinterSummary, snap: PrinterSnapshot, check: CheckResult = checked()) {
    const page = await openPage('/files', [printer], [snap], {
      'GET /api/files': () => ({ status: 200, body: [fileSummary('f1', 'benchy.gcode.3mf')] }),
      'GET /api/queue': () => ({ status: 200, body: [] }),
      'POST /api/files/f1/check': () => ({ status: 200, body: check }),
      'POST /api/printers/h2c/print': () => ({ status: 202, body: null }),
      'POST /api/queue': () => ({ status: 201, body: queueEntry('q1') }),
    });
    const card = await screen.findByRole('article', { name: 'benchy.gcode.3mf' });
    await page.user.click(within(card).getByRole('button', { name: 'Print…' }));
    const dialog = await screen.findByRole('dialog');
    await vi.waitFor(() => expect(screen.getByRole('region', { name: 'Checks' })).toHaveAttribute('data-state', 'done'));
    return { ...page, dialog };
  }
  const body = (calls: { method: string; path: string; body: unknown }[], path: string) => calls.find((c) => c.method === 'POST' && c.path === path)?.body;

  it('shows the checkbox, checked, only when the printer records timelapses and has a camera', async () => {
    const { dialog } = await openDialog(bambu('h2c', { timelapse: true }), ready('h2c'));
    expect(within(dialog).getByRole('checkbox', { name: 'Record a timelapse' })).toBeChecked();
  });

  it('hides it when the printer’s setting is off', async () => {
    const { dialog } = await openDialog(bambu('h2c'), ready('h2c'));
    expect(within(dialog).queryByRole('checkbox', { name: 'Record a timelapse' })).not.toBeInTheDocument();
  });

  it('hides it when the printer has no camera', async () => {
    const { dialog } = await openDialog(bambu('h2c', { timelapse: true }), ready('h2c', false));
    expect(within(dialog).queryByRole('checkbox', { name: 'Record a timelapse' })).not.toBeInTheDocument();
  });

  it('unchecking it sends timelapse: false with Print now', async () => {
    const { user, calls, dialog } = await openDialog(bambu('h2c', { timelapse: true }), ready('h2c'));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Record a timelapse' }));
    await user.click(screen.getByRole('button', { name: 'Print now' }));
    await vi.waitFor(() => expect(body(calls, '/api/printers/h2c/print')).toMatchObject({ timelapse: false }));
  });

  it('leaving it checked sends timelapse: true', async () => {
    const { user, calls } = await openDialog(bambu('h2c', { timelapse: true }), ready('h2c'));
    await user.click(screen.getByRole('button', { name: 'Print now' }));
    await vi.waitFor(() => expect(body(calls, '/api/printers/h2c/print')).toMatchObject({ timelapse: true }));
  });

  it('unchecking it sends timelapse: false when queueing', async () => {
    const { user, calls, dialog } = await openDialog(
      bambu('h2c', { timelapse: true }),
      ready('h2c'),
      checked({ blocks: [{ code: 'not_ready', message: 'The printer is printing' }] }),
    );
    await user.click(within(dialog).getByRole('checkbox', { name: 'Record a timelapse' }));
    await user.click(screen.getByRole('button', { name: 'Add to queue' }));
    await vi.waitFor(() => expect(body(calls, '/api/queue')).toMatchObject({ timelapse: false }));
  });
});

describe('Timelapses tab', () => {
  const tab = (list: TimelapseListEntry[], role: PrinterSummary['grant']['role'] = 'viewer', extra: ApiMock = {}) =>
    openPage('/printers/v1/timelapses', [summary('v1', 'Voron', role)], [withCamera(snapshot('v1'))], {
      'GET /api/printers/v1/timelapses': () => ({ status: 200, body: { entries: list } }),
      ...extra,
    });

  it('is a tab after History', async () => {
    await tab([]);
    const nav = await screen.findByRole('navigation', { name: 'Printer sections' });
    const names = within(nav).getAllByRole('link').map((l) => l.textContent);
    expect(names).toEqual(['Overview', 'Queue', 'History', 'Timelapses', 'Maintenance']);
    expect(within(nav).getByRole('link', { name: 'Timelapses' })).toHaveAttribute('aria-current', 'page');
  });

  it('shows poster cards for ready timelapses and chips for the others', async () => {
    await tab([
      tl('a'),
      tl('b', { timelapse: { status: 'capturing', bytes: null } }),
      tl('c', { timelapse: { status: 'rendering', bytes: null } }),
      tl('d', { timelapse: { status: 'failed', bytes: null } }),
    ]);
    const ready = await screen.findByRole('button', { name: /a\.gcode\.3mf/ });
    expect(ready.querySelector('img')).toHaveAttribute('src', '/api/jobs/a/timelapse/poster.jpg');
    expect(within(ready).getByText('sam')).toBeInTheDocument();
    expect(within(ready).getByText('1 h 24 min')).toBeInTheDocument();
    expect(screen.getByText('Recording')).toBeInTheDocument();
    expect(screen.getByText('Making video')).toBeInTheDocument();
    expect(screen.getByText('Couldn’t make the video')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /gcode\.3mf/ })).toHaveLength(1);
  });

  it('has an empty state for owners that points at settings', async () => {
    await tab([], 'owner');
    expect(await screen.findByText('No timelapses yet. Turn them on in this printer’s settings.')).toBeInTheDocument();
  });

  it('has a plain empty state for everyone else', async () => {
    await tab([]);
    expect(await screen.findByText('No timelapses yet.')).toBeInTheDocument();
    expect(screen.queryByText(/Turn them on/)).not.toBeInTheDocument();
  });

  it('shows the error with a retry', async () => {
    let fail = true;
    const { user } = await tab([], 'viewer', {
      'GET /api/printers/v1/timelapses': () => (fail ? { status: 500, body: { error: 'nope' } } : { status: 200, body: { entries: [tl('a')] } }),
    });
    await screen.findByText('nope');
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: /a\.gcode\.3mf/ })).toBeInTheDocument();
  });

  it('reloads the list when a job of this printer changes', async () => {
    let list = [tl('b', { timelapse: { status: 'rendering', bytes: null } })];
    const { ws } = await tab([], 'viewer', { 'GET /api/printers/v1/timelapses': () => ({ status: 200, body: { entries: list } }) });
    await screen.findByText('Making video');
    list = [tl('b')];
    act(() => ws.message({ type: 'job', job: { id: 'b', printerId: 'v1', status: 'finished' } }));
    expect(await screen.findByRole('button', { name: /b\.gcode\.3mf/ })).toBeInTheDocument();
  });

  it('opens the player with the video and a download link', async () => {
    const { user } = await tab([tl('a')]);
    await user.click(await screen.findByRole('button', { name: /a\.gcode\.3mf/ }));
    const dialog = await screen.findByRole('dialog', { name: 'a.gcode.3mf' });
    const video = dialog.querySelector('video')!;
    expect(video).toHaveAttribute('src', '/api/jobs/a/timelapse.mp4');
    expect(video).toHaveAttribute('poster', '/api/jobs/a/timelapse/poster.jpg');
    expect(video).toHaveAttribute('preload', 'metadata');
    expect(video).toHaveAttribute('controls');
    expect(within(dialog).getByRole('link', { name: 'Download' })).toHaveAttribute('href', '/api/jobs/a/timelapse.mp4?download=1');
  });

  it('Delete asks first, then deletes and the card disappears', async () => {
    let list = [tl('a'), tl('b')];
    const { user, calls } = await tab(list, 'viewer', {
      'GET /api/printers/v1/timelapses': () => ({ status: 200, body: { entries: list } }),
      'DELETE /api/jobs/a/timelapse': () => {
        list = list.filter((e) => e.jobId !== 'a');
        return { status: 204 };
      },
    });
    await user.click(await screen.findByRole('button', { name: /a\.gcode\.3mf/ }));
    const dialog = await screen.findByRole('dialog', { name: 'a.gcode.3mf' });
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete this timelapse?' });
    expect(within(confirm).getByText('The video is removed for everyone.')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /a\.gcode\.3mf/ })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /b\.gcode\.3mf/ })).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  describe('a failed timelapse', () => {
    const failed = (canDelete = true) => tl('f', { timelapse: { status: 'failed', bytes: null, canDelete } });

    it('can be deleted from its card after confirming', async () => {
      let list = [failed(), tl('b')];
      const { user, calls } = await tab(list, 'viewer', {
        'GET /api/printers/v1/timelapses': () => ({ status: 200, body: { entries: list } }),
        'DELETE /api/jobs/f/timelapse': () => {
          list = list.filter((e) => e.jobId !== 'f');
          return { status: 204 };
        },
      });
      const card = (await screen.findByText('Couldn’t make the video')).closest('li')!;
      await user.click(within(card).getByRole('button', { name: 'Delete' }));
      const confirm = await screen.findByRole('alertdialog', { name: 'Delete this timelapse?' });
      expect(within(confirm).getByText('The video is removed for everyone.')).toBeInTheDocument();
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(screen.queryByText('Couldn’t make the video')).not.toBeInTheDocument());
      expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    });

    it('has no Delete button without permission, nor while recording or making the video', async () => {
      await tab([
        failed(false),
        tl('c', { timelapse: { status: 'capturing', bytes: null } }),
        tl('r', { timelapse: { status: 'rendering', bytes: null } }),
      ]);
      await screen.findByText('Couldn’t make the video');
      expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    });

    it('shows why a delete failed', async () => {
      const { user } = await tab([failed()], 'viewer', {
        'DELETE /api/jobs/f/timelapse': () => ({ status: 403, body: { error: 'You can’t delete this timelapse' } }),
      });
      const card = (await screen.findByText('Couldn’t make the video')).closest('li')!;
      await user.click(within(card).getByRole('button', { name: 'Delete' }));
      await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
      expect(await within(card).findByText('You can’t delete this timelapse')).toBeInTheDocument();
    });
  });

  it('someone who may not delete sees no Delete button', async () => {
    const { user } = await tab([tl('a', { timelapse: { canDelete: false } })]);
    await user.click(await screen.findByRole('button', { name: /a\.gcode\.3mf/ }));
    const dialog = await screen.findByRole('dialog', { name: 'a.gcode.3mf' });
    expect(within(dialog).getByRole('link', { name: 'Download' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
  });
});

describe('History', () => {
  const entry = (id: string, timelapse: TimelapseView | null): HistoryEntry => ({
    id,
    printerId: 'v1',
    printer: { id: 'v1', name: 'Voron' },
    status: 'finished',
    fileName: `${id}.gcode.3mf`,
    plate: 1,
    user: { id: 'u2', username: 'sam' },
    createdAt: 1,
    startedAt: Date.now() - 5_000_000,
    endedAt: Date.now() - 3_600_000,
    error: null,
    hasThumbnail: false,
    hasPhoto: false,
    source: 'printhub',
    progressPct: 100,
    usedG: 38,
    cost: null,
    costPartial: false,
    currency: null,
    timelapse,
    durationS: 5040,
    filaments: [],
    canAssign: false,
  });

  it('a row with a ready timelapse opens the player', async () => {
    const { user } = await openPage('/printers/v1/history', [summary('v1', 'Voron', 'viewer')], [snapshot('v1')], {
      'GET /api/history': () => ({
        status: 200,
        body: { entries: [entry('a', view()), entry('b', view({ status: 'rendering', bytes: null })), entry('c', null)], nextCursor: null },
      }),
    });
    await screen.findByRole('listitem', { name: 'a.gcode.3mf' });
    expect(screen.getAllByRole('button', { name: /watch the timelapse/ })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /see the photo/ })).not.toBeInTheDocument();
    const row = screen.getByRole('listitem', { name: 'a.gcode.3mf' });
    await user.click(within(row).getByRole('button', { name: 'a.gcode.3mf: watch the timelapse' }));
    const dialog = await screen.findByRole('dialog', { name: 'a.gcode.3mf' });
    expect(dialog.querySelector('video')).toHaveAttribute('src', '/api/jobs/a/timelapse.mp4');
    expect(within(dialog).queryByRole('group', { name: 'Show' })).not.toBeInTheDocument();
  });

  it('a row with a photo shows it as its thumbnail and opens it', async () => {
    const { user } = await openPage('/printers/v1/history', [summary('v1', 'Voron', 'viewer')], [snapshot('v1')], {
      'GET /api/history': () => ({
        status: 200,
        body: { entries: [{ ...entry('a', null), hasPhoto: true }, { ...entry('b', view()), hasPhoto: true }], nextCursor: null },
      }),
    });
    const row = await screen.findByRole('listitem', { name: 'a.gcode.3mf' });
    expect(within(row).getByRole('img', { name: 'a.gcode.3mf as the print ended' })).toHaveAttribute('src', '/api/jobs/a/photo');
    await user.click(within(row).getByRole('button', { name: 'a.gcode.3mf: see the photo' }));
    let dialog = await screen.findByRole('dialog', { name: 'a.gcode.3mf' });
    expect(dialog.querySelector('video')).toBeNull();
    expect(within(dialog).getByRole('img')).toHaveAttribute('src', '/api/jobs/a/photo');
    expect(within(dialog).getByRole('link', { name: 'Download' })).toHaveAttribute('href', '/api/jobs/a/photo?download=1');
    expect(within(dialog).queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));

    // With both, the video leads and a switch shows the photo.
    await user.click(screen.getByRole('button', { name: 'b.gcode.3mf: watch the timelapse' }));
    dialog = await screen.findByRole('dialog', { name: 'b.gcode.3mf' });
    expect(dialog.querySelector('video')).toHaveAttribute('src', '/api/jobs/b/timelapse.mp4');
    await user.click(within(dialog).getByRole('radio', { name: 'Photo' }));
    expect(dialog.querySelector('video')).toBeNull();
    expect(within(dialog).getByRole('link', { name: 'Download' })).toHaveAttribute('href', '/api/jobs/b/photo?download=1');
  });
});

describe('Timelapses refresh and player edge cases', () => {
  const tab = (get: () => TimelapseListEntry[], extra: ApiMock = {}) =>
    openPage('/printers/v1/timelapses', [summary('v1', 'Voron', 'viewer')], [withCamera(snapshot('v1'))], {
      'GET /api/printers/v1/timelapses': () => ({ status: 200, body: { entries: get() } }),
      'GET /api/history': () => ({ status: 200, body: { entries: [], nextCursor: null } }),
      ...extra,
    });
  const listCalls = (calls: { method: string; path: string }[]) => calls.filter((c) => c.path === '/api/printers/v1/timelapses').length;
  afterEach(() => vi.useRealTimers());

  it('polls while a video is being made and shows it once ready', async () => {
    let list = [tl('b', { timelapse: { status: 'rendering', bytes: null } })];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { calls } = await tab(() => list);
    await screen.findByText('Making video');
    const before = listCalls(calls);
    list = [tl('b')];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(listCalls(calls)).toBeGreaterThan(before);
    expect(await screen.findByRole('button', { name: /b\.gcode\.3mf/ })).toBeInTheDocument();
  });

  it('reloads History when a polled status changed', async () => {
    let list = [tl('b', { timelapse: { status: 'rendering', bytes: null } })];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { queryClient } = await tab(() => list);
    await screen.findByText('Making video');
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    list = [tl('b')];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    await screen.findByRole('button', { name: /b\.gcode\.3mf/ });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['history'] });
  });

  it('does not poll when nothing is being recorded or made', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { calls } = await tab(() => [tl('a'), tl('d', { timelapse: { status: 'failed', bytes: null } })]);
    await screen.findByRole('button', { name: /a\.gcode\.3mf/ });
    const before = listCalls(calls);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(listCalls(calls)).toBe(before);
  });

  it('keeps the list and shows an inline error with retry when a reload fails', async () => {
    let fail = false;
    const { ws, user } = await tab(() => [tl('a')], {
      'GET /api/printers/v1/timelapses': () => (fail ? { status: 500, body: { error: 'nope' } } : { status: 200, body: { entries: [tl('a')] } }),
    });
    await screen.findByRole('button', { name: /a\.gcode\.3mf/ });
    fail = true;
    act(() => ws.message({ type: 'job', job: { id: 'a', printerId: 'v1', status: 'finished' } }));
    expect(await screen.findByText('nope')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /a\.gcode\.3mf/ })).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText('nope')).not.toBeInTheDocument());
  });

  it('a failed delete shows its error in the player', async () => {
    const { user } = await tab(() => [tl('a')], { 'DELETE /api/jobs/a/timelapse': () => ({ status: 409, body: { error: 'The timelapse isn\'t ready yet' } }) });
    await user.click(await screen.findByRole('button', { name: /a\.gcode\.3mf/ }));
    const dialog = await screen.findByRole('dialog', { name: 'a.gcode.3mf' });
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect(await within(dialog).findByText('The timelapse isn\'t ready yet')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeEnabled();
  });

  it('deleting reloads History', async () => {
    const { user, queryClient } = await tab(() => [tl('a')], { 'DELETE /api/jobs/a/timelapse': () => ({ status: 204 }) });
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    await user.click(await screen.findByRole('button', { name: /a\.gcode\.3mf/ }));
    const dialog = await screen.findByRole('dialog', { name: 'a.gcode.3mf' });
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ['history'] }));
  });

  it('Escape closes the player', async () => {
    const { user } = await tab(() => [tl('a')]);
    await user.click(await screen.findByRole('button', { name: /a\.gcode\.3mf/ }));
    await screen.findByRole('dialog', { name: 'a.gcode.3mf' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});
