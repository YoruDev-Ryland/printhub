import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AdminNotificationsView, PrinterConfigView, PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { snapshot, summary } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const WEBHOOK = 'https://discord.com/api/webhooks/123/abc-def';

const unset: AdminNotificationsView = { discord: { configured: false, kinds: ['finished', 'failed', 'attention', 'bed', 'maintenance'] } };
const set: AdminNotificationsView = { discord: { configured: true, kinds: ['finished', 'failed', 'attention', 'bed'] } };

function renderAdmin(view: AdminNotificationsView, extra: ApiMock = {}, admin = true) {
  const api = mockApi({
    ...signedIn(admin),
    'GET /api/admin/notifications': () => ({ status: 200, body: view }),
    ...extra,
  });
  return { ...api, ...renderApp('/settings/notifications') };
}

const put = (calls: { method: string; path: string; body: unknown }[], path: string) =>
  calls.find((c) => c.method === 'PUT' && c.path === path)?.body;

describe('Settings: Notifications', () => {
  it('is a tab for admins, with the new intro', async () => {
    renderAdmin(unset);
    expect(await screen.findByText('Connect printers, the PCs that run them, Discord, and filament prices.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Notifications' })).toHaveAttribute('href', '/settings/notifications');
    expect(await screen.findByText('Post to a Discord channel. Each printer’s owner chooses whether their printer posts here.')).toBeInTheDocument();
  });

  it('is hidden from non-admins', async () => {
    const { calls } = renderAdmin(unset, {}, false);
    await screen.findByRole('heading', { name: /not found|isn’t here|find that/i });
    expect(screen.queryByRole('link', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/admin/notifications')).toBe(false);
  });

  it('shows the stored kinds and a placeholder for a saved webhook', async () => {
    renderAdmin(set);
    const url = await screen.findByLabelText('Webhook URL');
    expect(url).toHaveAttribute('type', 'password');
    expect(url).toHaveAttribute('placeholder', 'Saved — paste a new URL to replace');
    expect(screen.getByRole('checkbox', { name: 'Finished prints' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Beds to clear' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Approval requests' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Maintenance due' })).not.toBeChecked();
  });

  it('saves the URL with the kinds', async () => {
    const { calls } = renderAdmin(unset, { 'PUT /api/admin/notifications/discord': () => ({ status: 204 }) });
    await userEvent.type(await screen.findByLabelText('Webhook URL'), WEBHOOK);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Approval requests' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(put(calls, '/api/admin/notifications/discord')).toEqual({ url: WEBHOOK, kinds: ['finished', 'failed', 'attention', 'bed', 'approval', 'maintenance'] }),
    );
  });

  it('says Saved. after the first save, once the stored values come back', async () => {
    let stored = unset;
    renderAdmin(unset, {
      'GET /api/admin/notifications': () => ({ status: 200, body: stored }),
      'PUT /api/admin/notifications/discord': () => {
        stored = set;
        return { status: 204 };
      },
    });
    await userEvent.type(await screen.findByLabelText('Webhook URL'), WEBHOOK);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
  });

  it('saves changed kinds alone', async () => {
    const { calls } = renderAdmin(set, { 'PUT /api/admin/notifications/discord': () => ({ status: 204 }) });
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Failed prints' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put(calls, '/api/admin/notifications/discord')).toEqual({ kinds: ['finished', 'attention', 'bed'] }));
  });

  it('removes the webhook with url null after confirming', async () => {
    const { calls } = renderAdmin(set, { 'PUT /api/admin/notifications/discord': () => ({ status: 204 }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Remove webhook' }));
    await waitFor(() => expect(put(calls, '/api/admin/notifications/discord')).toEqual({ url: null }));
  });

  it('shows the server’s refusal as it is', async () => {
    renderAdmin(unset, { 'PUT /api/admin/notifications/discord': () => ({ status: 400, body: { error: "That isn't a Discord webhook URL" } }) });
    await userEvent.type(await screen.findByLabelText('Webhook URL'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText("That isn't a Discord webhook URL")).toBeInTheDocument();
  });

  it('sends a test and shows the outcome', async () => {
    let answer: { status: number; body?: unknown } = { status: 204 };
    renderAdmin(set, { 'POST /api/admin/notifications/discord/test': () => answer });
    const button = await screen.findByRole('button', { name: 'Send a test' });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    expect(await screen.findByText('Sent. Check the channel.')).toBeInTheDocument();
    answer = { status: 502, body: { error: "Couldn't deliver the test: the server answered 500" } };
    await userEvent.click(button);
    expect(await screen.findByText("Couldn't deliver the test: the server answered 500")).toBeInTheDocument();
    expect(screen.queryByText('Sent. Check the channel.')).not.toBeInTheDocument();
  });

  it('has a test button that waits for a webhook', async () => {
    renderAdmin(unset);
    expect(await screen.findByRole('button', { name: 'Send a test' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
  });

  it('shows a load error with retry', async () => {
    renderAdmin(unset, { 'GET /api/admin/notifications': () => ({ status: 500, body: { error: 'Boom' } }) });
    expect(await screen.findByText('Boom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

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
  sharedDiscordConfigured: true,
  timelapse: false,
  ...o,
});

describe('Printer settings: Discord', () => {
  function renderPrinter(view: PrinterConfigView, extra: ApiMock = {}) {
    const api = mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'Voron')] }),
      'GET /api/printers/p1/config': () => ({ status: 200, body: view }),
      ...extra,
    });
    return { ...api, ...renderApp('/printers/p1/settings') };
  }

  it('turns on sharing with a PATCH', async () => {
    const { calls } = renderPrinter(config(), { 'PATCH /api/printers/p1': () => ({ status: 200, body: summary('p1', 'Voron') }) });
    const toggle = await screen.findByRole('switch', { name: 'Post this printer’s notifications to the shared Discord channel' });
    expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ discordShared: true }));
    await waitFor(() => expect(toggle).toBeChecked());
    expect(screen.getByText('Everyone in that channel sees these posts, including file names and who started each print.')).toBeInTheDocument();
  });

  it('keeps the switch usable and says so when no shared channel exists', async () => {
    renderPrinter(config({ sharedDiscordConfigured: false }));
    const toggle = await screen.findByRole('switch', { name: 'Post this printer’s notifications to the shared Discord channel' });
    expect(toggle).toBeEnabled();
    expect(screen.getByText('No shared channel is set up yet.')).toBeInTheDocument();
  });

  it('saves an own webhook with a PUT', async () => {
    const { calls } = renderPrinter(config(), { 'PUT /api/printers/p1/discord': () => ({ status: 204 }) });
    await userEvent.type(await screen.findByLabelText('Own webhook (optional)'), WEBHOOK);
    await userEvent.click(screen.getByRole('button', { name: 'Save webhook' }));
    await waitFor(() => expect(put(calls, '/api/printers/p1/discord')).toEqual({ url: WEBHOOK }));
    expect(await screen.findByRole('button', { name: 'Remove webhook' })).toBeInTheDocument();
  });

  it('removes an own webhook and tests it', async () => {
    const { calls } = renderPrinter(config({ hasDiscordWebhook: true }), {
      'PUT /api/printers/p1/discord': () => ({ status: 204 }),
      'POST /api/printers/p1/discord/test': () => ({ status: 204 }),
    });
    expect(await screen.findByLabelText('Own webhook (optional)')).toHaveAttribute('placeholder', 'Saved — paste a new URL to replace');
    await userEvent.click(screen.getByRole('button', { name: 'Send a test' }));
    expect(await screen.findByText('Sent. Check the channel.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove webhook' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(put(calls, '/api/printers/p1/discord')).toEqual({ url: null }));
  });

  it('shows the server’s refusal of a bad webhook', async () => {
    renderPrinter(config(), { 'PUT /api/printers/p1/discord': () => ({ status: 400, body: { error: "That isn't a Discord webhook URL" } }) });
    await userEvent.type(await screen.findByLabelText('Own webhook (optional)'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Save webhook' }));
    expect(await screen.findByText("That isn't a Discord webhook URL")).toBeInTheDocument();
  });
});

describe('Bed link', () => {
  async function renderBed(path: string, printer: PrinterSummary, snap: PrinterSnapshot, command: ApiMock[string] = () => ({ status: 202 })) {
    const api = mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [printer] }),
      'GET /api/printers/c5/temps': () => ({ status: 200, body: [] }),
      'GET /api/printers/c5/access': () => ({ status: 200, body: [] }),
      'POST /api/printers/c5/commands': command,
    });
    const utils = renderApp(path);
    await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
    const ws = FakeWebSocket.find('/api/live')!;
    act(() => {
      ws.open();
      ws.message({ type: 'snapshot', snapshot: snap });
    });
    return { ...api, ...utils };
  }
  const idle = snapshot('c5', { state: 'idle', bedClear: false, job: null });

  it('opens the confirm dialog for an operator on an idle printer, then clears the parameter', async () => {
    const { calls, router } = await renderBed('/printers/c5?confirm-bed=1', summary('c5', 'Creator 5 Pro', 'operator'), idle);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Confirm the bed is clear?');
    await waitFor(() => expect(router.state.location.search).toBe(''));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm bed clear' }));
    await waitFor(() => expect(calls.find((c) => c.path === '/api/printers/c5/commands')?.body).toEqual({ kind: 'confirmBedClear' }));
  });

  it('shows a refused confirmation inside the dialog', async () => {
    await renderBed('/printers/c5?confirm-bed=1', summary('c5', 'Creator 5 Pro', 'operator'), idle, () => ({
      status: 409,
      body: { error: 'Not now' },
    }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toBeInTheDocument();
    const button = within(dialog).getByRole('button', { name: 'Confirm bed clear' });
    await userEvent.click(button);
    expect(await within(await screen.findByRole('alertdialog')).findByText('Not now')).toBeInTheDocument();
  });

  it('does not open for a viewer', async () => {
    const { router } = await renderBed('/printers/c5?confirm-bed=1', summary('c5', 'Creator 5 Pro', 'viewer'), idle);
    await screen.findByRole('heading', { level: 1, name: /Creator 5 Pro/ });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await waitFor(() => expect(router.state.location.search).toBe(''));
  });

  it('does not open while the printer is printing', async () => {
    await renderBed('/printers/c5?confirm-bed=1', summary('c5', 'Creator 5 Pro', 'operator'), snapshot('c5', { state: 'printing' }));
    await screen.findByRole('heading', { level: 1, name: /Creator 5 Pro/ });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('does nothing without the parameter', async () => {
    await renderBed('/printers/c5', summary('c5', 'Creator 5 Pro', 'operator'), idle);
    await screen.findByRole('heading', { level: 1, name: /Creator 5 Pro/ });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});
