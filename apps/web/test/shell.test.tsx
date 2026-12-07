import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockApi, renderApp, signedIn } from './helpers';
import type { MaintenanceState, MaintenanceTaskView } from '@printhub/shared';
import { summary } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

async function openAccountMenu() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: /account menu/i }));
  return screen.findByRole('menu');
}

describe('AppShell', () => {
  it('shows all top-level tabs with Printers active', async () => {
    mockApi(signedIn(false));
    renderApp('/printers');
    const nav = await screen.findByRole('navigation', { name: /main/i });
    for (const tab of ['Printers', 'Queue', 'Files', 'History', 'Stats', 'Maintenance']) {
      expect(within(nav).getByRole('link', { name: tab })).toBeInTheDocument();
    }
    expect(within(nav).getByRole('link', { name: 'Printers' })).toHaveAttribute('aria-current', 'page');
  });

  it('hides "People & access" for non-admins', async () => {
    mockApi(signedIn(false));
    renderApp('/printers');
    const menu = await openAccountMenu();
    expect(within(menu).queryByText('People & access')).not.toBeInTheDocument();
    expect(within(menu).getByText('Log out')).toBeInTheDocument();
    expect(within(menu).getByText('Dark')).toBeInTheDocument();
    expect(within(menu).getByText('Light')).toBeInTheDocument();
  });

  it('shows "People & access" for admins', async () => {
    mockApi(signedIn(true));
    renderApp('/printers');
    const menu = await openAccountMenu();
    expect(within(menu).getByText('People & access')).toBeInTheDocument();
  });

  const mtask = (id: string, state: MaintenanceState, canManage = true): MaintenanceTaskView => ({
    id,
    printerId: 'p1',
    printerName: 'H2C',
    name: id,
    unit: 'hours',
    every: 100,
    used: 0,
    ratio: 0,
    state,
    lastDoneAt: 0,
    lastDoneBy: null,
    canManage,
  });

  it('counts the due and overdue maintenance tasks the user manages on the Maintenance tab', async () => {
    mockApi({
      ...signedIn(false),
      'GET /api/maintenance': () => ({
        status: 200,
        body: { tasks: [mtask('a', 'overdue'), mtask('b', 'due'), mtask('c', 'due', false), mtask('d', 'soon'), mtask('e', 'ok')] },
      }),
    });
    renderApp('/printers');
    const nav = await screen.findByRole('navigation', { name: /main/i });
    const tab = await within(nav).findByRole('link', { name: 'Maintenance, 2 due' });
    expect(tab).toHaveTextContent('Maintenance2');
  });

  it('shows no maintenance badge when nothing the user manages is due', async () => {
    mockApi({
      ...signedIn(false),
      'GET /api/maintenance': () => ({ status: 200, body: { tasks: [mtask('c', 'overdue', false), mtask('d', 'soon')] } }),
    });
    const { queryClient } = renderApp('/printers');
    const nav = await screen.findByRole('navigation', { name: /main/i });
    await vi.waitFor(() => expect(queryClient.getQueryState(['maintenance', 'all'])?.status).toBe('success'));
    expect(within(nav).getByRole('link', { name: 'Maintenance' })).toHaveTextContent(/^Maintenance$/);
  });

  it('"Upload & print" is enabled and offers a picker for sliced files', async () => {
    mockApi({ ...signedIn(false), 'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'H2C', 'operator')] }) });
    renderApp('/printers');
    expect(await screen.findByRole('button', { name: /upload & print/i })).toBeEnabled();
    expect(screen.getByLabelText('Upload & print', { selector: 'input' })).toHaveAttribute('accept', '.gcode,.gco,.g,.3mf');
  });

  it('log out calls the API and lands on /login', async () => {
    const { calls } = mockApi({ ...signedIn(false), 'POST /api/auth/logout': () => ({ status: 204 }) });
    const { router } = renderApp('/printers');
    const user = userEvent.setup();
    const menu = await openAccountMenu();
    await user.click(within(menu).getByText('Log out'));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/auth/logout')).toBe(true);
  });
});
