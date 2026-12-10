import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ConsoleLine, PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { snapshot, summary } from './fixtures';
import { partLabel } from '../src/pages/printer/PartsPanel';
import { meshStats, signedMm } from '../src/pages/printer/BedMeshPanel';

afterEach(() => vi.unstubAllGlobals());

const klipper = (role: PrinterSummary['grant']['role'] = 'owner'): PrinterSummary => ({ ...summary('k1', 'C5P', role), driver: 'moonraker' });

/** A four-tool Klipper printer: toolhead slots that say nothing about what is left, macros and a console. */
function klipperSnapshot(o: Partial<PrinterSnapshot> = {}): PrinterSnapshot {
  const base = snapshot('k1', { state: 'idle', job: null });
  return {
    ...base,
    slots: [0, 1].map((i) => ({
      id: `tool-${i}`,
      source: { kind: 'toolhead' as const, unit: i },
      material: null,
      colorHex: null,
      remainingPct: null,
      brand: null,
      feedsTool: i,
      active: i === 0,
    })),
    tools: [0, 1].map((i) => ({ index: i, label: `T${i}`, nozzleDiameterMm: 0.4, temp: { current: 24, target: 0 }, active: i === 0, slotId: `tool-${i}` })),
    macros: ['LOAD_FILAMENT', 'PARK'],
    capabilities: { ...base.capabilities, commands: { ...base.capabilities.commands, gcode: true, excludeObject: true } },
    ...o,
  };
}

async function openPage(path: string, printer: PrinterSummary, snap: PrinterSnapshot, extra: ApiMock = {}) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/printers': () => ({ status: 200, body: [printer] }),
    'GET /api/users/directory': () => ({ status: 200, body: [] }),
    ...extra,
  });
  const utils = renderApp(path);
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    ws.message({ type: 'snapshot', snapshot: snap });
  });
  return { ...api, ...utils, ws, user: userEvent.setup() };
}

const commands = (calls: { method: string; path: string; body?: unknown }[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === '/api/printers/k1/commands').map((c) => c.body);

describe('Spools', () => {
  it('a slot Printhub counts shows grams left; one it doesn’t offers to set a spool', async () => {
    const snap = klipperSnapshot();
    snap.slots[0] = { ...snap.slots[0]!, material: 'PETG', remainingPct: 74.2, remainingG: 742, capacityG: 1000 };
    await openPage('/printers/k1', klipper(), snap);
    const panel = await screen.findByRole('region', { name: 'Filament' });
    expect(within(panel).getByText('742 g left')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Edit spool' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Set spool' })).toBeInTheDocument();
  });

  it('setting a spool saves the material and weights typed in', async () => {
    const { user, calls } = await openPage('/printers/k1', klipper('operator'), klipperSnapshot(), {
      'PUT /api/printers/k1/spools/tool-1': () => ({ status: 204, body: undefined }),
    });
    const panel = await screen.findByRole('region', { name: 'Filament' });
    await user.click(within(panel).getAllByRole('button', { name: 'Set spool' })[1]!);
    const dialog = await screen.findByRole('dialog', { name: 'Spool on T1' });
    await user.type(within(dialog).getByLabelText('Material'), 'PETG');
    const leftBox = within(dialog).getByLabelText('Left on it, grams');
    await user.clear(leftBox);
    await user.type(leftBox, '640');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ material: 'PETG', brand: null, colorHex: null, capacityG: 1000, remainingG: 640 }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('a viewer sees what is left but cannot change a spool', async () => {
    const snap = klipperSnapshot();
    snap.slots[0] = { ...snap.slots[0]!, remainingPct: 5, remainingG: 50, capacityG: 1000 };
    await openPage('/printers/k1', klipper('viewer'), snap);
    const panel = await screen.findByRole('region', { name: 'Filament' });
    expect(within(panel).getByText('50 g left')).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /spool/ })).not.toBeInTheDocument();
  });
});

describe('Console', () => {
  const lines: ConsoleLine[] = [
    { t: Date.parse('2026-12-09T10:00:00Z'), kind: 'command', text: 'G28' },
    { t: Date.parse('2026-12-09T10:00:05Z'), kind: 'response', text: '!! Must home axis first' },
  ];
  const consoleApi: ApiMock = {
    'GET /api/printers/k1/console': () => ({ status: 200, body: { lines } }),
    'POST /api/printers/k1/commands': () => ({ status: 202, body: null }),
  };

  it('shows what the printer said, adds new lines live, and sends what is typed', async () => {
    const { user, ws, calls } = await openPage('/printers/k1/console', klipper(), klipperSnapshot(), consoleApi);
    const log = await screen.findByRole('log', { name: 'Printer console' });
    await within(log).findByText('G28');
    expect(within(log).getByText('!! Must home axis first').closest('.con-line')).toHaveClass('con-error');
    act(() => ws.message({ type: 'console', printerId: 'k1', reset: false, lines: [{ t: Date.now(), kind: 'response', text: '// homed' }] }));
    expect(await within(log).findByText('// homed')).toBeInTheDocument();
    act(() => ws.message({ type: 'console', printerId: 'other', reset: true, lines: [] }));
    expect(within(log).getByText('G28')).toBeInTheDocument();

    const box = screen.getByRole('textbox', { name: 'G-code to send' });
    await user.type(box, 'M117 Hi{Enter}');
    await waitFor(() => expect(commands(calls)).toEqual([{ kind: 'gcode', script: 'M117 Hi' }]));
    expect(box).toHaveValue('');
    await user.keyboard('{ArrowUp}');
    expect(box).toHaveValue('M117 Hi');
  });

  it('runs a macro at once when idle, and asks first during a print', async () => {
    const { user, ws, calls } = await openPage('/printers/k1/console', klipper(), klipperSnapshot(), consoleApi);
    await user.click(await screen.findByRole('button', { name: 'PARK' }));
    await waitFor(() => expect(commands(calls)).toEqual([{ kind: 'macro', name: 'PARK' }]));
    act(() => ws.message({ type: 'snapshot', snapshot: klipperSnapshot({ state: 'printing' }) }));
    await user.click(screen.getByRole('button', { name: 'LOAD_FILAMENT' }));
    const ask = await screen.findByRole('alertdialog', { name: 'Run LOAD_FILAMENT while printing?' });
    expect(commands(calls)).toHaveLength(1);
    await user.click(within(ask).getByRole('button', { name: 'Run macro' }));
    await waitFor(() => expect(commands(calls)).toEqual([{ kind: 'macro', name: 'PARK' }, { kind: 'macro', name: 'LOAD_FILAMENT' }]));
  });

  it('only Klipper printers an owner holds get the Console tab', async () => {
    await openPage('/printers/k1', klipper('operator'), klipperSnapshot());
    await screen.findByRole('region', { name: 'Filament' });
    expect(screen.queryByRole('link', { name: 'Console' })).not.toBeInTheDocument();
  });
});

describe('Parts', () => {
  const objects = [
    { name: 'Cube.stl_id_0_copy_0', excluded: false, current: true, box: [10, 10, 30, 30] as [number, number, number, number] },
    { name: 'Cube.stl_id_0_copy_1', excluded: false, current: false, box: [50, 10, 70, 30] as [number, number, number, number] },
    { name: 'ring_id_1_copy_0', excluded: true, current: false, box: null },
  ];

  it('names parts the way people would', () => {
    expect(partLabel('Cube.stl_id_0_copy_0')).toBe('Cube');
    expect(partLabel('Cube.stl_id_0_copy_1')).toBe('Cube (copy 2)');
    expect(partLabel('my_part')).toBe('my part');
  });

  it('leaves a part out only after confirming, and shows which are already out', async () => {
    const { user, calls } = await openPage('/printers/k1', klipper(), klipperSnapshot({ state: 'printing', objects }), {
      'POST /api/printers/k1/commands': () => ({ status: 202, body: null }),
    });
    const panel = await screen.findByRole('region', { name: 'Parts' });
    expect(within(panel).getByText('2 of 3 printing')).toBeInTheDocument();
    expect(within(panel).getByText('Left out')).toBeInTheDocument();
    await user.click(within(panel).getAllByRole('button', { name: 'Leave out' })[1]!);
    const ask = await screen.findByRole('alertdialog', { name: 'Leave out Cube (copy 2)?' });
    expect(commands(calls)).toEqual([]);
    await user.click(within(ask).getByRole('button', { name: 'Leave it out' }));
    await waitFor(() => expect(commands(calls)).toEqual([{ kind: 'excludeObject', name: 'Cube.stl_id_0_copy_1' }]));
  });

  it('a single part is just the print: no panel', async () => {
    await openPage('/printers/k1', klipper(), klipperSnapshot({ state: 'printing', objects: objects.slice(0, 1) }));
    await screen.findByRole('region', { name: 'Filament' });
    expect(screen.queryByRole('region', { name: 'Parts' })).not.toBeInTheDocument();
  });
});

describe('Motion', () => {
  const motion = { position: [150, 100, 12.5] as [number, number, number], homed: { x: true, y: true, z: false }, min: [0, 0, 0] as [number, number, number], max: [300, 300, 320] as [number, number, number] };
  const jogging = (o: Partial<PrinterSnapshot> = {}) => {
    const snap = klipperSnapshot({ motion, ...o });
    snap.capabilities.commands.jog = o.state === undefined;
    return snap;
  };

  it('shows where the toolhead is, moves a homed axis by the picked distance and homes on request', async () => {
    const { user, calls } = await openPage('/printers/k1', klipper(), jogging(), {
      'POST /api/printers/k1/commands': () => ({ status: 202, body: null }),
    });
    const panel = await screen.findByRole('region', { name: 'Motion' });
    expect(within(panel).getByText('150.0')).toBeInTheDocument();
    expect(within(panel).getByText('not homed')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Raise the nozzle from the bed, 10 mm' })).toBeDisabled();
    await user.click(within(panel).getByRole('button', { name: 'Move left, 10 mm' }));
    await user.click(within(panel).getByRole('radio', { name: '1 mm' }));
    await user.click(within(panel).getByRole('button', { name: 'Move back, 1 mm' }));
    await user.click(within(panel).getByRole('button', { name: 'Home Z' }));
    await user.click(within(panel).getByRole('button', { name: 'Home all' }));
    await waitFor(() =>
      expect(commands(calls)).toEqual([
        { kind: 'jog', axis: 'x', mm: -10 },
        { kind: 'jog', axis: 'y', mm: 1 },
        { kind: 'home', axes: ['z'] },
        { kind: 'home', axes: [] },
      ]),
    );
  });

  it('asks before turning the motors off', async () => {
    const { user, calls } = await openPage('/printers/k1', klipper(), jogging(), {
      'POST /api/printers/k1/commands': () => ({ status: 202, body: null }),
    });
    const panel = await screen.findByRole('region', { name: 'Motion' });
    await user.click(within(panel).getByRole('button', { name: 'Motors off' }));
    const ask = await screen.findByRole('alertdialog', { name: 'Turn the motors off?' });
    expect(commands(calls)).toEqual([]);
    await user.click(within(ask).getByRole('button', { name: 'Turn them off' }));
    await waitFor(() => expect(commands(calls)).toEqual([{ kind: 'motorsOff' }]));
  });

  it('has no buttons while a print runs, and is hidden from someone who cannot control the printer', async () => {
    const first = await openPage('/printers/k1', klipper(), jogging({ state: 'printing' }));
    const panel = await screen.findByRole('region', { name: 'Motion' });
    expect(within(panel).queryByRole('button')).not.toBeInTheDocument();
    expect(within(panel).getByText(/once the printer is idle/)).toBeInTheDocument();
    first.unmount();
    vi.unstubAllGlobals();
    await openPage('/printers/k1', klipper('viewer'), jogging());
    await screen.findByRole('region', { name: 'Filament' });
    expect(screen.queryByRole('region', { name: 'Motion' })).not.toBeInTheDocument();
  });
});

describe('Bed mesh', () => {
  const bedMesh = { profile: 'default', min: [10, 20] as [number, number], max: [290, 280] as [number, number], points: [[-0.11, 0, 0.02], [0.004, 0, 0.042]] };

  it('reads heights with a sign and three decimals', () => {
    expect(signedMm(0.042)).toBe('+0.042');
    expect(signedMm(-0.11)).toBe('−0.110');
    expect(signedMm(-0.0001)).toBe('0.000');
    expect(meshStats(bedMesh).range).toBeCloseTo(0.152, 5);
  });

  it('draws the mesh with the back of the bed on top and says how far it is from flat', async () => {
    await openPage('/printers/k1', klipper('viewer'), klipperSnapshot({ bedMesh }));
    const panel = await screen.findByRole('region', { name: 'Bed mesh' });
    expect(within(panel).getByText('0.152')).toBeInTheDocument();
    expect(within(panel).getByText('default')).toBeInTheDocument();
    const cells = within(panel).getAllByRole('cell');
    expect(cells.map((c) => c.textContent)).toEqual(['+0.004', '0.000', '+0.042', '−0.110', '0.000', '+0.020']);
    expect(cells[3]).toHaveAccessibleName('−0.110 millimetres at X 10, Y 20');
  });

  it('is not shown for a printer without a mesh', async () => {
    await openPage('/printers/k1', klipper(), klipperSnapshot());
    await screen.findByRole('region', { name: 'Filament' });
    expect(screen.queryByRole('region', { name: 'Bed mesh' })).not.toBeInTheDocument();
  });
});
