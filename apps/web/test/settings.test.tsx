import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AdminPrinterSummary, AgentSummary, PrinterAccessEntry, PrinterConfigView, UserSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn } from './helpers';
import { snapshot, summary } from './fixtures';
import { FakeWebSocket } from './fake-ws';
import { configWithDefaults } from '../src/components/PrinterConfigFields';

afterEach(() => vi.unstubAllGlobals());

const agent = (id: string, name: string, o: Partial<AgentSummary> = {}): AgentSummary => ({
  id,
  name,
  connected: false,
  lastSeenAt: null,
  version: null,
  platform: null,
  printerCount: 0,
  canPrint: null,
  canUpdate: null,
  autoUpdate: true,
  updateTo: null,
  update: null,
  busyPrinters: 0,
  ...o,
});

const moonrakerConfig = (o: Partial<PrinterConfigView> = {}): PrinterConfigView => ({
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
  ...o,
});

const directory = [
  { id: 'u1', username: 'robin' },
  { id: 'u2', username: 'sam' },
];

describe('Add printer', () => {
  function mock(extra = {}) {
    return mockApi({
      ...signedIn(true),
      'GET /api/admin/printers': () => ({ status: 200, body: [] }),
      'GET /api/admin/agents': () => ({ status: 200, body: [agent('a1', 'Workshop PC')] }),
      'GET /api/users/directory': () => ({ status: 200, body: directory }),
      ...extra,
    });
  }

  async function fillMoonraker(host: string) {
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add printer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add a printer' });
    await user.type(within(dialog).getByLabelText('Name'), 'Voron');
    await user.type(within(dialog).getByLabelText('Host'), host);
    await user.type(within(dialog).getByLabelText(/API key/), 'k');
    // the only agent is the default, and you are the default owner
    await vi.waitFor(() => expect(within(dialog).getByLabelText('Connected through')).toHaveValue('a1'));
    expect(within(dialog).getByRole('checkbox', { name: /robin/ })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: /sam/ })).not.toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: 'Add printer' }));
    return dialog;
  }

  it('posts the printer with config, secrets, owners and the only agent', async () => {
    const { calls } = mock({
      'POST /api/printers': () => ({ status: 201, body: { ...summary('p9', 'Voron'), driver: 'moonraker' } }),
    });
    renderApp('/settings/printers');
    await fillMoonraker('printer.lan');
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        method: 'POST',
        path: '/api/printers',
        body: {
          name: 'Voron',
          driver: 'moonraker',
          config: { host: 'printer.lan', port: 7125, tls: false },
          secrets: { apiKey: 'k' },
          ownerUserIds: ['u1'],
          agentId: 'a1',
        },
      }),
    );
  });

  it('shows the server’s 400 message inline', async () => {
    const msg = 'Invalid config for driver "moonraker": host: host only, no scheme or port';
    mock({ 'POST /api/printers': () => ({ status: 400, body: { error: msg } }) });
    renderApp('/settings/printers');
    const dialog = await fillMoonraker('http://printer.lan');
    expect(await within(dialog).findByText(msg)).toBeInTheDocument();
  });
});

describe('Printer settings tab', () => {
  function mock(isAdmin: boolean, extra = {}) {
    return mockApi({
      ...signedIn(isAdmin),
      'GET /api/printers': () => ({ status: 200, body: [{ ...summary('p1', 'Voron'), driver: 'moonraker' }] }),
      'GET /api/printers/p1/config': () => ({ status: 200, body: moonrakerConfig() }),
      'GET /api/admin/agents': () => ({ status: 200, body: [agent('a1', 'Workshop PC')] }),
      ...extra,
    });
  }

  it('shows the API key as set without its value, and replacing it PUTs only secrets', async () => {
    const { calls } = mock(false, { 'PUT /api/printers/p1/secrets': () => ({ status: 204 }) });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    expect(await screen.findByText('API key · Set')).toBeInTheDocument();
    expect(screen.getByLabelText('Host')).toHaveValue('printer.lan');
    await user.click(screen.getByRole('button', { name: 'Replace' }));
    await user.type(screen.getByLabelText('New API key'), 'n3w');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PUT', path: '/api/printers/p1/secrets', body: { apiKey: 'n3w' } }),
    );
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
  });

  it('saves a rename with PATCH and refreshes the printer list', async () => {
    const { calls } = mock(false, {
      'PATCH /api/printers/p1': () => ({ status: 200, body: { ...summary('p1', 'Voron 2.4'), driver: 'moonraker' } }),
    });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    const name = await screen.findByLabelText('Name');
    const listReads = () => calls.filter((c) => c.method === 'GET' && c.path === '/api/printers').length;
    const before = listReads();
    await user.clear(name);
    await user.type(name, 'Voron 2.4');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PATCH', path: '/api/printers/p1', body: { name: 'Voron 2.4' } }),
    );
    await vi.waitFor(() => expect(listReads()).toBeGreaterThan(before));
    expect(calls.filter((c) => c.path === '/api/printers/p1/secrets')).toHaveLength(0);
  });

  it('shows a config 400 inline', async () => {
    const msg = 'Invalid config for driver "moonraker": port: Too big';
    mock(false, { 'PATCH /api/printers/p1': () => ({ status: 400, body: { error: msg } }) });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    const port = await screen.findByLabelText('Port');
    await user.clear(port);
    await user.type(port, '99999');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(msg)).toBeInTheDocument();
  });

  it('a stored Moonraker config without port or tls is not dirty on load; a real change still saves', async () => {
    const { calls } = mock(false, {
      'GET /api/printers/p1/config': () => ({ status: 200, body: moonrakerConfig({ config: { host: 'printer.lan' } }) }),
      'PATCH /api/printers/p1': () => ({ status: 200, body: { ...summary('p1', 'Voron'), driver: 'moonraker' } }),
    });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    expect(await screen.findByLabelText('Port')).toHaveValue(7125);
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    const host = screen.getByLabelText('Host');
    await user.clear(host);
    await user.type(host, 'voron.lan');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PATCH', path: '/api/printers/p1', body: { config: { host: 'voron.lan', tls: false, port: 7125 } } }),
    );
  });

  it('configWithDefaults applies the driver schema defaults (Moonraker port 7125, tls false) and nothing else', () => {
    expect(configWithDefaults('moonraker', { host: 'h' })).toEqual({ host: 'h', port: 7125, tls: false });
    expect(configWithDefaults('moonraker', { host: 'h', port: 80, tls: true })).toEqual({ host: 'h', port: 80, tls: true });
    expect(configWithDefaults('sim', { profile: 'h2c' })).toEqual({ profile: 'h2c' });
  });

  it('shows "Connected through" read-only to a non-admin owner', async () => {
    mock(false, {
      'GET /api/printers/p1/config': () => ({ status: 200, body: moonrakerConfig({ agent: { id: 'a1', name: 'Workshop PC', canPrint: null } }) }),
    });
    renderApp('/printers/p1/settings');
    expect(await screen.findByText('Workshop PC')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Connected through' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete printer/i })).not.toBeInTheDocument();
    expect(screen.getByText('Only a site admin who owns this printer can move it to another PC.')).toBeInTheDocument();
  });

  it('a site admin without manage on the printer gets no settings and no agent picker', async () => {
    const { calls } = mockApi({
      ...signedIn(true),
      'GET /api/printers': () => ({ status: 200, body: [{ ...summary('p1', 'Voron', 'viewer'), driver: 'moonraker' }] }),
      'GET /api/admin/agents': () => ({ status: 200, body: [agent('a1', 'Workshop PC')] }),
    });
    renderApp('/printers/p1/settings');
    expect(await screen.findByText(/only owners can change this printer’s settings/i)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Connected through' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/printers/p1/config')).toBe(false);
  });

  it('lets a site admin move the printer to an agent', async () => {
    const { calls } = mock(true, {
      'PATCH /api/printers/p1': () => ({ status: 200, body: { ...summary('p1', 'Voron'), driver: 'moonraker' } }),
    });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    const select = await screen.findByRole('combobox', { name: 'Connected through' });
    await vi.waitFor(() => expect(within(select).getByRole('option', { name: 'Workshop PC' })).toBeInTheDocument());
    await user.selectOptions(select, 'a1');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PATCH', path: '/api/printers/p1', body: { agentId: 'a1' } }),
    );
  });

  it('needs the exact name before deleting', async () => {
    const { calls } = mock(true, { 'DELETE /api/printers/p1': () => ({ status: 204 }) });
    const { router } = renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete printer…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete Voron?' });
    const confirm = within(dialog).getByRole('button', { name: 'Delete printer' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByRole('textbox'), 'voron');
    expect(confirm).toBeDisabled();
    await user.clear(within(dialog).getByRole('textbox'));
    await user.type(within(dialog).getByRole('textbox'), 'Voron');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await vi.waitFor(() => expect(calls).toContainEqual({ method: 'DELETE', path: '/api/printers/p1', body: undefined }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/printers'));
  });

  it('the Settings model field PATCHes model and clears to null when emptied', async () => {
    let stored: string | null = null;
    const { calls } = mock(false, {
      'GET /api/printers/p1/config': () => ({ status: 200, body: moonrakerConfig({ model: stored }) }),
      'PATCH /api/printers/p1': (body: unknown) => {
        stored = (body as { model: string | null }).model;
        return { status: 200, body: { ...summary('p1', 'Voron'), driver: 'moonraker' } };
      },
    });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    const model = await screen.findByLabelText('Printer model (as your slicer names it)');
    expect(model).toHaveValue('');
    await user.type(model, 'Voron 2.4 350');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PATCH', path: '/api/printers/p1', body: { model: 'Voron 2.4 350' } }),
    );
    await vi.waitFor(() => expect(screen.getByLabelText('Printer model (as your slicer names it)')).toHaveValue('Voron 2.4 350'));
    await user.clear(screen.getByLabelText('Printer model (as your slicer names it)'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: 'PATCH', path: '/api/printers/p1', body: { model: null } }));
  });

  it('the model field suggests the model the printer reports', async () => {
    mock(false);
    renderApp('/printers/p1/settings');
    const ws = await vi.waitFor(() => {
      const found = FakeWebSocket.find('/api/live');
      if (!found) throw new Error('no socket yet');
      return found;
    });
    const snap = snapshot('p1', { info: { firmware: null, latencyMs: null, model: 'Flashforge Creator 5 Pro' } });
    act(() => {
      ws.open();
      ws.message({ type: 'snapshot', snapshot: snap });
    });
    await vi.waitFor(() =>
      expect(screen.getByLabelText('Printer model (as your slicer names it)')).toHaveAttribute('placeholder', 'Flashforge Creator 5 Pro'),
    );
  });

  it('a Bambu printer can choose where prints are uploaded', async () => {
    const { calls } = mock(false, {
      'GET /api/printers': () => ({ status: 200, body: [{ ...summary('p1', 'H2C'), driver: 'bambu' }] }),
      'GET /api/printers/p1/config': () => ({
        status: 200,
        body: moonrakerConfig({ name: 'H2C', driver: 'bambu', config: { host: '192.168.1.50' }, secretKeys: ['serial', 'accessCode'] }),
      }),
      'PATCH /api/printers/p1': () => ({ status: 200, body: { ...summary('p1', 'H2C'), driver: 'bambu' } }),
    });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    const storage = await screen.findByLabelText('Upload to');
    expect(storage).toHaveValue('auto');
    expect(within(storage).getAllByRole('option').map((o) => o.textContent)).toEqual(['Automatic', 'Internal storage', 'USB stick']);
    await user.selectOptions(storage, 'usb');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
        config: { host: '192.168.1.50', verifyCertificate: true, cameraVia: 'direct', storage: 'usb' },
      }),
    );
  });

  it("a Bambu printer on an agent that can't print (or is offline) has no Upload to; one that can print has it", async () => {
    let canPrint: boolean | null = false;
    mock(false, {
      'GET /api/printers': () => ({ status: 200, body: [{ ...summary('p1', 'H2C'), driver: 'bambu' }] }),
      'GET /api/printers/p1/config': () => ({
        status: 200,
        body: moonrakerConfig({
          name: 'H2C',
          driver: 'bambu',
          agent: { id: 'a1', name: 'Workshop PC', canPrint },
          config: { host: '192.168.1.50' },
          secretKeys: ['serial', 'accessCode'],
        }),
      }),
    });
    const first = renderApp('/printers/p1/settings');
    await screen.findByLabelText('Camera via');
    expect(screen.queryByLabelText('Upload to')).not.toBeInTheDocument();
    first.unmount();
    canPrint = null;
    const second = renderApp('/printers/p1/settings');
    await screen.findByLabelText('Camera via');
    expect(screen.queryByLabelText('Upload to')).not.toBeInTheDocument();
    second.unmount();
    canPrint = true;
    renderApp('/printers/p1/settings');
    expect(await screen.findByLabelText('Upload to')).toBeInTheDocument();
  });

  it('a stored Bambu config without storage is not dirty; choosing Automatic leaves storage out', async () => {
    let stored: Record<string, unknown> = { host: '192.168.1.50' };
    const { calls } = mock(false, {
      'GET /api/printers': () => ({ status: 200, body: [{ ...summary('p1', 'H2C'), driver: 'bambu' }] }),
      'GET /api/printers/p1/config': () => ({
        status: 200,
        body: moonrakerConfig({ name: 'H2C', driver: 'bambu', config: stored, secretKeys: ['serial', 'accessCode'] }),
      }),
      'PATCH /api/printers/p1': (body: unknown) => {
        stored = (body as { config: Record<string, unknown> }).config;
        return { status: 200, body: { ...summary('p1', 'H2C'), driver: 'bambu' } };
      },
    });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    const storage = await screen.findByLabelText('Upload to');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    await user.selectOptions(storage, 'usb');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1));
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled());

    await user.selectOptions(screen.getByLabelText('Upload to'), 'auto');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2));
    expect(calls.filter((c) => c.method === 'PATCH')[1]!.body).toEqual({
      config: { host: '192.168.1.50', verifyCertificate: true, cameraVia: 'direct' },
    });
  });

  it('is not open to people who cannot manage the printer', async () => {
    const { calls } = mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'Voron', 'operator')] }),
    });
    renderApp('/printers/p1/settings');
    expect(await screen.findByText(/only owners can change this printer’s settings/i)).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/printers/p1/config')).toBe(false);
  });
});

describe('Agents page', () => {
  function mock(agents: AgentSummary[], extra = {}) {
    return mockApi({
      ...signedIn(true),
      'GET /api/admin/agents': () => ({ status: 200, body: agents }),
      'GET /api/admin/printers': () => ({ status: 200, body: [] }),
      ...extra,
    });
  }

  it('shows a new agent’s key once, with install commands for this hub', async () => {
    mock([], {
      'POST /api/admin/agents': () => ({
        status: 201,
        body: { agent: agent('a1', 'Workshop PC'), key: 'pha_secretkey123' },
      }),
    });
    const { router } = renderApp('/settings/agents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add agent' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add an agent' });
    await user.type(within(dialog).getByLabelText('Name'), 'Workshop PC');
    await user.click(within(dialog).getByRole('button', { name: 'Create agent' }));
    expect(await within(dialog).findByDisplayValue('pha_secretkey123')).toBeInTheDocument();
    const cmd = within(dialog).getByText(/printhub-agent\.exe install/);
    expect(cmd.textContent).toContain(`--hub ${window.location.origin}`);
    expect(cmd.textContent).toContain('--key pha_secretkey123');
    await user.click(within(dialog).getByRole('tab', { name: 'Linux' }));
    expect(within(dialog).getByText(/sudo \.\/printhub-agent install/).textContent).toContain(
      `--hub ${window.location.origin} --key pha_secretkey123`,
    );

    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.body.textContent).not.toContain('pha_secretkey123');
    await router.navigate('/settings/printers');
    await router.navigate('/settings/agents');
    await screen.findByRole('button', { name: 'Add agent' });
    expect(document.body.textContent).not.toContain('pha_secretkey123');
    await user.click(screen.getByRole('button', { name: 'Add agent' }));
    expect(await screen.findByLabelText('Name')).toHaveValue('');
    expect(document.body.textContent).not.toContain('pha_secretkey123');
  });

  async function openNewKey() {
    mock([], {
      'POST /api/admin/agents': () => ({ status: 201, body: { agent: agent('a1', 'Workshop PC'), key: 'pha_secretkey123' } }),
    });
    renderApp('/settings/agents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add agent' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add an agent' });
    await user.type(within(dialog).getByLabelText('Name'), 'Workshop PC');
    await user.click(within(dialog).getByRole('button', { name: 'Create agent' }));
    await within(dialog).findByDisplayValue('pha_secretkey123');
    return { user, dialog };
  }

  it('marks the selected OS tab, and the segmented style covers Tabs triggers', async () => {
    const { user, dialog } = await openNewKey();
    const tab = (name: string) => within(dialog).getByRole('tab', { name });
    expect(tab('Windows')).toHaveAttribute('data-state', 'active');
    expect(tab('Windows')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Linux')).toHaveAttribute('data-state', 'inactive');
    await user.click(tab('Linux'));
    expect(tab('Linux')).toHaveAttribute('data-state', 'active');
    expect(tab('Windows')).toHaveAttribute('data-state', 'inactive');
    // Radix Tabs mark the selected trigger data-state="active" (ToggleGroup uses "on"): the CSS must style both.
    const css = readFileSync(resolve(__dirname, '../src/styles/base.css'), 'utf8');
    expect(css).toMatch(/\.seg-item\[data-state='active'\]/);
  });

  it('updates an agent to a newer release, and switches automatic updates', async () => {
    const pc = agent('a1', 'Workshop PC', { connected: true, version: '0.3.0', canUpdate: true, updateTo: '0.3.1' });
    const { calls } = mock([pc], {
      'POST /api/admin/agents/a1/update': () => ({ status: 202, body: { version: '0.3.1' } }),
      'PATCH /api/admin/agents/a1': () => ({ status: 204 }),
    });
    renderApp('/settings/agents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Update Workshop PC to 0.3.1' }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === 'POST' && c.path === '/api/admin/agents/a1/update')?.body).toEqual({ force: false }));
    const auto = screen.getByRole('checkbox', { name: 'Auto-update' });
    expect(auto).toBeChecked();
    await user.click(auto);
    await vi.waitFor(() => expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ autoUpdate: false }));
  });

  it('asks before updating an agent whose printer is printing', async () => {
    const pc = agent('a1', 'Workshop PC', { connected: true, version: '0.3.0', canUpdate: true, updateTo: '0.3.1', busyPrinters: 1 });
    const { calls } = mock([pc], { 'POST /api/admin/agents/a1/update': () => ({ status: 202, body: { version: '0.3.1' } }) });
    renderApp('/settings/agents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Update Workshop PC to 0.3.1' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Update Workshop PC while printing?' });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Update now' }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ force: true }));
  });

  it('says why an update failed, and that an older agent needs the setup once', async () => {
    mock([
      agent('a1', 'Workshop PC', {
        connected: true,
        version: '0.3.0',
        canUpdate: true,
        update: { state: 'failed', version: '0.3.1', error: 'the new version did not keep running', at: '2026-12-08T12:00:00Z' },
      }),
      agent('a2', 'Garage PC', { connected: true, version: '0.2.0', canUpdate: false }),
    ]);
    renderApp('/settings/agents');
    expect(await screen.findByText('Update to 0.3.1 failed: the new version did not keep running')).toBeInTheDocument();
    expect(screen.getByText(/Run the latest setup on this PC once/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Update / })).not.toBeInTheDocument();
  });

  it('points Windows users at the setup, with this hub’s address to paste', async () => {
    const { dialog } = await openNewKey();
    expect(within(dialog).getByText(/printhub-agent-windows-x64-setup\.exe/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Copy this hub’s address' })).toBeInTheDocument();
  });

  describe('copying on a plain-HTTP hub (no Clipboard API)', () => {
    function legacyCopy(result: boolean) {
      Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
      const seen: { tag: string | undefined; value: string | undefined; inDialog: boolean; selected: boolean }[] = [];
      const exec = vi.fn(() => {
        const el = document.activeElement as HTMLTextAreaElement | null;
        seen.push({
          tag: el?.tagName,
          value: el?.value,
          inDialog: !!el?.closest('[role="dialog"]'),
          selected: el?.selectionStart === 0 && el?.selectionEnd === el?.value.length,
        });
        return result;
      });
      Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
      return seen;
    }
    afterEach(() => {
      Reflect.deleteProperty(window, 'isSecureContext');
      Reflect.deleteProperty(document, 'execCommand');
    });

    it('copies the command from a scratch textarea inside the dialog, then says Copied', async () => {
      const seen = legacyCopy(true);
      const { user, dialog } = await openNewKey();
      const cmd = within(dialog).getByText(/printhub-agent\.exe install/).textContent;
      await user.click(within(dialog).getByRole('button', { name: 'Copy the Windows command' }));
      expect(seen).toEqual([{ tag: 'TEXTAREA', value: cmd, inDialog: true, selected: true }]);
      expect(await within(dialog).findAllByText('Copied')).not.toHaveLength(0);
      expect(dialog.querySelector('textarea')).toBeNull(); // the scratch textarea is removed again
    });

    it('when the copy fails, selects the command and says to press Ctrl+C instead of "Copied"', async () => {
      legacyCopy(false);
      const { user, dialog } = await openNewKey();
      await user.click(within(dialog).getByRole('button', { name: 'Copy the Windows command' }));
      expect(await within(dialog).findByText(/press Ctrl\+C/)).toBeInTheDocument();
      expect(within(dialog).queryByText('Copied')).not.toBeInTheDocument();
      expect(window.getSelection()?.toString()).toContain('printhub-agent.exe install');
    });
  });

  it('lists agents with live status, and Remove is disabled while printers are assigned', async () => {
    mock([
      agent('a1', 'Workshop PC', { connected: true, lastSeenAt: '2026-12-04T10:00:00.000Z', version: '0.2.0', platform: 'linux-x64', printerCount: 2 }),
      agent('a2', 'Spare PC'),
    ]);
    renderApp('/settings/agents');
    const row = await screen.findByRole('row', { name: /Workshop PC/ });
    expect(within(row).getByText('Connected')).toBeInTheDocument();
    expect(within(row).getByText('0.2.0')).toBeInTheDocument();
    expect(within(row).getByText('linux-x64')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Remove Workshop PC' })).toBeDisabled();
    const spare = screen.getByRole('row', { name: /Spare PC/ });
    expect(within(spare).getByText('Never connected')).toBeInTheDocument();
    expect(within(spare).getByRole('button', { name: 'Remove Spare PC' })).toBeEnabled();
  });

  it('rotates a key after confirming and shows the new key once', async () => {
    const { calls } = mock([agent('a1', 'Workshop PC')], {
      'POST /api/admin/agents/a1/rotate-key': () => ({ status: 200, body: { key: 'pha_rotated456' } }),
    });
    renderApp('/settings/agents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Rotate key for Workshop PC' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(calls.some((c) => c.path.endsWith('rotate-key'))).toBe(false);
    await user.click(within(confirm).getByRole('button', { name: 'Rotate key' }));
    expect(await screen.findByDisplayValue('pha_rotated456')).toBeInTheDocument();
    // Escape must not throw away a key shown only once
    await user.keyboard('{Escape}');
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByDisplayValue('pha_rotated456')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await vi.waitFor(() => expect(screen.queryByDisplayValue('pha_rotated456')).not.toBeInTheDocument());
  });

  it('Escape does not close the dialog showing a new agent key', async () => {
    const { user, dialog } = await openNewKey();
    await user.keyboard('{Escape}');
    await new Promise((r) => setTimeout(r, 50));
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue('pha_secretkey123')).toBeInTheDocument();
  });

  it('is not found for non-admins', async () => {
    mockApi(signedIn(false));
    renderApp('/settings/agents');
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });
});

describe('Admin printers page', () => {
  const printers: AdminPrinterSummary[] = [
    { id: 'p1', name: 'Voron', driver: 'moonraker', agent: { id: 'a1', name: 'Workshop PC' }, owners: [{ id: 'u1', username: 'robin' }], myRole: 'owner' },
    { id: 'p2', name: 'Ender', driver: 'sim', agent: null, owners: [{ id: 'u2', username: 'sam' }], myRole: null },
  ];

  it('lists every printer, and "Make me owner" PUTs an audited owner grant after confirming', async () => {
    const { calls } = mockApi({
      ...signedIn(true),
      'GET /api/admin/printers': () => ({ status: 200, body: printers }),
      'PUT /api/printers/p2/access/u1': () => ({ status: 204 }),
    });
    renderApp('/settings/printers');
    const voron = await screen.findByRole('row', { name: /Voron/ });
    expect(within(voron).getByText('Workshop PC')).toBeInTheDocument();
    expect(within(voron).queryByRole('button', { name: /make me owner/i })).not.toBeInTheDocument();
    const ender = screen.getByRole('row', { name: /Ender/ });
    expect(within(ender).getByText('This server')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(ender).getByRole('button', { name: 'Make me owner of Ender' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toMatch(/audit log/i);
    await user.click(within(dialog).getByRole('button', { name: 'Make me owner' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PUT', path: '/api/printers/p2/access/u1', body: { role: 'owner', estop: false } }),
    );
  });

  it('a site admin gives themselves the viewer role on someone else’s printer', async () => {
    const access: PrinterAccessEntry[] = [{ userId: 'u2', username: 'sam', role: 'owner', estop: false }];
    const { calls } = mockApi({
      ...signedIn(true),
      'GET /api/admin/printers': () => ({ status: 200, body: printers }),
      'GET /api/printers/p2/access': () => ({ status: 200, body: access }),
      'GET /api/users/directory': () => ({ status: 200, body: [{ id: 'u1', username: 'robin' }, { id: 'u2', username: 'sam' }] }),
      'PUT /api/printers/p2/access/u1': () => {
        access.unshift({ userId: 'u1', username: 'robin', role: 'viewer', estop: false });
        return { status: 204 };
      },
    });
    renderApp('/settings/printers');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Who can use Ender' }));
    const dialog = await screen.findByRole('dialog', { name: 'Who can use Ender' });
    expect(await within(dialog).findByRole('combobox', { name: 'Role for sam' })).toHaveValue('owner');
    await user.selectOptions(await within(dialog).findByRole('combobox', { name: 'Add a person' }), 'robin (you)');
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByRole('combobox', { name: 'Role for robin' })).toHaveValue('viewer');
    expect(calls).toContainEqual({ method: 'PUT', path: '/api/printers/p2/access/u1', body: { role: 'viewer', estop: false } });
    expect(calls.filter((c) => c.path === '/api/admin/printers').length).toBeGreaterThan(1); // "Your role" follows
  });

  it('is not found for non-admins', async () => {
    mockApi(signedIn(false));
    renderApp('/settings/printers');
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });
});

describe('People: disable and enable', () => {
  const u = (id: string, username: string, isAdmin: boolean, disabled = false): UserSummary => ({
    id,
    username,
    isAdmin,
    disabled,
    createdAt: '2026-12-01T09:00:00.000Z',
  });

  it('disables after confirming, and offers no action on your own row', async () => {
    const { calls } = mockApi({
      ...signedIn(true),
      'GET /api/users': () => ({ status: 200, body: [u('u1', 'robin', true), u('u2', 'sam', false)] }),
      'PATCH /api/users/u2': () => ({ status: 200, body: u('u2', 'sam', false, true) }),
    });
    renderApp('/people');
    const user = userEvent.setup();
    const robin = await screen.findByRole('row', { name: /robin/ });
    expect(within(robin).queryByRole('button')).not.toBeInTheDocument();
    const sam = screen.getByRole('row', { name: /sam/ });
    await user.click(within(sam).getByRole('button', { name: 'Disable sam' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Disable account' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PATCH', path: '/api/users/u2', body: { disabled: true } }),
    );
  });

  it('enables without a confirm and shows server errors inline', async () => {
    const { calls } = mockApi({
      ...signedIn(true),
      'GET /api/users': () => ({ status: 200, body: [u('u1', 'robin', true), u('u2', 'sam', false, true)] }),
      'PATCH /api/users/u2': () => ({ status: 409, body: { error: 'Something conflicted' } }),
    });
    renderApp('/people');
    const sam = await screen.findByRole('row', { name: /sam/ });
    await userEvent.setup().click(within(sam).getByRole('button', { name: 'Enable sam' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PATCH', path: '/api/users/u2', body: { disabled: false } }),
    );
    expect(await screen.findByText('Something conflicted')).toBeInTheDocument();
  });
});

describe('Printer access: your own row', () => {
  it('lets an owner change their own role, and shows the last-owner refusal inline', async () => {
    const grants: PrinterAccessEntry[] = [
      { userId: 'u1', username: 'robin', role: 'owner', estop: false },
      { userId: 'u2', username: 'sam', role: 'operator', estop: false },
    ];
    const { calls } = mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'Voron')] }),
      'GET /api/printers/p1/access': () => ({ status: 200, body: grants }),
      'PUT /api/printers/p1/access/u1': () => ({ status: 409, body: { error: 'A printer needs at least one owner' } }),
    });
    renderApp('/printers/p1/access');
    const user = userEvent.setup();
    const robin = await screen.findByRole('row', { name: /robin/ });
    await user.selectOptions(within(robin).getByRole('combobox', { name: 'Role for robin' }), 'operator');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Change my role' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PUT', path: '/api/printers/p1/access/u1', body: { role: 'operator', estop: false } }),
    );
    expect(await screen.findByText('A printer needs at least one owner')).toBeInTheDocument();
  });
});
