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
  return screen.findByRole('group', { name: 'Account' });
}

describe('AppShell', () => {
  it('shows all top-level tabs with Printers active', async () => {
    mockApi(signedIn(false));
    renderApp('/printers');
    const nav = await screen.findByRole('navigation', { name: /main/i });
    for (const tab of ['Printers', 'Files', 'History', 'Stats', 'Maintenance']) {
      expect(within(nav).getByRole('link', { name: tab })).toBeInTheDocument();
    }
    expect(within(nav).getByRole('link', { name: 'Printers' })).toHaveAttribute('aria-current', 'page');
    // The queue lives on each printer's page, not in the bar.
    expect(within(nav).queryByRole('link', { name: 'Queue' })).not.toBeInTheDocument();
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

describe('The bar’s menus', () => {
  it('the account menu switches the theme and closes with Escape, giving focus back', async () => {
    mockApi(signedIn(false));
    renderApp('/printers');
    const user = userEvent.setup();
    const trigger = await screen.findByRole('button', { name: /account menu/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);
    const menu = await screen.findByRole('group', { name: 'Account' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.click(within(menu).getByRole('button', { name: 'Light' }));
    expect(document.documentElement).toHaveAttribute('data-theme', 'light');
    expect(within(menu).getByRole('button', { name: 'Light' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(menu).getByRole('button', { name: 'Dark' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Account' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('Menu lists every section and the account links, and closes when one is followed', async () => {
    mockApi(signedIn(true));
    const { router } = renderApp('/printers');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Menu' }));
    const menu = await screen.findByRole('group', { name: 'Menu' });
    const sections = within(menu).getByRole('navigation', { name: 'Sections' });
    expect(within(sections).getAllByRole('link').map((a) => a.querySelector('b')?.textContent)).toEqual(['Printers', 'Files', 'History', 'Stats', 'Maintenance']);
    expect(within(menu).getByRole('link', { name: 'People & access' })).toBeInTheDocument();
    await user.click(within(sections).getByRole('link', { name: /Files/ }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/files'));
    expect(screen.queryByRole('group', { name: 'Menu' })).not.toBeInTheDocument();
  });

  it('hovering Printers lists each printer with what it is doing and what is waiting on you', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('hover'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    mockApi({ ...signedIn(true), 'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'H2C'), summary('p2', 'Voron')] }) });
    renderApp('/files');
    const user = userEvent.setup();
    const nav = await screen.findByRole('navigation', { name: /main/i });
    await user.hover(within(nav).getByRole('link', { name: 'Printers' }));
    const menu = await screen.findByRole('group', { name: 'Printers menu' });
    expect(await within(menu).findByRole('link', { name: /H2C/ })).toHaveAttribute('href', '/printers/p1');
    expect(within(menu).getByRole('link', { name: /Voron/ })).toHaveAttribute('href', '/printers/p2');
    expect(within(menu).getByText('Nothing is waiting on you.')).toBeInTheDocument();
    expect(within(menu).getByRole('link', { name: 'Nothing waiting' })).toHaveAttribute('href', '/queue');
    expect(within(menu).getByRole('link', { name: 'Add or set up a printer' })).toBeInTheDocument();
  });
});
