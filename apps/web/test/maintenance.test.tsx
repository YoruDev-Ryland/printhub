import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MaintenanceTaskView, PrinterSummary, Role } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { snapshot, summary } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const DAY = 86_400_000;

const task = (id: string, o: Partial<MaintenanceTaskView> = {}): MaintenanceTaskView => ({
  id,
  printerId: 'v1',
  printerName: 'Voron',
  name: `Task ${id}`,
  unit: 'hours',
  every: 200,
  used: 20,
  ratio: 0.1,
  state: 'ok',
  lastDoneAt: Date.now() - 3 * DAY,
  lastDoneBy: { id: 'u2', username: 'sam' },
  canManage: true,
  ...o,
});

const list = (tasks: MaintenanceTaskView[]) => ({ status: 200, body: { tasks } });

async function open(path: string, printers: PrinterSummary[], extra: ApiMock = {}) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/printers': () => ({ status: 200, body: printers }),
    'GET /api/maintenance': () => list([]),
    ...extra,
  });
  const utils = renderApp(path);
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    for (const p of printers) ws.message({ type: 'snapshot', snapshot: snapshot(p.id, { state: 'idle', job: null }) });
  });
  return { ...api, ...utils, ws, user: userEvent.setup() };
}

const rowOf = (name: string) => screen.findByRole('listitem', { name });

describe('Maintenance page', () => {
  it('lists the tasks of every printer, most urgent first, with their state in words', async () => {
    await open('/maintenance', [summary('v1', 'Voron'), summary('p1', 'Prusa', 'viewer')], {
      'GET /api/maintenance': () =>
        list([
          task('a', { name: 'Replace nozzle', printerId: 'p1', printerName: 'Prusa', used: 260, ratio: 1.3, state: 'overdue', canManage: false }),
          task('b', { name: 'Grease rods', unit: 'prints', every: 50, used: 52, ratio: 1.04, state: 'due' }),
          task('c', { name: 'Check belts', unit: 'days', every: 30, used: 27.5, ratio: 0.92, state: 'soon', lastDoneBy: null }),
          task('d', { name: 'Clean bed', used: 12.5, ratio: 0.06 }),
        ]),
    });
    expect(screen.getByRole('heading', { name: 'Maintenance', level: 1 })).toBeInTheDocument();
    expect(screen.getByText('What your printers need, soonest first.')).toBeInTheDocument();
    // The loading rows are list items too: wait for a real one.
    await screen.findByRole('listitem', { name: 'Replace nozzle, Prusa' });
    const rows = screen.getAllByRole('listitem');
    // Each row names its printer too, so the same task on two printers reads apart.
    expect(rows.map((r) => r.getAttribute('aria-label'))).toEqual(['Replace nozzle, Prusa', 'Grease rods, Voron', 'Check belts, Voron', 'Clean bed, Voron']);

    const overdue = within(rows[0]!);
    expect(overdue.getByText('Overdue')).toBeInTheDocument();
    expect(overdue.getByText('260 of 200 print hours')).toBeInTheDocument();
    expect(overdue.getByRole('link', { name: 'Prusa' })).toHaveAttribute('href', '/printers/p1/maintenance');
    expect(overdue.queryByRole('button', { name: 'Mark done' })).not.toBeInTheDocument();

    expect(within(rows[1]!).getByText('Due')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('52 of 50 prints')).toBeInTheDocument();
    expect(within(rows[1]!).getByRole('button', { name: 'Mark done' })).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Soon')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('27.5 of 30 days')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Not done yet')).toBeInTheDocument();
    expect(within(rows[3]!).getByText('OK')).toBeInTheDocument();
    expect(within(rows[3]!).getByText('Done 3 days ago by sam')).toBeInTheDocument();
  });

  it('says so when no printer has tasks', async () => {
    await open('/maintenance', [summary('v1', 'Voron')]);
    expect(await screen.findByText('No maintenance tasks on the printers you can see.')).toBeInTheDocument();
  });

  it('shows the error with a retry', async () => {
    let fail = true;
    const { user } = await open('/maintenance', [summary('v1', 'Voron')], {
      'GET /api/maintenance': () => (fail ? { status: 500, body: { error: 'nope' } } : list([task('a', { name: 'Clean bed' })])),
    });
    // The page's list shares its query with the nav badge, so both read the same failure.
    await screen.findByText('nope');
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await rowOf('Clean bed, Voron')).toBeInTheDocument();
  });

  it('reloads when a print ends', async () => {
    let tasks = [task('a', { name: 'Clean bed' })];
    const { ws } = await open('/maintenance', [summary('v1', 'Voron')], { 'GET /api/maintenance': () => list(tasks) });
    await rowOf('Clean bed, Voron');
    tasks = [task('a', { name: 'Clean bed', used: 190, ratio: 0.95, state: 'soon' })];
    act(() => ws.message({ type: 'job', job: { id: 'j1', printerId: 'v1', status: 'finished' } }));
    expect(await screen.findByText('190 of 200 print hours')).toBeInTheDocument();
  });
});

describe('Printer Maintenance tab', () => {
  const tab = (role: Role, tasks: MaintenanceTaskView[], extra: ApiMock = {}) =>
    open('/printers/v1/maintenance', [summary('v1', 'Voron', role)], {
      'GET /api/printers/v1/maintenance': () => list(tasks),
      'GET /api/printers/v1/hotends': () => ({ status: 200, body: [] }),
      ...extra,
    });

  it('sits after Timelapses and lists only this printer’s tasks, without actions for people who don’t manage it', async () => {
    await tab('viewer', [task('a', { name: 'Clean bed', canManage: false })]);
    const tabs = await screen.findByRole('navigation', { name: 'Printer sections' });
    expect(within(tabs).getAllByRole('link').map((l) => l.textContent)).toEqual(['Overview', 'Queue', 'History', 'Timelapses', 'Maintenance']);
    const row = await rowOf('Clean bed');
    expect(within(row).queryByRole('link', { name: 'Voron' })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Mark done' })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /More actions/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add task' })).not.toBeInTheDocument();
  });

  it('has its own empty states for the owner and for everyone else', async () => {
    await tab('owner', []);
    expect(await screen.findByText('No maintenance tasks yet. Add one to get reminders.')).toBeInTheDocument();
  });

  it('tells a viewer that the printer has no tasks', async () => {
    await tab('viewer', []);
    expect(await screen.findByText('No maintenance tasks for this printer.')).toBeInTheDocument();
  });

  it('the owner adds a task', async () => {
    let tasks: MaintenanceTaskView[] = [];
    const { user, calls } = await tab('owner', [], {
      'GET /api/printers/v1/maintenance': () => list(tasks),
      'POST /api/printers/v1/maintenance': () => {
        tasks = [task('n', { name: 'Clean the nozzle', unit: 'prints', every: 25, used: 0, ratio: 0, lastDoneBy: null })];
        return { status: 201, body: tasks[0] };
      },
    });
    await screen.findByText('No maintenance tasks yet. Add one to get reminders.');
    await user.click(screen.getByRole('button', { name: 'Add task' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add task' });
    await user.type(within(dialog).getByLabelText('Task'), 'Clean the nozzle');
    await user.type(within(dialog).getByLabelText('Every'), '25');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Unit' }), 'prints');
    await user.click(within(dialog).getByRole('button', { name: 'Add task' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/printers/v1/maintenance')?.body).toEqual({
      name: 'Clean the nozzle',
      unit: 'prints',
      every: 25,
    });
    const row = await rowOf('Clean the nozzle');
    expect(within(row).getByText('0 of 25 prints')).toBeInTheDocument();
  });

  it('shows the server’s answer inside the dialog when the task doesn’t pass', async () => {
    const { user } = await tab('owner', [], {
      'POST /api/printers/v1/maintenance': () => ({ status: 400, body: { error: 'Use a whole number from 1 to 3650' } }),
    });
    await user.click(await screen.findByRole('button', { name: 'Add task' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add task' });
    await user.type(within(dialog).getByLabelText('Task'), 'Check belts');
    await user.type(within(dialog).getByLabelText('Every'), '9000');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Unit' }), 'days');
    await user.click(within(dialog).getByRole('button', { name: 'Add task' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Use a whole number from 1 to 3650');
    expect(screen.getByRole('dialog', { name: 'Add task' })).toBeInTheDocument();
  });

  it('the owner edits a task', async () => {
    let tasks = [task('a', { name: 'Clean bed' })];
    const { user, calls } = await tab('owner', tasks, {
      'GET /api/printers/v1/maintenance': () => list(tasks),
      'PATCH /api/maintenance/a': () => {
        tasks = [task('a', { name: 'Clean the bed', every: 100, ratio: 0.2 })];
        return { status: 200, body: tasks[0] };
      },
    });
    await user.click(within(await rowOf('Clean bed')).getByRole('button', { name: 'More actions for Clean bed' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit task' });
    expect(within(dialog).getByLabelText('Every')).toHaveValue(200);
    expect(within(dialog).getByRole('combobox', { name: 'Unit' })).toHaveValue('hours');
    await user.clear(within(dialog).getByLabelText('Task'));
    await user.type(within(dialog).getByLabelText('Task'), 'Clean the bed');
    await user.clear(within(dialog).getByLabelText('Every'));
    await user.type(within(dialog).getByLabelText('Every'), '100');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls.find((c) => c.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: '/api/maintenance/a',
      body: { name: 'Clean the bed', unit: 'hours', every: 100 },
    });
    expect(await screen.findByText('20 of 100 print hours')).toBeInTheDocument();
  });

  it('the owner deletes a task after confirming', async () => {
    let tasks = [task('a', { name: 'Clean bed' })];
    const { user, calls } = await tab('owner', tasks, {
      'GET /api/printers/v1/maintenance': () => list(tasks),
      'DELETE /api/maintenance/a': () => {
        tasks = [];
        return { status: 204 };
      },
    });
    await user.click(within(await rowOf('Clean bed')).getByRole('button', { name: 'More actions for Clean bed' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete this task?' });
    expect(within(confirm).getByText('Its reminders stop. This can’t be undone.')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/maintenance/a')).toBe(true));
    expect(await screen.findByText('No maintenance tasks yet. Add one to get reminders.')).toBeInTheDocument();
  });

  it('marks a task done in one click', async () => {
    let tasks = [task('a', { name: 'Clean bed', used: 210, ratio: 1.05, state: 'due' })];
    const { user, calls } = await tab('owner', tasks, {
      'GET /api/printers/v1/maintenance': () => list(tasks),
      'POST /api/maintenance/a/done': () => {
        tasks = [task('a', { name: 'Clean bed', used: 0, ratio: 0, lastDoneAt: Date.now(), lastDoneBy: { id: 'u1', username: 'robin' } })];
        return { status: 200, body: tasks[0] };
      },
    });
    const row = await rowOf('Clean bed');
    expect(within(row).getByText('Due')).toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: 'Mark done' }));
    expect(await within(row).findByText('Done just now by robin')).toBeInTheDocument();
    expect(within(row).getByText('OK')).toBeInTheDocument();
    expect(within(row).getByText('0 of 200 print hours')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/maintenance/a/done')).toHaveLength(1);
  });
});

describe('Overview maintenance panel', () => {
  const overview = (tasks: MaintenanceTaskView[]) =>
    open('/printers/v1', [summary('v1', 'Voron', 'viewer')], { 'GET /api/printers/v1/maintenance': () => list(tasks) });

  it('shows only the tasks that need attention', async () => {
    await overview([
      task('a', { name: 'Replace nozzle', used: 251, ratio: 1.255, state: 'overdue' }),
      task('b', { name: 'Check belts', used: 185, ratio: 0.925, state: 'soon' }),
      task('c', { name: 'Clean bed' }),
    ]);
    const panel = await screen.findByRole('region', { name: 'Maintenance' });
    expect(within(panel).getAllByRole('listitem').map((r) => r.getAttribute('aria-label'))).toEqual(['Replace nozzle', 'Check belts']);
    expect(within(panel).getByText('Overdue')).toBeInTheDocument();
    expect(within(panel).getByText('251 of 200 print hours')).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: 'All tasks' })).toHaveAttribute('href', '/printers/v1/maintenance');
  });

  it('is absent while every task is fine', async () => {
    const { queryClient } = await overview([task('c', { name: 'Clean bed' })]);
    await waitFor(() => expect(queryClient.getQueryState(['maintenance', 'printer', 'v1'])?.status).toBe('success'));
    await screen.findByRole('region', { name: 'Up next' });
    expect(screen.queryByRole('region', { name: 'Maintenance' })).not.toBeInTheDocument();
  });
});
