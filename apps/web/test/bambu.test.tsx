import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AgentSummary, PrinterConfigView, PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { snapshot, summary } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const agent: AgentSummary = { id: 'a1', name: 'Workshop PC', connected: true, lastSeenAt: null, version: null, platform: null, printerCount: 0, canPrint: true, canUpdate: true, autoUpdate: true, updateTo: null, update: null, busyPrinters: 0 };

describe('Add printer with Bambu', () => {
  function mock(extra: ApiMock = {}) {
    return mockApi({
      ...signedIn(true),
      'GET /api/admin/printers': () => ({ status: 200, body: [] }),
      'GET /api/admin/agents': () => ({ status: 200, body: [agent] }),
      'GET /api/users/directory': () => ({ status: 200, body: [{ id: 'u1', username: 'robin' }] }),
      ...extra,
    });
  }

  async function openBambu() {
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Add printer' });
    await user.click(screen.getByRole('button', { name: 'Add printer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add a printer' });
    await user.click(within(dialog).getByRole('radio', { name: 'Bambu Lab (LAN)' }));
    return { user, dialog };
  }

  it('sends config {host, verifyCertificate, cameraVia} and secrets {serial, accessCode}', async () => {
    const { calls } = mock({
      'POST /api/printers': () => ({ status: 201, body: { ...summary('p9', 'H2C'), driver: 'bambu' } }),
    });
    renderApp('/settings/printers');
    const { user, dialog } = await openBambu();
    await user.type(within(dialog).getByLabelText('Name'), 'H2C');
    await user.type(within(dialog).getByLabelText('Host'), '192.168.1.50');
    await user.type(within(dialog).getByLabelText('Serial'), '31b00000000001');
    await user.type(within(dialog).getByLabelText('Access code'), '12345678');
    expect(within(dialog).getByText(/Settings → Device/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Settings → LAN Only/)).toBeInTheDocument();
    // Verify certificate is on by default; camera mode lives under Advanced
    expect(within(dialog).getByRole('checkbox', { name: 'Verify certificate' })).toBeChecked();
    await user.click(within(dialog).getByText('Advanced'));
    await user.selectOptions(within(dialog).getByLabelText('Camera via'), 'Through ffmpeg');
    await vi.waitFor(() => expect(within(dialog).getByLabelText('Connected through')).toHaveValue('a1'));
    await user.click(within(dialog).getByRole('button', { name: 'Add printer' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        method: 'POST',
        path: '/api/printers',
        body: {
          name: 'H2C',
          driver: 'bambu',
          config: { host: '192.168.1.50', verifyCertificate: true, cameraVia: 'ffmpeg' },
          secrets: { serial: '31B00000000001', accessCode: '12345678' },
          ownerUserIds: ['u1'],
          agentId: 'a1',
        },
      }),
    );
  });

  it("offers Upload to only for an agent that can print", async () => {
    mock({ 'GET /api/admin/agents': () => ({ status: 200, body: [agent, { ...agent, id: 'a2', name: 'Old PC', canPrint: false }] }) });
    renderApp('/settings/printers');
    const { user, dialog } = await openBambu();
    await user.click(within(dialog).getByText('Advanced'));
    await user.selectOptions(within(dialog).getByLabelText('Connected through'), 'a1');
    expect(within(dialog).getByLabelText('Upload to')).toBeInTheDocument();
    await user.selectOptions(within(dialog).getByLabelText('Connected through'), 'a2');
    expect(within(dialog).queryByLabelText('Upload to')).not.toBeInTheDocument();
  });

  it('needs serial and access code before it can be added, and shows the server’s 400', async () => {
    const msg = 'access code: the 8 characters shown on the printer';
    mock({ 'POST /api/printers': () => ({ status: 400, body: { error: msg } }) });
    renderApp('/settings/printers');
    const { user, dialog } = await openBambu();
    await user.type(within(dialog).getByLabelText('Name'), 'H2C');
    await user.type(within(dialog).getByLabelText('Host'), '192.168.1.50');
    const add = within(dialog).getByRole('button', { name: 'Add printer' });
    expect(add).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Serial'), '31B00000000001');
    await user.type(within(dialog).getByLabelText('Access code'), '1234');
    expect(add).toBeEnabled();
    await user.click(add);
    expect(await within(dialog).findByText(msg)).toBeInTheDocument();
  });

  it('the serial hint says 15 characters', async () => {
    mock();
    renderApp('/settings/printers');
    const { dialog } = await openBambu();
    expect(within(dialog).getByText('On the printer’s screen: Settings → Device. The 15-character serial.')).toBeInTheDocument();
  });

  it('shows the server’s 400 for a host with "#"', async () => {
    const msg = 'Invalid config for driver "bambu": host: host only: a hostname or IP address, no scheme, port or path';
    mock({ 'POST /api/printers': () => ({ status: 400, body: { error: msg } }) });
    renderApp('/settings/printers');
    const { user, dialog } = await openBambu();
    await user.type(within(dialog).getByLabelText('Name'), 'H2C');
    await user.type(within(dialog).getByLabelText('Host'), 'p2s#input=x');
    await user.type(within(dialog).getByLabelText('Serial'), '31B000000000001');
    await user.type(within(dialog).getByLabelText('Access code'), '12345678');
    await user.click(within(dialog).getByRole('button', { name: 'Add printer' }));
    expect(await within(dialog).findByText(msg)).toBeInTheDocument();
  });
});

describe('Bambu printer settings', () => {
  const view: PrinterConfigView = {
    name: 'H2C',
    driver: 'bambu',
    agent: null,
    model: null,
    config: { host: '192.168.1.50', verifyCertificate: true, cameraVia: 'direct' },
    secretKeys: ['serial', 'accessCode'],
    requireApproval: true,
    discordShared: false,
    hasDiscordWebhook: false,
    sharedDiscordConfigured: false,
    timelapse: false,
  };

  it('never shows stored secrets; saving needs both and PUTs them together', async () => {
    const { calls } = mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [{ ...summary('p1', 'H2C'), driver: 'bambu' }] }),
      'GET /api/printers/p1/config': () => ({ status: 200, body: view }),
      'PUT /api/printers/p1/secrets': () => ({ status: 204 }),
    });
    renderApp('/printers/p1/settings');
    const user = userEvent.setup();
    const serial = await screen.findByLabelText('Serial');
    const code = screen.getByLabelText('Access code');
    expect(serial).toHaveValue('');
    expect(code).toHaveValue('');
    expect(serial).toHaveAttribute('placeholder', expect.stringMatching(/unchanged/i));
    await user.type(code, 'ABCD1234');
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();
    expect(screen.getByText(/replaced together/i)).toBeInTheDocument();
    await user.type(serial, '31b00000000002');
    await user.click(save);
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        method: 'PUT',
        path: '/api/printers/p1/secrets',
        body: { serial: '31B00000000002', accessCode: 'ABCD1234' },
      }),
    );
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
  });
});

async function renderDetail(printer: PrinterSummary, snap: PrinterSnapshot) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/printers': () => ({ status: 200, body: [printer] }),
    'GET /api/printers/b1/temps': () => ({ status: 200, body: [] }),
    'GET /api/printers/b1/access': () => ({ status: 200, body: [] }),
    'POST /api/printers/b1/commands': () => ({ status: 202 }),
  });
  renderApp('/printers/b1');
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    ws.message({ type: 'snapshot', snapshot: snap });
  });
  return api;
}

const bambu = { ...summary('b1', 'H2C'), driver: 'bambu' };
const posted = (calls: { method: string; path: string; body: unknown }[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === '/api/printers/b1/commands').map((c) => c.body);
const caps = snapshot('b1').capabilities;
const twoTools: PrinterSnapshot['tools'] = [
  { index: 0, label: 'Right', nozzleDiameterMm: 0.4, temp: { current: 200, target: 200 }, active: true, slotId: null },
  { index: 1, label: 'Left', nozzleDiameterMm: 0.4, temp: { current: 30, target: 0 }, active: false, slotId: null },
];

describe('Bambu printer detail', () => {
  it('read-only Bambu shows only the light switch and the reason', async () => {
    const snap = snapshot('b1', {
      tools: twoTools,
      light: false,
      fans: [{ id: 'part', label: 'Part fan', pct: 40 }],
      capabilities: {
        ...caps,
        light: true,
        speedProfiles: true,
        commands: { ...caps.commands, pauseResume: false, cancel: false, setTemps: false, setFan: false, setSpeed: false, setLight: true },
        readOnlyReason: 'Needs Bambu Developer Mode',
      },
    });
    const { calls } = await renderDetail(bambu, snap);
    const controls = await screen.findByRole('region', { name: 'Controls' });
    expect(within(controls).getByRole('switch', { name: 'Light' })).toBeInTheDocument();
    expect(within(controls).queryByRole('spinbutton')).not.toBeInTheDocument();
    expect(within(controls).queryByRole('slider')).not.toBeInTheDocument();
    expect(within(controls).queryByRole('radio')).not.toBeInTheDocument();
    expect(within(controls).getByText(/Needs Bambu Developer Mode/)).toBeInTheDocument();
    expect(within(controls).getByText(/See Bambu Lab printers in the Printhub README/)).toBeInTheDocument();
    expect(within(controls).queryByRole('link')).not.toBeInTheDocument();
    await userEvent.setup().click(within(controls).getByRole('switch', { name: 'Light' }));
    await vi.waitFor(() => expect(posted(calls)).toEqual([{ kind: 'setLight', on: true }]));
  });

  it('speed profiles render 4 options and Sport sends setSpeed 124', async () => {
    const snap = snapshot('b1', { speedFactorPct: 100, capabilities: { ...caps, speedProfiles: true } });
    const { calls } = await renderDetail(bambu, snap);
    const group = await screen.findByRole('radiogroup', { name: 'Speed' });
    const options = within(group).getAllByRole('radio');
    expect(options.map((o) => o.textContent)).toEqual(['Silent', 'Standard', 'Sport', 'Ludicrous']);
    expect(within(group).getByRole('radio', { name: 'Standard' })).toBeChecked();
    expect(screen.queryByRole('spinbutton', { name: 'Speed' })).not.toBeInTheDocument();
    await userEvent.setup().click(within(group).getByRole('radio', { name: 'Sport' }));
    await vi.waitFor(() => expect(posted(calls)).toEqual([{ kind: 'setSpeed', pct: 124 }]));
  });

  it('camera hint replaces "No camera"', async () => {
    const snap = snapshot('b1', { capabilities: { ...caps, cameraHint: 'Enable LAN Only Liveview on the printer' } });
    await renderDetail(bambu, snap);
    expect(await screen.findByText('Enable LAN Only Liveview on the printer')).toBeInTheDocument();
    expect(screen.queryByText('No camera')).not.toBeInTheDocument();
  });

  it('slots grouped AMS 1 / AMS 2 / External with → Left/Right on 2-tool printers', async () => {
    const slot = (id: string, kind: 'ams' | 'external', unit: number, feedsTool: number, active = false) => ({
      id,
      source: { kind, unit },
      material: 'PLA',
      brand: null,
      colorHex: '#d62828',
      remainingPct: 50,
      feedsTool,
      active,
    });
    const snap = snapshot('b1', {
      tools: twoTools,
      slots: [slot('ams0-0', 'ams', 0, 0, true), slot('ams0-1', 'ams', 0, 0), slot('ams1-0', 'ams', 1, 1), slot('ext-0', 'external', 0, 0), slot('ext-1', 'external', 1, 1)],
    });
    await renderDetail(bambu, snap);
    const panel = await screen.findByRole('region', { name: 'Filament' });
    expect(within(panel).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['AMS 1', 'AMS 2', 'External']);
    const ams1 = within(panel).getByRole('list', { name: 'AMS 1' });
    expect(within(ams1).getAllByText('→ Right')).toHaveLength(2);
    expect(within(ams1).getByText('In use')).toBeInTheDocument();
    expect(within(within(panel).getByRole('list', { name: 'AMS 2' })).getByText('→ Left')).toBeInTheDocument();
    const ext = within(panel).getByRole('list', { name: 'External' });
    expect(within(ext).getByText('→ Right')).toBeInTheDocument();
    expect(within(ext).getByText('→ Left')).toBeInTheDocument();
  });

  it('no arrows on a single-nozzle printer', async () => {
    const snap = snapshot('b1');
    await renderDetail(bambu, snap);
    const panel = await screen.findByRole('region', { name: 'Filament' });
    expect(within(panel).queryByText(/→/)).not.toBeInTheDocument();
  });
});

const AUTH = {
  code: 'AUTH',
  message: 'The printer rejected the access code',
  action: "Check the access code on the printer's screen (Settings → LAN Only) and update it in the printer settings",
};
const TLS = {
  code: 'TLS',
  message: "The printer's certificate could not be verified",
  action: 'Turn off "Verify certificate" in the printer settings if this printer is on a network you trust',
};

async function renderFleet(summaries: PrinterSummary[], snaps: PrinterSnapshot[]) {
  mockApi({ ...signedIn(false), 'GET /api/printers': () => ({ status: 200, body: summaries }) });
  renderApp('/printers');
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    for (const s of snaps) ws.message({ type: 'snapshot', snapshot: s });
  });
}

describe('Bambu connection errors (AUTH / TLS)', () => {
  const offline = (error: typeof AUTH) => snapshot('b1', { state: 'offline', job: null, error });

  it.each([AUTH, TLS])('detail page, owner: $code message and action in the camera area, message in Controls', async (error) => {
    await renderDetail(bambu, offline(error));
    expect(await screen.findByText(error.message)).toBeInTheDocument();
    expect(screen.getByText(`${error.action}.`)).toBeInTheDocument();
    expect(screen.queryByText(/It reconnects on its own/)).not.toBeInTheDocument();
    const controls = screen.getByRole('region', { name: 'Controls' });
    expect(within(controls).getByText(`Printer offline: ${error.message}. Controls come back when it reconnects.`)).toBeInTheDocument();
    expect(within(controls).queryByText(/can’t reach the printer/)).not.toBeInTheDocument();
  });

  it.each([AUTH, TLS])('detail page, operator: $code message without the settings action', async (error) => {
    await renderDetail({ ...summary('b1', 'H2C', 'operator'), driver: 'bambu' }, offline(error));
    expect(await screen.findByText(error.message)).toBeInTheDocument();
    expect(screen.queryByText(`${error.action}.`)).not.toBeInTheDocument();
  });

  it.each([AUTH, TLS])('fleet row: $code message, and the action for owners only', async (error) => {
    await renderFleet([bambu, { ...summary('b2', 'P2S', 'viewer'), driver: 'bambu' }], [offline(error), { ...offline(error), printerId: 'b2' }]);
    const owned = await screen.findByRole('article', { name: 'H2C' });
    await vi.waitFor(() => expect(within(owned).getByText(error.message)).toBeInTheDocument());
    expect(within(owned).getByText(`${error.action}.`)).toBeInTheDocument();
    expect(within(owned).queryByText(/can’t reach the printer/)).not.toBeInTheDocument();
    const viewed = screen.getByRole('article', { name: 'P2S' });
    expect(within(viewed).getByText(error.message)).toBeInTheDocument();
    expect(within(viewed).queryByText(`${error.action}.`)).not.toBeInTheDocument();
  });
});

describe('Bambu job without elapsed time', () => {
  it('shows "—" elapsed instead of "<1m"', async () => {
    await renderDetail(bambu, snapshot('b1', { job: { elapsedS: null, remainingS: 3720 } }));
    const job = await screen.findByRole('region', { name: 'Job' });
    expect(within(job).getByText((_, el) => el?.tagName === 'DIV' && el.textContent === '—elapsed')).toBeInTheDocument();
    expect(within(job).queryByText('<1m')).not.toBeInTheDocument();
  });
});
