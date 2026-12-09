import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FileSummary, HistoryEntry, HistoryPage, PrinterSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { fileSummary, snapshot, summary } from './fixtures';
import { endedAgo } from '../src/lib/history';

afterEach(() => vi.unstubAllGlobals());

const PRINTERS: PrinterSummary[] = [
  summary('p1', 'Bambu H2C', 'operator'),
  summary('p2', 'Garage Prusa', 'viewer'),
  summary('p3', 'MiniPrusa', 'viewer'),
  summary('p4', 'Prusa MK4', 'viewer'),
];

const FILES: FileSummary[] = [
  fileSummary('f1', 'benchy.gcode.3mf'),
  fileSummary('f2', 'prusa-bracket.gcode.3mf'),
  fileSummary('f3', 'cable clip.gcode.3mf'),
];

const entry = (id: string, o: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id,
  printerId: 'p1',
  printer: { id: 'p1', name: 'Bambu H2C' },
  status: 'finished',
  fileName: `${id}.gcode.3mf`,
  plate: 1,
  user: { id: 'u1', username: 'robin' },
  createdAt: 1,
  startedAt: Date.now() - 5_000_000,
  endedAt: Date.now() - 3_600_000,
  error: null,
  hasThumbnail: true,
  hasPhoto: false,
  source: 'printhub',
  progressPct: 100,
  usedG: 38,
  cost: null,
  costPartial: false,
  currency: null,
  timelapse: null,
  durationS: 5040,
  filaments: [],
  canAssign: false,
  ...o,
});

const page = (entries: HistoryEntry[]): { status: number; body: HistoryPage } => ({ status: 200, body: { entries, nextCursor: null } });

function setup({ admin = false, printers = PRINTERS, history = () => page([]), extra = {} }: {
  admin?: boolean;
  printers?: PrinterSummary[];
  history?: () => ReturnType<typeof page> | Promise<ReturnType<typeof page> | { status: number; body: unknown }> | { status: number; body: unknown };
  extra?: ApiMock;
} = {}) {
  const api = mockApi({
    ...signedIn(admin),
    'GET /api/printers': () => ({ status: 200, body: printers }),
    'GET /api/files': () => ({ status: 200, body: FILES }),
    'GET /api/history': history,
    ...extra,
  });
  const utils = renderApp('/printers');
  return { ...api, ...utils };
}

/** Every /api/history URL fetched so far, with its query. */
const historyUrls = () =>
  (globalThis.fetch as unknown as { mock: { calls: [RequestInfo | URL][] } }).mock.calls
    .map(([u]) => new URL(String(u), 'http://x'))
    .filter((u) => u.pathname === '/api/history');

const searchButton = () => screen.findByRole('button', { name: 'Search files, jobs, printers' });

async function openSearch(user = userEvent.setup()) {
  await user.click(await searchButton());
  return screen.findByRole('dialog', { name: 'Search' });
}

const box = () => screen.getByRole('combobox', { name: 'Search' });
const groupNames = (dialog: HTMLElement) =>
  within(dialog)
    .queryAllByRole('group')
    .map((g) => document.getElementById(g.getAttribute('aria-labelledby') ?? '')?.textContent);
const optionsIn = (dialog: HTMLElement, group: string) =>
  within(within(dialog).getByRole('group', { name: group }))
    .queryAllByRole('option')
    .map((o) => o.querySelector('.search-option-name')!.textContent);
const status = (dialog: HTMLElement) => {
  const region = within(dialog).getByRole('status');
  expect(region).toHaveAttribute('aria-live', 'polite');
  expect(within(dialog).getByRole('listbox')).not.toContainElement(region);
  return region;
};
const active = () => document.getElementById(box().getAttribute('aria-activedescendant') ?? '');

describe('Search', () => {
  it('opens from the button as a combobox over a listbox, and Esc gives focus back', async () => {
    setup();
    const user = userEvent.setup();
    const button = await searchButton();
    expect(button).toHaveAttribute('aria-keyshortcuts', 'Control+K');
    expect(button).toHaveTextContent('Ctrl K');
    const dialog = await openSearch(user);

    const input = box();
    expect(input).toHaveFocus();
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(input).toHaveAttribute('aria-autocomplete', 'list');
    const listbox = within(dialog).getByRole('listbox');
    for (const g of within(listbox).getAllByRole('group', { hidden: true })) {
      const heading = document.getElementById(g.getAttribute('aria-labelledby')!)!;
      expect(heading).toHaveAttribute('role', 'presentation');
    }
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(input).toHaveAttribute('aria-controls', listbox.id);
    const first = within(listbox).getAllByRole('option')[0]!;
    expect(input).toHaveAttribute('aria-activedescendant', first.id);
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(within(listbox).getAllByRole('option').filter((o) => o.getAttribute('aria-selected') === 'true')).toHaveLength(1);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('closes from its Cancel button and gives focus back', async () => {
    setup();
    const user = userEvent.setup();
    const queue = await screen.findByRole('link', { name: 'Queue' });
    queue.focus();
    await user.keyboard('{Control>}k{/Control}');
    const dialog = await screen.findByRole('dialog', { name: 'Search' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel (Esc)' }));
    expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
    expect(queue).toHaveFocus();
  });

  it('leaves keys alone while an input method is composing', async () => {
    const { router } = setup();
    const dialog = await openSearch();
    fireEvent.change(box(), { target: { value: 'prusa' } });
    await waitFor(() => expect(optionsIn(dialog, 'Printers')).toHaveLength(3));
    expect(active()).toHaveTextContent('Prusa MK4');
    for (const key of ['ArrowDown', 'ArrowUp', 'End', 'Home']) {
      expect(fireEvent.keyDown(box(), { key, isComposing: true })).toBe(true);
      expect(active()).toHaveTextContent('Prusa MK4');
    }
    fireEvent.keyDown(box(), { key: 'ArrowDown', keyCode: 229 });
    expect(active()).toHaveTextContent('Prusa MK4');
    expect(fireEvent.keyDown(box(), { key: 'Enter', isComposing: true })).toBe(true);
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(box(), { key: 'Escape', isComposing: true });
    expect(screen.getByRole('dialog', { name: 'Search' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/printers');
    expect(box()).toHaveValue('prusa');
  });

  it('does not open from Ctrl+K or / while composing', async () => {
    setup();
    await searchButton();
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true, isComposing: true });
    fireEvent.keyDown(document.body, { key: '/', isComposing: true });
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true, keyCode: 229 });
    expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
  });

  it('opens with Ctrl+K on other keyboard layouts', async () => {
    setup();
    await searchButton();
    fireEvent.keyDown(document.body, { key: 'л', code: 'KeyK', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument();
  });

  it('shows ⌘K and takes Meta+K on Apple platforms', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      setup();
      const user = userEvent.setup();
      const button = await searchButton();
      expect(button).toHaveTextContent('⌘K');
      expect(button).toHaveAttribute('aria-keyshortcuts', 'Meta+K');
      await user.keyboard('{Control>}k{/Control}');
      expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
      await user.keyboard('{Meta>}k{/Meta}');
      expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('opens with Ctrl+K and returns focus to where it was', async () => {
    setup();
    const user = userEvent.setup();
    const queue = await screen.findByRole('link', { name: 'Queue' });
    queue.focus();
    await user.keyboard('{Control>}k{/Control}');
    expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument();
    expect(box()).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
    expect(queue).toHaveFocus();
  });

  it('opens with / outside text fields only', async () => {
    setup();
    const user = userEvent.setup();
    await searchButton();
    const field = document.createElement('input');
    document.body.append(field);
    try {
      field.focus();
      await user.keyboard('/');
      expect(field).toHaveValue('/');
      expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();

      field.blur();
      await user.keyboard('/');
      expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument();
      expect(box()).toHaveValue('');
    } finally {
      field.remove();
    }
  });

  it('ignores / in a textarea, a select and editable text, and while another dialog is open', async () => {
    setup();
    await searchButton();
    const fields = [document.createElement('textarea'), document.createElement('select'), document.createElement('div')];
    fields[2]!.setAttribute('contenteditable', 'true');
    const other = document.createElement('div');
    other.setAttribute('role', 'dialog');
    const button = document.createElement('button');
    other.append(button);
    try {
      for (const f of fields) {
        document.body.append(f);
        fireEvent.keyDown(f, { key: '/' });
      }
      expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
      document.body.append(other);
      fireEvent.keyDown(button, { key: '/' });
      fireEvent.keyDown(button, { key: 'k', ctrlKey: true });
      expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
    } finally {
      for (const f of fields) f.remove();
      other.remove();
    }
  });

  it('starts empty each time it opens', async () => {
    setup();
    const user = userEvent.setup();
    await openSearch(user);
    await user.keyboard('prusa');
    expect(box()).toHaveValue('prusa');
    await user.keyboard('{Escape}');
    await openSearch(user);
    expect(box()).toHaveValue('');
  });

  it('shows the pages, then up to five printers with their state, before anything is typed', async () => {
    const many = [...PRINTERS, summary('p5', 'Voron'), summary('p6', 'X1C')];
    setup({ printers: many });
    const dialog = await openSearch();
    await waitFor(() => expect(groupNames(dialog)).toEqual(['Pages', 'Printers']));
    expect(optionsIn(dialog, 'Pages')).toEqual(['Printers', 'Queue', 'Files', 'History', 'Stats', 'Maintenance', 'Notifications']);
    expect(optionsIn(dialog, 'Printers')).toEqual(['Bambu H2C', 'Garage Prusa', 'MiniPrusa', 'Prusa MK4', 'Voron']);

    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    act(() => {
      FakeWebSocket.latest().open();
      FakeWebSocket.latest().message({ type: 'snapshot', snapshot: snapshot('p1', { state: 'printing' }) });
    });
    const h2c = within(within(dialog).getByRole('group', { name: 'Printers' })).getAllByRole('option')[0]!;
    await waitFor(() => expect(h2c).toHaveTextContent('Printing'));
    expect(historyUrls()).toEqual([]);
  });

  it('shows the admin pages to site admins only', async () => {
    setup({ admin: true });
    const dialog = await openSearch();
    await waitFor(() => expect(optionsIn(dialog, 'Pages')).toContain('People & access'));
    expect(optionsIn(dialog, 'Pages')).toContain('Settings');
  });

  it('hides the admin pages from members, even when searched for', async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    expect(optionsIn(dialog, 'Pages')).not.toContain('Settings');
    for (const word of ['settings', 'users', 'admin', 'people']) {
      await user.clear(box());
      await user.keyboard(word);
      await waitFor(() => expect(status(dialog)).toHaveTextContent(`No results for “${word}”`));
    }
  });

  it('filters each group and ranks a prefix, then a word start, then the rest', async () => {
    setup({ history: () => page([entry('h1', { fileName: 'old prusa test.gcode.3mf' })]) });
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await waitFor(() => expect(optionsIn(dialog, 'Printers').length).toBeGreaterThan(0));
    await user.keyboard('PRUSA');
    await waitFor(() => expect(groupNames(dialog)).toEqual(['Printers', 'Files', 'Prints']));
    expect(optionsIn(dialog, 'Printers')).toEqual(['Prusa MK4', 'Garage Prusa', 'MiniPrusa']);
    expect(optionsIn(dialog, 'Files')).toEqual(['prusa-bracket.gcode.3mf']);
    await waitFor(() => expect(optionsIn(dialog, 'Prints')).toEqual(['old prusa test.gcode.3mf']));
  });

  it('finds pages by name and by a few other words for them', async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('jobs');
    await waitFor(() => expect(optionsIn(dialog, 'Pages')).toEqual(['Queue', 'History']));
    await user.clear(box());
    await user.keyboard('account');
    await waitFor(() => expect(optionsIn(dialog, 'Pages')).toEqual(['Notifications']));
    await user.clear(box());
    await user.keyboard('ma');
    await waitFor(() => expect(optionsIn(dialog, 'Pages')).toEqual(['Maintenance']));
    // Other words count from the start of a word only: "rovals" is not "approvals".
    await user.clear(box());
    await user.keyboard('rovals');
    expect(await within(dialog).findByText('No results for “rovals”')).toBeInTheDocument();
  });

  it('leaves out files for someone who cannot print anywhere', async () => {
    setup({ printers: [summary('p2', 'Garage Prusa', 'viewer')] });
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('prusa');
    await waitFor(() => expect(optionsIn(dialog, 'Printers')).toEqual(['Garage Prusa']));
    expect(groupNames(dialog)).not.toContain('Files');
  });

  it('moves through the options with the arrow keys, Home and End, and wraps', async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('prusa');
    await waitFor(() => expect(optionsIn(dialog, 'Files')).toEqual(['prusa-bracket.gcode.3mf']));
    // Prusa MK4, Garage Prusa, MiniPrusa, prusa-bracket.gcode.3mf
    expect(active()).toHaveTextContent('Prusa MK4');
    await user.keyboard('{ArrowDown}');
    expect(active()).toHaveTextContent('Garage Prusa');
    expect(active()).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{End}');
    expect(active()).toHaveTextContent('prusa-bracket.gcode.3mf');
    await user.keyboard('{ArrowDown}');
    expect(active()).toHaveTextContent('Prusa MK4');
    await user.keyboard('{ArrowUp}');
    expect(active()).toHaveTextContent('prusa-bracket.gcode.3mf');
    await user.keyboard('{Home}');
    expect(active()).toHaveTextContent('Prusa MK4');
  });

  it('Enter goes to the active printer', async () => {
    const { router } = setup();
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('prusa');
    await waitFor(() => expect(optionsIn(dialog, 'Printers')[1]).toBe('Garage Prusa'));
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/printers/p2'));
    expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
  });

  it('hovering makes an option active and clicking chooses it', async () => {
    const { router } = setup();
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    const stats = within(dialog).getByRole('option', { name: 'Stats' });
    await user.hover(stats);
    expect(stats).toHaveAttribute('aria-selected', 'true');
    expect(active()).toBe(stats);
    await user.click(stats);
    await waitFor(() => expect(router.state.location.pathname).toBe('/stats'));
    expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
  });

  it('choosing a file opens the start-print dialog for it', async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('benchy');
    await waitFor(() => expect(optionsIn(dialog, 'Files')).toEqual(['benchy.gcode.3mf']));
    await user.click(within(dialog).getByRole('option', { name: /benchy\.gcode\.3mf/ }));
    expect(await screen.findByRole('dialog', { name: /Print benchy\.gcode\.3mf/ })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument();
  });

  it('Enter on a file opens the start-print dialog for it', async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('benchy');
    await waitFor(() => expect(optionsIn(dialog, 'Files')).toEqual(['benchy.gcode.3mf']));
    expect(active()).toHaveTextContent('benchy.gcode.3mf');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: /Print benchy\.gcode\.3mf/ })).toBeInTheDocument();
  });

  it('never shows prints found for an earlier query', async () => {
    let answer: (a: ReturnType<typeof page>) => void = () => {};
    let n = 0;
    setup({
      history: () => (++n === 1 ? page([entry('h1', { fileName: 'benchy.gcode.3mf' })]) : new Promise((r) => (answer = r))),
    });
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('bench');
    await waitFor(() => expect(optionsIn(dialog, 'Prints')).toEqual(['benchy.gcode.3mf']));
    await user.keyboard('x');
    expect(groupNames(dialog)).not.toContain('Prints');
    expect(status(dialog)).toHaveTextContent('Searching prints…');
    await waitFor(() => expect(historyUrls()).toHaveLength(2));
    expect(groupNames(dialog)).not.toContain('Prints');
    act(() => answer(page([])));
    await waitFor(() => expect(status(dialog)).toHaveTextContent('No results for “benchx”'));
  });

  it('asks the history for prints after a pause, with the query, and shows them', async () => {
    const ended = Date.now() - 3 * 86_400_000;
    const { router } = setup({
      history: () => page([entry('h1', { fileName: 'Benchy v2.gcode.3mf', status: 'failed', endedAt: ended, printerId: 'p4', printer: { id: 'p4', name: 'Prusa MK4' } })]),
    });
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('b');
    await user.keyboard('enchy');
    // Nothing goes out while typing.
    expect(historyUrls()).toEqual([]);
    const print = await within(dialog).findByRole('option', { name: /Benchy v2\.gcode\.3mf/ });
    expect(historyUrls()).toHaveLength(1);
    const url = historyUrls()[0]!;
    expect(url.searchParams.get('q')).toBe('benchy');
    expect(url.searchParams.get('limit')).toBe('5');
    expect(print).toHaveTextContent('Prusa MK4');
    expect(print).toHaveTextContent('Failed');
    expect(print).toHaveTextContent(endedAgo(ended));

    await user.click(print);
    await waitFor(() => expect(router.state.location.pathname).toBe('/printers/p4/history'));
  });

  it('does not ask for prints with a single character', async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.change(box(), { target: { value: 'q' } });
      expect(within(dialog).getByRole('option', { name: 'Queue' })).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1000));
      expect(historyUrls()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a quiet loading line for prints while the rest stays usable', async () => {
    setup({ history: () => new Promise(() => {}) });
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('prusa');
    await waitFor(() => expect(status(dialog)).toHaveTextContent('Searching prints…'));
    expect(groupNames(dialog)).not.toContain('Prints');
    expect(within(dialog).getByRole('listbox')).not.toHaveTextContent('Searching prints…');
    await waitFor(() => expect(optionsIn(dialog, 'Printers')).toHaveLength(3));
    expect(active()).toHaveTextContent('Prusa MK4');
  });

  it('shows one line when prints fail to load', async () => {
    setup({ history: () => ({ status: 500, body: { error: 'Database is locked' } }) });
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('prusa');
    await waitFor(() => expect(status(dialog)).toHaveTextContent('Couldn’t search prints'));
    expect(within(dialog).getByRole('listbox')).not.toHaveTextContent('Couldn’t search prints');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(optionsIn(dialog, 'Printers')).toHaveLength(3);
  });

  it('says so when nothing matches', async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await openSearch(user);
    await user.keyboard('zzz');
    await waitFor(() => expect(status(dialog)).toHaveTextContent('No results for “zzz”'));
    expect(within(dialog).queryAllByRole('option')).toEqual([]);
    expect(box()).toHaveAttribute('aria-expanded', 'false');
    expect(box()).not.toHaveAttribute('aria-activedescendant');
  });
});
