import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FilamentSlot, Hotend, HotendView, PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { snapshot, summary } from './fixtures';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const HOUR = 3_600_000;
const bambu: PrinterSummary = { ...summary('b1', 'H2C'), driver: 'bambu' };
const twoTools: PrinterSnapshot['tools'] = [
  { index: 0, label: 'Right', nozzleDiameterMm: 0.4, temp: { current: 221, target: 220 }, active: true, slotId: null },
  { index: 1, label: 'Left', nozzleDiameterMm: 0.4, temp: { current: 30, target: 0 }, active: false, slotId: null },
];
const slot = (id: string, unit: number, o: Partial<FilamentSlot> = {}): FilamentSlot => ({
  id, source: { kind: 'ams', unit }, material: 'PLA', colorHex: '#00ae42', remainingPct: 80, brand: 'PLA Matte', feedsTool: null, active: false, ...o,
});
/** A Bambu printer without Developer Mode: everything here must still show. */
const readOnly = (o: Partial<PrinterSnapshot> = {}) => {
  const base = snapshot('b1', { state: 'idle', job: null, tools: twoTools, ...o });
  return { ...base, capabilities: { ...base.capabilities, readOnlyReason: 'Needs Bambu Developer Mode' } };
};
const hot = (serial: string, o: Partial<Hotend> = {}): Hotend => ({
  serial, mountedOn: null, typeCode: 'HS01', diameterMm: 0.4, runtimeS: 3600, filamentId: null, colorHex: null, raw: { tm: 350, wear: 0, stat: 0 }, ...o,
});
const view = (h: Hotend, o: Partial<HotendView> = {}): HotendView => ({
  ...h, firstSeenAt: Date.now() - 48 * HOUR, lastSeenAt: Date.now() - 2 * HOUR,
  history: [{ at: Date.now() - 3 * HOUR, runtimeS: (h.runtimeS ?? 0) - 1800 }, { at: Date.now() - HOUR, runtimeS: h.runtimeS ?? 0 }], ...o,
});

async function open(path: string, printers: PrinterSummary[], snaps: PrinterSnapshot[], extra: ApiMock = {}) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/printers': () => ({ status: 200, body: printers }),
    'GET /api/printers/b1/temps': () => ({ status: 200, body: [] }),
    'GET /api/printers/b1/access': () => ({ status: 200, body: [] }),
    'GET /api/printers/b1/maintenance': () => ({ status: 200, body: { tasks: [] } }),
    'GET /api/printers/b1/hotends': () => ({ status: 200, body: [] }),
    ...extra,
  });
  renderApp(path);
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    for (const s of snaps) ws.message({ type: 'snapshot', snapshot: s });
  });
  return { ...api, ws, user: userEvent.setup() };
}

describe('Hotends on the Maintenance tab', () => {
  it('lists every recorded hotend, most used first, with where it is now and its runtime', async () => {
    const mounted = hot('HA0001', { mountedOn: 0, runtimeS: 7 * 3600, filamentId: 'GFG00', colorHex: '#688197' });
    const racked = hot('HA0002', { runtimeS: 90 * 60, typeCode: 'HH05', diameterMm: 0.6 });
    const gone = hot('HA0003', { runtimeS: 30 * 60 });
    await open('/printers/b1/maintenance', [bambu], [readOnly({ hotends: [{ ...mounted, runtimeS: 7 * 3600 + 360 }, racked] })], {
      'GET /api/printers/b1/hotends': () => ({ status: 200, body: [view(mounted), view(racked), view(gone)] }),
    });
    const section = await screen.findByRole('region', { name: 'Hotends' });
    const rows = within(section).getAllByRole('listitem');
    expect(rows.map((r) => within(r).getByText(/^HA/).textContent)).toEqual(['HA0001', 'HA0002', 'HA0003']);
    expect(within(rows[0]!).getByText('0.4 mm · Standard, hardened steel')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('On the right nozzle')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('7.1 h')).toBeInTheDocument(); // the live counter, ahead of the recorded one
    expect(within(rows[0]!).getByText('Last filament GFG00')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('0.6 mm · High flow, tungsten carbide')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('In the rack')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('1.5 h')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Not in the printer')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('30 min')).toBeInTheDocument();
    expect(within(rows[2]!).getByText(/^Seen /)).toBeInTheDocument();
  });

  it('keeps the undocumented values behind a disclosure', async () => {
    const { user } = await open('/printers/b1/maintenance', [bambu], [readOnly()], {
      'GET /api/printers/b1/hotends': () => ({ status: 200, body: [view(hot('HA0001', { raw: { tm: 350, wear: 2, stat: 4 } }))] }),
    });
    const section = await screen.findByRole('region', { name: 'Hotends' });
    await user.click(within(section).getByText('Other values the printer reports'));
    const table = within(section).getByRole('table');
    expect(within(table).getAllByRole('row')[1]?.textContent).toBe('HA000135024');
  });

  it('draws no line and no placeholder text for a hotend with a single reading', async () => {
    await open('/printers/b1/maintenance', [bambu], [readOnly({ hotends: [hot('HA0001')] })], {
      'GET /api/printers/b1/hotends': () => ({ status: 200, body: [view(hot('HA0001'), { history: [{ at: Date.now() - HOUR, runtimeS: 3600 }] })] }),
    });
    const section = await screen.findByRole('region', { name: 'Hotends' });
    expect(within(section).getByText('1.0 h')).toBeInTheDocument();
    expect(within(section).queryByText(/Collecting history/)).not.toBeInTheDocument();
    expect(section.querySelector('svg.hot-spark')).toBeNull();
  });

  it('says the printer is offline instead of guessing where a hotend is', async () => {
    await open('/printers/b1/maintenance', [bambu], [snapshot('b1', { state: 'offline', job: null })], {
      'GET /api/printers/b1/hotends': () => ({ status: 200, body: [view(hot('HA0001'))] }),
    });
    const section = await screen.findByRole('region', { name: 'Hotends' });
    expect(within(section).getByText('Printer offline')).toBeInTheDocument();
  });

  it('shows nothing for a printer without hotend serial numbers', async () => {
    await open('/printers/b1/maintenance', [bambu], [readOnly()]);
    await screen.findByText('No maintenance tasks yet. Add one to get reminders.');
    expect(screen.queryByRole('region', { name: 'Hotends' })).not.toBeInTheDocument();
  });
});

describe('Filament details', () => {
  const snap = readOnly({
    slots: [slot('ams0-0', 0), slot('ams0-1', 0, { brand: null, material: 'PETG' }), slot('ams1-0', 1, { brand: 'PLA', material: 'PLA' })],
    filamentUnits: [
      { unit: 0, humidityPct: 29, humidityLevel: 5, tempC: 44 },
      { unit: 1, humidityPct: null, humidityLevel: 2, tempC: null },
    ],
  });

  it('the printer page shows brands and each AMS unit’s humidity and temperature', async () => {
    await open('/printers/b1', [bambu], [snap]);
    const panel = await screen.findByRole('region', { name: 'Filament' });
    expect(within(panel).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'AMS 1 · Humidity 29% · 44 °C',
      'AMS 2 · Humidity 2 of 5',
    ]);
    const ams1 = within(panel).getByRole('list', { name: 'AMS 1' });
    expect(within(ams1).getByText('PLA Matte')).toBeInTheDocument();
    // a brand that only repeats the material isn't shown twice
    expect(within(within(panel).getByRole('list', { name: 'AMS 2' })).getAllByText('PLA')).toHaveLength(1);
  });

  it('a single AMS still gets its readings', async () => {
    await open('/printers/b1', [bambu], [readOnly({ slots: [slot('ams0-0', 0)], filamentUnits: [{ unit: 0, humidityPct: 16, humidityLevel: 1, tempC: 38.4 }] })]);
    const panel = await screen.findByRole('region', { name: 'Filament' });
    expect(within(panel).getByRole('heading', { level: 3 })).toHaveTextContent('AMS 1 · Humidity 16% · 38.4 °C');
  });

  it('the Printers page lists every printer’s filament in one table', async () => {
    const p2s: PrinterSummary = { ...summary('p2', 'P2S'), driver: 'bambu' };
    await open('/printers', [bambu, p2s], [snap, { ...readOnly({ slots: [slot('ams0-0', 0, { material: null, colorHex: null, brand: null, remainingPct: null })] }), printerId: 'p2' }]);
    const table = within(await screen.findByRole('region', { name: 'Filament · loaded in every printer' })).getByRole('table');
    const groups = within(table).getAllByRole('rowgroup').slice(1);
    expect(groups.map((g) => within(g).getAllByRole('row')[0]?.textContent)).toEqual(['H2C', 'P2S']);
    const h2c = within(groups[0]!).getAllByRole('row').slice(1).map((r) => r.textContent);
    expect(h2c).toEqual([
      'AMS 1 · Slot 1PLAPLA Matte80%Humidity 29% · 44 °C',
      'AMS 1 · Slot 2PETG80%',
      'AMS 2 · Slot 1PLA80%Humidity 2 of 5',
    ]);
    expect(within(groups[1]!).getAllByRole('row')[1]?.textContent).toBe('AMS 1 · Slot 1Empty—');
  });
});

describe('Wall view', () => {
  const printing = readOnly({
    state: 'printing',
    job: { fileName: 'bracket.gcode.3mf', progressPct: 41.6, layer: 120, totalLayers: 300, zMm: null, elapsedS: null, remainingS: 3 * 3600 + 5 * 60, filamentUsedG: null },
    chamber: { current: 35, target: null },
    speedFactorPct: 100,
  });

  it('shows every printer as a large tile without cameras, with temperatures, and is remembered', async () => {
    const { user } = await open('/printers', [bambu], [printing]);
    await user.click(await screen.findByRole('radio', { name: 'Wall' }));
    const tile = await screen.findByRole('article', { name: 'H2C' });
    expect(within(tile).getByText('41%')).toBeInTheDocument();
    expect(within(tile).getByText('3h 5m')).toBeInTheDocument();
    expect(within(tile).getByText('bracket.gcode.3mf · layer 120 of 300')).toBeInTheDocument();
    const temps = within(tile).getAllByRole('definition').map((d) => d.textContent);
    expect(temps).toEqual(['221° / 220°', '30°', '60° / 60°', '35°', '100%']);
    expect(within(tile).queryByRole('img')).not.toBeInTheDocument();
    expect(document.querySelector('.cam, video, iframe')).toBeNull();
    expect(localStorage.getItem('printhub.fleetView')).toBe('wall');
  });

  it('marks a printer that needs someone', async () => {
    const paused = readOnly({ state: 'paused', error: { code: 'X', message: 'Filament ran out', action: null }, job: printing.job });
    const { user } = await open('/printers', [bambu], [paused]);
    await user.click(await screen.findByRole('radio', { name: 'Wall' }));
    const tile = await screen.findByRole('article', { name: 'H2C' });
    expect(tile.className).toContain('wall-attn');
  });
});
