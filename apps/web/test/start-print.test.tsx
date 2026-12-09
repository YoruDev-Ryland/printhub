import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CheckResult, JobView, PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { fileSummary, snapshot, summary } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const benchy = fileSummary('f1', 'benchy.gcode.3mf');

const SLOTS: PrinterSnapshot['slots'] = [
  { id: 'ams0-0', source: { kind: 'ams', unit: 0 }, material: 'PLA', colorHex: '#d62828', remainingPct: 70, brand: null, feedsTool: 0, active: false },
  { id: 'ams0-1', source: { kind: 'ams', unit: 0 }, material: 'PETG', colorHex: '#f5f5f5', remainingPct: 40, brand: null, feedsTool: 0, active: false },
];

const bambu = (id: string, name: string, role: PrinterSummary['grant']['role'] = 'owner'): PrinterSummary => ({
  ...summary(id, name, role),
  driver: 'bambu',
});

/** An idle printer that can start prints. */
const ready = (id: string, o: Parameters<typeof snapshot>[1] = {}): PrinterSnapshot => {
  const base = snapshot(id, { state: 'idle', job: null, slots: SLOTS, ...o });
  return { ...base, capabilities: { ...base.capabilities, commands: { ...base.capabilities.commands, upload: true, start: true } } };
};

const checked = (o: Partial<CheckResult> = {}): CheckResult => ({
  blocks: [],
  warnings: [],
  mapping: ['ams0-0', 'ams0-1'],
  mappingEditable: true,
  needsBedClearConfirm: false,
  canOverrideWarnings: true,
  needsApproval: false,
  ...o,
});

const job = (o: Partial<JobView> = {}): JobView => ({
  id: 'j1',
  printerId: 'h2c',
  status: 'sending',
  fileName: 'benchy.gcode.3mf',
  plate: 1,
  user: { id: 'u1', username: 'robin' },
  createdAt: Date.now(),
  startedAt: null,
  endedAt: null,
  error: null,
  hasThumbnail: true,
  hasPhoto: false,
  source: 'printhub', progressPct: null, usedG: null, cost: null, costPartial: false, currency: null, timelapse: null,
  ...o,
});

async function openDialog({
  check = () => checked(),
  printers = [bambu('h2c', 'Bambu H2C')],
  snaps = [ready('h2c')],
  extra = {},
}: {
  check?: (body: unknown) => CheckResult;
  printers?: PrinterSummary[];
  snaps?: PrinterSnapshot[];
  extra?: ApiMock;
} = {}) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/files': () => ({ status: 200, body: [benchy] }),
    'GET /api/printers': () => ({ status: 200, body: printers }),
    'POST /api/files/f1/check': (body) => ({ status: 200, body: check(body) }),
    ...extra,
  });
  const utils = renderApp('/files');
  const user = userEvent.setup();
  const card = await screen.findByRole('article', { name: 'benchy.gcode.3mf' });
  await user.click(within(card).getByRole('button', { name: 'Print…' }));
  const dialog = await screen.findByRole('dialog');
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    for (const s of snaps) ws.message({ type: 'snapshot', snapshot: s });
  });
  return { ...api, ...utils, user, dialog, ws };
}

const checks = (calls: { method: string; path: string; body: unknown }[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === '/api/files/f1/check').map((c) => c.body);

const startButton = () => screen.getByRole('button', { name: 'Print now' });

/** Waits until the check has answered for the current choices and the dialog has settled. */
const settled = () => vi.waitFor(() => expect(screen.getByRole('region', { name: 'Checks' })).toHaveAttribute('data-state', 'done'));

describe('Start print dialog', () => {
  it("proposes the server's mapping and re-checks when a slot changes", async () => {
    const { calls, user, dialog } = await openDialog({
      check: (body) => checked({ mapping: (body as { mapping?: (string | null)[] }).mapping ?? ['ams0-0', 'ams0-1'] }),
    });
    await settled();
    expect(checks(calls)).toEqual([{ printerId: 'h2c', plate: 1 }]);
    const f2 = within(dialog).getByRole('combobox', { name: 'Slot for filament 2' });
    expect(f2).toHaveTextContent('AMS 1 · slot 2');
    expect(within(dialog).getByRole('combobox', { name: 'Slot for filament 1' })).toHaveTextContent('AMS 1 · slot 1');

    await user.click(f2);
    await user.click(await screen.findByRole('option', { name: /AMS 1 · slot 1/ }));
    await vi.waitFor(() => expect(checks(calls)).toHaveLength(2));
    expect(checks(calls)[1]).toEqual({ printerId: 'h2c', plate: 1, mapping: ['ams0-0', 'ams0-0'] });
    await settled();
    expect(f2).toHaveTextContent('AMS 1 · slot 1');
  });

  it('blocks disable Start and show the message', async () => {
    await openDialog({
      check: () => checked({ blocks: [{ code: 'model', message: 'Sliced for Bambu Lab H2C, but this printer is a Bambu Lab P2S' }] }),
    });
    await settled();
    expect(screen.getByText('Sliced for Bambu Lab H2C, but this printer is a Bambu Lab P2S')).toBeInTheDocument();
    expect(startButton()).toBeDisabled();
  });

  it('keeps Start disabled while a check is in flight', async () => {
    await openDialog();
    expect(startButton()).toBeDisabled();
    await settled();
    expect(startButton()).toBeEnabled();
  });

  it('a failed check says so and keeps Start disabled', async () => {
    await openDialog({ extra: { 'POST /api/files/f1/check': () => ({ status: 404, body: { error: 'Printer not found' } }) } });
    expect(await screen.findByText('Printer not found')).toBeInTheDocument();
    expect(startButton()).toBeDisabled();
  });

  it('an owner must tick Start anyway when there are warnings; an operator sees the ask-owner line and Start stays disabled', async () => {
    const warning = { code: 'nozzle', message: 'Sliced for a 0.4 mm nozzle, but Left has a 0.6 mm nozzle' };
    const owner = await openDialog({ check: () => checked({ warnings: [warning] }) });
    await settled();
    expect(screen.getByText(warning.message)).toBeInTheDocument();
    expect(startButton()).toBeDisabled();
    await owner.user.click(screen.getByRole('checkbox', { name: 'Start anyway' }));
    expect(startButton()).toBeEnabled();
    owner.unmount();
    vi.unstubAllGlobals();
    FakeWebSocket.reset();

    await openDialog({
      printers: [bambu('h2c', 'Bambu H2C', 'operator')],
      check: () => checked({ warnings: [warning], canOverrideWarnings: false }),
    });
    await settled();
    expect(screen.getByText(warning.message)).toBeInTheDocument();
    expect(screen.getByText("Ask the printer’s owner to start this print")).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Start anyway' })).not.toBeInTheDocument();
    expect(startButton()).toBeDisabled();
  });

  it('the bed checkbox is required when needsBedClearConfirm', async () => {
    const { user, calls } = await openDialog({
      snaps: [ready('h2c', { bedClear: false })],
      check: () => checked({ needsBedClearConfirm: true }),
      extra: { 'POST /api/printers/h2c/print': () => ({ status: 202, body: job() }) },
    });
    await settled();
    expect(startButton()).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: "I’ve checked that the bed is clear" }));
    expect(startButton()).toBeEnabled();
    await user.click(startButton());
    await vi.waitFor(() =>
      expect(calls.find((c) => c.path === '/api/printers/h2c/print')?.body).toMatchObject({ confirmBedClear: true }),
    );
  });

  it('Moonraker mapping is read-only', async () => {
    const voron: PrinterSummary = { ...summary('v', 'Voron'), driver: 'moonraker' };
    const snap = ready('v', {
      slots: [{ id: 'tool0', source: { kind: 'toolhead', unit: 0 }, material: 'PLA', colorHex: null, remainingPct: null, brand: null, feedsTool: 0, active: true }],
    });
    const { dialog } = await openDialog({
      printers: [voron],
      snaps: [snap],
      check: () => checked({ mapping: ['tool0', 'tool0'], mappingEditable: false }),
    });
    await settled();
    expect(within(dialog).queryByRole('combobox', { name: /Slot for filament/ })).not.toBeInTheDocument();
    expect(within(dialog).getAllByText('Toolhead 1')).toHaveLength(2);
    // Bed leveling is a Bambu option.
    expect(within(dialog).queryByRole('checkbox', { name: 'Bed leveling' })).not.toBeInTheDocument();
  });

  it('lists printers the caller cannot start on as disabled, with the reason, and leaves out view-only ones', async () => {
    const readOnly = snapshot('p2s', { state: 'idle', job: null });
    const { user, dialog } = await openDialog({
      printers: [bambu('h2c', 'Bambu H2C'), bambu('p2s', 'Bambu P2S'), bambu('x1', 'X1 Carbon', 'viewer')],
      snaps: [
        ready('h2c'),
        { ...readOnly, capabilities: { ...readOnly.capabilities, readOnlyReason: 'Needs Bambu Developer Mode' } },
        ready('x1'),
      ],
    });
    await settled();
    await user.click(within(dialog).getByRole('combobox', { name: 'Printer' }));
    const p2s = await screen.findByRole('option', { name: /Bambu P2S/ });
    expect(p2s).toHaveAttribute('aria-disabled', 'true');
    expect(p2s).toHaveTextContent('Needs Bambu Developer Mode');
    expect(screen.queryByRole('option', { name: /X1 Carbon/ })).not.toBeInTheDocument();
  });

  it('Start posts the body and navigates to the printer', async () => {
    const { user, calls, router } = await openDialog({
      extra: { 'POST /api/printers/h2c/print': () => ({ status: 202, body: job() }) },
    });
    await settled();
    await user.click(startButton());
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/printers/h2c'));
    expect(calls.find((c) => c.path === '/api/printers/h2c/print')?.body).toEqual({
      fileId: 'f1',
      plate: 1,
      mapping: ['ams0-0', 'ams0-1'],
      bedLeveling: true,
      confirmBedClear: false,
      acceptWarnings: false,
    });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('turning off bed leveling sends bedLeveling: false', async () => {
    const { user, calls } = await openDialog({
      extra: { 'POST /api/printers/h2c/print': () => ({ status: 202, body: job() }) },
    });
    await settled();
    await user.click(screen.getByRole('checkbox', { name: 'Bed leveling' }));
    await user.click(startButton());
    await vi.waitFor(() =>
      expect(calls.find((c) => c.path === '/api/printers/h2c/print')?.body).toMatchObject({ bedLeveling: false }),
    );
  });

  it("shows the server's 409 inline and stays open", async () => {
    const busy = 'Someone is already starting or running a print on this printer';
    const { user, router } = await openDialog({
      extra: { 'POST /api/printers/h2c/print': () => ({ status: 409, body: { error: busy } }) },
    });
    await settled();
    await user.click(startButton());
    expect(await screen.findByText(busy)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/files');
  });

  it('a multi-plate file offers a plate picker and re-checks for the chosen plate', async () => {
    const two = fileSummary('f1', 'benchy.gcode.3mf', {
      meta: {
        plates: [
          { ...benchy.meta.plates[0]!, index: 1 },
          { ...benchy.meta.plates[0]!, index: 2, estimatedS: 1200, weightG: 10 },
        ],
      },
    });
    const { user, calls, dialog } = await openDialog({ extra: { 'GET /api/files': () => ({ status: 200, body: [two] }) } });
    await settled();
    await user.click(within(dialog).getByRole('combobox', { name: 'Plate' }));
    await user.click(await screen.findByRole('option', { name: /Plate 2/ }));
    await vi.waitFor(() => expect(checks(calls).at(-1)).toEqual({ printerId: 'h2c', plate: 2 }));
    // The header shows the chosen plate.
    expect(dialog.querySelector('.sp-thumb img')).toHaveAttribute('src', '/api/files/f1/thumbnail?plate=2');
  });

  it('an older check answer never replaces a newer one, and is aborted', async () => {
    let n = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const { user, dialog, calls, signals } = await openDialog({
      extra: {
        'POST /api/files/f1/check': async (body) => {
          n += 1;
          if (n === 2) {
            await held;
            return { status: 200, body: checked({ blocks: [{ code: 'model', message: 'STALE' }] }) };
          }
          return { status: 200, body: checked({ mapping: (body as { mapping?: (string | null)[] }).mapping ?? ['ams0-0', 'ams0-1'] }) };
        },
      },
    });
    await settled();
    expect(startButton()).toBeEnabled();
    const f2 = within(dialog).getByRole('combobox', { name: 'Slot for filament 2' });

    await user.click(f2);
    await user.click(await screen.findByRole('option', { name: /AMS 1 · slot 1/ }));
    // A changed choice is unchecked until the hub has answered for it.
    expect(startButton()).toBeDisabled();
    await vi.waitFor(() => expect(checks(calls)).toHaveLength(2));

    await user.click(f2);
    await user.click(await screen.findByRole('option', { name: /AMS 1 · slot 2/ }));
    await vi.waitFor(() => expect(checks(calls)).toHaveLength(3));
    await settled();

    const second = calls.indexOf(calls.filter((c) => c.path === '/api/files/f1/check')[1]!);
    expect(signals[second]?.aborted).toBe(true);
    await act(async () => {
      release();
      await held;
    });
    expect(screen.queryByText('STALE')).not.toBeInTheDocument();
    expect(startButton()).toBeEnabled();
  });

  it('choices made in quick succession are checked once', async () => {
    const { user, dialog, calls } = await openDialog({
      check: (body) => checked({ mapping: (body as { mapping?: (string | null)[] }).mapping ?? ['ams0-0', 'ams0-1'] }),
    });
    await settled();
    await user.click(within(dialog).getByRole('checkbox', { name: 'Bed leveling' })); // not part of the check
    await user.click(within(dialog).getByRole('combobox', { name: 'Slot for filament 1' }));
    await user.click(await screen.findByRole('option', { name: /AMS 1 · slot 2/ }));
    await user.click(within(dialog).getByRole('combobox', { name: 'Slot for filament 2' }));
    await user.click(await screen.findByRole('option', { name: /AMS 1 · slot 1/ }));
    await settled();
    expect(checks(calls)).toEqual([
      { printerId: 'h2c', plate: 1 },
      { printerId: 'h2c', plate: 1, mapping: ['ams0-1', 'ams0-0'] },
    ]);
  });

  it('a double click on Start sends one print', async () => {
    const { calls } = await openDialog({ extra: { 'POST /api/printers/h2c/print': () => ({ status: 202, body: job() }) } });
    await settled();
    const start = startButton();
    act(() => {
      fireEvent.click(start);
      fireEvent.click(start);
    });
    await vi.waitFor(() => expect(calls.filter((c) => c.path === '/api/printers/h2c/print').length).toBeGreaterThan(0));
    expect(calls.filter((c) => c.path === '/api/printers/h2c/print')).toHaveLength(1);
  });

  it('the bed tick resets when the bed state changes', async () => {
    const { user, ws } = await openDialog({
      snaps: [ready('h2c', { bedClear: false })],
      check: () => checked({ needsBedClearConfirm: true }),
    });
    await settled();
    const bed = screen.getByRole('checkbox', { name: 'I’ve checked that the bed is clear' });
    await user.click(bed);
    expect(bed).toBeChecked();
    // Someone printed and finished in between: whatever was checked before is not this bed any more.
    act(() => ws.message({ type: 'snapshot', snapshot: ready('h2c', { state: 'finished', bedClear: false }) }));
    await vi.waitFor(() => expect(screen.getByRole('checkbox', { name: 'I’ve checked that the bed is clear' })).not.toBeChecked());
  });

  it('re-checks when the caller’s role on the printer changes', async () => {
    let role: PrinterSummary['grant']['role'] = 'owner';
    const { calls, ws } = await openDialog({
      extra: { 'GET /api/printers': () => ({ status: 200, body: [bambu('h2c', 'Bambu H2C', role)] }) },
    });
    await settled();
    const before = checks(calls).length;
    role = 'operator';
    act(() => ws.message({ type: 'grantChanged', printerId: 'h2c' }));
    await vi.waitFor(() => expect(checks(calls).length).toBeGreaterThan(before));
  });
});
