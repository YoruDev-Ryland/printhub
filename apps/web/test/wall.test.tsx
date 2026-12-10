import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DEFAULT_BOARD_CONFIG, type BoardConfig, type BoardView, type BoardWidget, type PrinterSnapshot, type PrinterSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { snapshot, summary } from './fixtures';
import { addWidget, autoGrid, boardPrinters, boardUnit, loadedSpools, refit, squeezeIn, starterWidgets } from '../src/lib/boards';
import { cameraFeeds } from '../src/components/wall/widgets';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const board = (id: string, name: string, config: Partial<BoardConfig> = {}): BoardView => ({ id, name, config: { ...DEFAULT_BOARD_CONFIG, ...config }, updatedAt: 0 });
const w = (id: string, kind: BoardWidget['kind'], x: number, y: number, ww: number, h: number, printerId?: string): BoardWidget => ({
  id,
  kind,
  x,
  y,
  w: ww,
  h,
  ...(printerId ? { printerId } : {}),
});

const RUNOUT = { code: 'AMS_RUNOUT', message: 'Filament ran out in AMS slot 3', action: 'Load filament or switch slots, then resume' };

function fleet() {
  const summaries = [summary('c5', 'Creator 5 Pro', 'owner'), summary('h2c', 'Bambu H2C', 'viewer'), summary('p2s', 'Bambu P2S', 'operator')];
  const snaps = [
    snapshot('c5', { job: { progressPct: 62.7, layer: 184, totalLayers: 297, remainingS: 6480, fileName: 'gridfinity.gcode' } }),
    snapshot('h2c', { state: 'idle', job: null }),
    snapshot('p2s', { state: 'paused', error: RUNOUT, job: { progressPct: 41, remainingS: 106 } }),
  ];
  return { summaries, snaps };
}

async function open(path: string, boards: BoardView[], extra: ApiMock = {}, f = fleet()) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/printers': () => ({ status: 200, body: f.summaries }),
    'GET /api/boards': () => ({ status: 200, body: boards }),
    'GET /api/queue': () => ({ status: 200, body: [] }),
    'GET /api/maintenance': () => ({ status: 200, body: { tasks: [] } }),
    ...extra,
  });
  const utils = renderApp(path);
  await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
  const ws = FakeWebSocket.latest();
  act(() => {
    ws.open();
    for (const s of f.snaps) ws.message({ type: 'snapshot', snapshot: s });
  });
  return { ...api, ...utils, ws, user: userEvent.setup() };
}

describe('the wall', () => {
  it('with no board saved shows every printer, with no navigation around it', async () => {
    await open('/wall', []);
    const c5 = await screen.findByRole('region', { name: 'Creator 5 Pro' });
    expect(within(c5).getByText('62')).toBeInTheDocument();
    expect(within(c5).getByText('1h 48m')).toBeInTheDocument();
    expect(within(c5).getByText('gridfinity.gcode · layer 184 of 297')).toBeInTheDocument();
    expect(within(c5).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '62');
    expect(screen.getByRole('region', { name: 'Bambu H2C' })).toHaveTextContent('Nothing printing');
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    expect(screen.getByText('needs a hand').textContent).toBe('1 needs a hand');
    expect(screen.getByRole('link', { name: 'Back to Printhub' })).toHaveAttribute('href', '/printers');
  });

  it('a stopped printer takes its whole cell and says what to do', async () => {
    await open('/wall', []);
    const p2s = await screen.findByRole('region', { name: 'Bambu P2S' });
    expect(p2s).toHaveAttribute('data-fill', 'halt');
    expect(p2s).toHaveTextContent('Filament ran out in AMS slot 3.');
    expect(p2s).toHaveTextContent('Load filament or switch slots, then resume. Stopped at 41%.');
  });

  it('shows only the printers a board is about', async () => {
    await open('/wall/b1', [board('b1', 'Mine', { printers: { mode: 'mine', ids: [] } })]);
    await screen.findByRole('region', { name: 'Creator 5 Pro' });
    expect(screen.queryByRole('region', { name: 'Bambu H2C' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Bambu P2S' })).not.toBeInTheDocument();
  });

  it('opens the board used last, steps between boards, and an unknown board goes to the wall', async () => {
    const boards = [board('b1', 'Shop'), board('b2', 'Desk', { printers: { mode: 'chosen', ids: ['h2c'] } })];
    localStorage.setItem('printhub.wallBoard', 'b2');
    const { user, router } = await open('/wall', boards);
    await screen.findByRole('region', { name: 'Bambu H2C' });
    expect(screen.queryByRole('region', { name: 'Creator 5 Pro' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('toolbar')).getByText('2 of 2')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next board' }));
    expect(router.state.location.pathname).toBe('/wall/b1');
    await screen.findByRole('region', { name: 'Creator 5 Pro' });
    expect(localStorage.getItem('printhub.wallBoard')).toBe('b1');
    await act(() => router.navigate('/wall/gone'));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/wall'));
  });

  it('moves on to the next board by itself when a board asks for it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { router } = await open('/wall/b1', [board('b1', 'Shop', { rotateSeconds: 30 }), board('b2', 'Desk')]);
    await screen.findByRole('region', { name: 'Creator 5 Pro' });
    await act(() => vi.advanceTimersByTimeAsync(29_000));
    expect(router.state.location.pathname).toBe('/wall/b1');
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(router.state.location.pathname).toBe('/wall/b2');
  });

  it('hides its controls and the pointer once nothing has moved for a while', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open('/wall', []);
    await screen.findByRole('region', { name: 'Creator 5 Pro' });
    const wall = screen.getByRole('main');
    expect(wall).not.toHaveAttribute('data-idle');
    await act(() => vi.advanceTimersByTimeAsync(3_100));
    expect(wall).toHaveAttribute('data-idle', 'true');
    fireEvent.pointerMove(window);
    expect(wall).not.toHaveAttribute('data-idle');
  });

  it('says so when the live connection is lost', async () => {
    const { ws } = await open('/wall', []);
    await screen.findByRole('region', { name: 'Creator 5 Pro' });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    act(() => ws.close());
    expect(await screen.findByRole('status')).toHaveTextContent('Connection lost · reconnecting');
  });

  it('draws a laid-out board: each widget where it was put, with its place from the centre for themes', async () => {
    const widgets = [w('a', 'printer', 0, 0, 6, 3, 'c5'), w('b', 'attention', 6, 0, 6, 3), w('c', 'filament', 0, 3, 8, 3), w('d', 'clock', 8, 3, 4, 3)];
    await open('/wall/b1', [board('b1', 'Shop', { layout: 'custom', widgets })]);
    const printer = await screen.findByRole('region', { name: 'Creator 5 Pro' });
    expect(printer.style.gridColumn).toBe('1 / span 6');
    expect(printer.style.gridRow).toBe('1 / span 3');
    expect(printer.style.getPropertyValue('--cx')).toBe('-0.500');
    expect(printer.style.getPropertyValue('--cy')).toBe('-0.500');
    const hand = screen.getByRole('region', { name: 'Needs a hand' });
    expect(hand).toHaveAttribute('data-fill', 'halt');
    expect(hand).toHaveTextContent('Bambu P2S: Filament ran out in AMS slot 3.');
    const spools = within(screen.getByRole('region', { name: 'Filament' }));
    expect(spools.getAllByText('PETG')).toHaveLength(3);
    expect(document.querySelector('.wboard')).toHaveAttribute('data-theme', 'ruled');
    expect(screen.getByRole('region', { name: 'Clock' })).toBeInTheDocument();
  });
});

describe('arranging a board', () => {
  it('turns the automatic board into a laid-out one, and saves it as a new board', async () => {
    const saved: unknown[] = [];
    const { user, router } = await open('/wall/new/edit', [], {
      'POST /api/boards': (body) => {
        saved.push(body);
        return { status: 201, body: { id: 'b9', updatedAt: 1, ...(body as object) } };
      },
    });
    await user.click(await screen.findByRole('radio', { name: 'Laid out' }));
    expect(await screen.findByRole('group', { name: /^Off the bed next, column 7, row 1, 4 wide, 4 tall$/ })).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Mine' }));
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'Shop wall');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/wall/b9'));
    const body = saved[0] as { name: string; config: BoardConfig };
    expect(body.name).toBe('Shop wall');
    expect(body.config).toMatchObject({ layout: 'custom', cols: 12, rows: 6, printers: { mode: 'mine' }, theme: 'ruled' });
    expect(body.config.widgets.map((x) => x.kind)).toEqual(['attention', 'next', 'clock', 'queue', 'today', 'printer', 'printer', 'printer', 'filament']);
  });

  it('moves, resizes and removes a widget from the keyboard, never onto another', async () => {
    const widgets = [w('a', 'clock', 0, 0, 2, 2), w('b', 'today', 2, 0, 2, 2)];
    const saved: { config: BoardConfig }[] = [];
    const { user } = await open('/wall/b1/edit', [board('b1', 'Shop', { layout: 'custom', widgets })], {
      'PUT /api/boards/b1': (body) => {
        saved.push(body as { config: BoardConfig });
        return { status: 200, body: { id: 'b1', updatedAt: 2, ...(body as object) } };
      },
    });
    const clock = await screen.findByRole('group', { name: /^Clock, column 1/ });
    act(() => clock.focus());
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('group', { name: /^Clock/ })).toHaveAccessibleName('Clock, column 1, row 1, 2 wide, 2 tall');
    expect(screen.getAllByRole('status').some((s) => s.textContent === 'No room that way')).toBe(true);
    await user.keyboard('{ArrowDown}{Shift>}{ArrowRight}{ArrowDown}{/Shift}');
    expect(screen.getByRole('group', { name: /^Clock/ })).toHaveAccessibleName('Clock, column 1, row 2, 2 wide, 3 tall');
    act(() => screen.getByRole('group', { name: /^Today/ }).focus());
    await user.keyboard('{Delete}');
    expect(screen.queryByRole('group', { name: /^Today/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]!.config.widgets).toEqual([w('a', 'clock', 0, 1, 2, 3)]);
  });

  it('drags a widget by whole cells and resizes it from a corner', async () => {
    const widgets = [w('a', 'clock', 0, 0, 2, 2)];
    await open('/wall/b1/edit', [board('b1', 'Shop', { layout: 'custom', widgets })]);
    const clock = await screen.findByRole('group', { name: /^Clock/ });
    const grid = clock.parentElement!;
    grid.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 600, width: 1200, height: 600, toJSON: () => ({}) });
    fireEvent.pointerDown(clock, { button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerMove(window, { clientX: 360, clientY: 160 });
    fireEvent.pointerUp(window);
    expect(screen.getByRole('group', { name: /^Clock/ })).toHaveAccessibleName('Clock, column 4, row 2, 2 wide, 2 tall');
    fireEvent.pointerDown(document.querySelector('.wknob-se')!, { button: 0, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(window, { clientX: 5000, clientY: 410 });
    fireEvent.pointerUp(window);
    expect(screen.getByRole('group', { name: /^Clock/ })).toHaveAccessibleName('Clock, column 4, row 2, 9 wide, 3 tall');
  });

  it('a clicked widget takes the keys: Delete removes it', async () => {
    const { user } = await open('/wall/b1/edit', [board('b1', 'Shop', { layout: 'custom', widgets: [w('a', 'clock', 0, 0, 2, 2), w('b', 'today', 2, 0, 2, 2)] })]);
    const today = await screen.findByRole('group', { name: /^Today/ });
    fireEvent.pointerDown(today, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window);
    expect(today).toHaveFocus();
    await user.keyboard('{Delete}');
    expect(screen.queryByRole('group', { name: /^Today/ })).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: /^Clock/ })).toBeInTheDocument();
  });

  it('adds a widget where there is room and says when there is none', async () => {
    const { user } = await open('/wall/b1/edit', [board('b1', 'Shop', { layout: 'custom', cols: 2, rows: 2, widgets: [w('a', 'clock', 0, 0, 2, 1)] })]);
    await user.click(await screen.findByRole('button', { name: /^Printer/ }));
    expect(screen.getByRole('group', { name: 'Creator 5 Pro, column 1, row 2, 2 wide, 1 tall' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Today/ }));
    expect(screen.getByText('The board is full. Make a widget smaller or remove one first.')).toBeInTheDocument();
  });

  it('changes a board’s look, and the board is drawn in it', async () => {
    const saved: { config: BoardConfig }[] = [];
    const { user } = await open('/wall/b1/edit', [board('b1', 'Shop')], {
      'PUT /api/boards/b1': (body) => {
        saved.push(body as { config: BoardConfig });
        return { status: 200, body: { id: 'b1', updatedAt: 2, ...(body as object) } };
      },
    });
    await user.click(await screen.findByRole('radio', { name: 'Glass' }));
    expect(document.querySelector('.wboard')).toHaveAttribute('data-theme', 'glass');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]!.config.theme).toBe('glass');
    expect(await screen.findByRole('region', { name: 'Creator 5 Pro' })).toBeInTheDocument();
    expect(document.querySelector('.wboard')).toHaveAttribute('data-theme', 'glass');
  });

  it('deletes a board after asking', async () => {
    const { user, router, calls } = await open('/wall/b1/edit', [board('b1', 'Shop')], { 'DELETE /api/boards/b1': () => ({ status: 204 }) });
    await user.click(await screen.findByRole('button', { name: 'Delete board' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete board' }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/wall'));
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/boards/b1')).toBe(true);
  });
});

describe('board layout', () => {
  const rows = (s: PrinterSummary[], snaps: PrinterSnapshot[]) => s.map((p, i) => ({ ...p, snapshot: snaps[i] ?? null }));

  it('filters to all, mine or chosen printers', () => {
    const { summaries } = fleet();
    expect(boardPrinters({ printers: { mode: 'all', ids: [] } }, summaries).map((p) => p.id)).toEqual(['c5', 'h2c', 'p2s']);
    expect(boardPrinters({ printers: { mode: 'mine', ids: [] } }, summaries).map((p) => p.id)).toEqual(['c5']);
    expect(boardPrinters({ printers: { mode: 'chosen', ids: ['p2s', 'h2c', 'gone'] } }, summaries).map((p) => p.id)).toEqual(['h2c', 'p2s']);
  });

  it('sizes its unit from the short side of the screen', () => {
    expect(boardUnit(1920, 1080)).toBe(20);
    expect(boardUnit(3440, 1440)).toBeCloseTo(26.67, 1);
    expect(boardUnit(1080, 1920)).toBe(20);
    expect(boardUnit(320, 200)).toBe(7);
  });

  it('divides any screen shape between the printers, and pages when they cannot all fit', () => {
    expect(autoGrid(6, 1920, 954, 20)).toMatchObject({ cols: 3, rows: 2 });
    expect(autoGrid(2, 1920, 954, 20)).toMatchObject({ cols: 2, rows: 1 });
    expect(autoGrid(1, 1920, 954, 20)).toMatchObject({ cols: 1, rows: 1 });
    expect(autoGrid(6, 3440, 1300, 26.67)).toMatchObject({ cols: 3, rows: 2 });
    expect(autoGrid(3, 1080, 1800, 20)).toMatchObject({ cols: 1, rows: 3 });
    expect(autoGrid(4, 1080, 1000, 20)).toMatchObject({ cols: 2, rows: 2 });
    const crowded = autoGrid(40, 1920, 954, 20);
    expect(crowded.perPage).toBe(25);
    expect(crowded.cols * crowded.rows).toBe(25);
  });

  it('finds room for a new widget, smaller if it must, and gives up on a full board', () => {
    expect(squeezeIn([], 4, 2, 12, 6)).toEqual({ x: 0, y: 0, w: 4, h: 2 });
    expect(squeezeIn([w('a', 'clock', 0, 0, 10, 6)], 4, 2, 12, 6)).toEqual({ x: 10, y: 0, w: 2, h: 2 });
    expect(squeezeIn([w('a', 'clock', 0, 0, 12, 6)], 4, 2, 12, 6)).toBeNull();
    expect(addWidget([w('w1', 'clock', 0, 0, 2, 1)], 'today', 12, 6)!.at(-1)).toEqual(w('w2', 'today', 2, 0, 3, 1));
  });

  it('re-fits a layout to another screen shape without overlaps or losing widgets', () => {
    const { summaries, snaps } = fleet();
    const start = starterWidgets(12, 6, rows(summaries, snaps));
    for (const to of [{ cols: 16, rows: 6 }, { cols: 7, rows: 6 }, { cols: 6, rows: 11 }, { cols: 24, rows: 6 }]) {
      const out = refit(start, { cols: 12, rows: 6 }, to);
      expect(out.map((x) => x.id)).toEqual(start.map((x) => x.id));
      for (const a of out) {
        expect(a.x >= 0 && a.y >= 0 && a.w >= 1 && a.h >= 1 && a.x + a.w <= to.cols && a.y + a.h <= to.rows).toBe(true);
        for (const b of out) if (a !== b) expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
      }
    }
    expect(refit([w('a', 'clock', 0, 0, 6, 6), w('b', 'today', 6, 0, 6, 6)], { cols: 12, rows: 6 }, { cols: 24, rows: 6 })).toEqual([
      w('a', 'clock', 0, 0, 12, 6),
      w('b', 'today', 12, 0, 12, 6),
    ]);
  });

  it('lists loaded spools emptiest first and marks the low ones', () => {
    const { summaries } = fleet();
    const low = snapshot('c5');
    low.slots[1] = { ...low.slots[1]!, remainingPct: 6 };
    const spools = loadedSpools(rows(summaries.slice(0, 2), [low, snapshot('h2c', { state: 'offline' })]));
    expect(spools.map((s) => [s.slot.material, s.left, s.low])).toEqual([
      ['PETG', '6%', true],
      ['PLA', '70%', false],
    ]);
  });

  it('a camera takes turns between printing printers, or stays on the one it was given', () => {
    const { summaries } = fleet();
    const cam = (id: string, o: Parameters<typeof snapshot>[1] = {}) => {
      const s = snapshot(id, o);
      return { ...s, capabilities: { ...s.capabilities, cameras: [{ id: 'main', label: 'Camera' }] } };
    };
    const all = rows(summaries, [cam('c5'), cam('h2c', { state: 'idle', job: null }), cam('p2s')]);
    expect(cameraFeeds({}, { printers: all, all }).map((f) => f.key)).toEqual(['c5/main', 'p2s/main']);
    expect(cameraFeeds({ printerId: 'h2c' }, { printers: all, all }).map((f) => f.key)).toEqual(['h2c/main']);
    const quiet = all.map((p) => ({ ...p, snapshot: { ...p.snapshot!, state: 'idle' as const } }));
    expect(cameraFeeds({}, { printers: quiet, all: quiet })).toHaveLength(3);
  });
});
