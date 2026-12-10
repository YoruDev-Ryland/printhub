import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FileSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { fileSummary, summary } from './fixtures';
import { FakeXhr } from './fake-xhr';
import { formatDuration, uploadFile } from '../src/lib/files';
import { ApiError } from '../src/lib/api';

// The start-print dialog sits behind this context; here we only check who asks for it.
const { openStartPrint } = vi.hoisted(() => ({ openStartPrint: vi.fn() }));
vi.mock('../src/lib/start-print', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/lib/start-print')>();
  return {
    ...mod,
    StartPrintProvider: ({ children }: { children: ReactNode }) => (
      <mod.StartPrintContext.Provider value={{ openStartPrint }}>{children}</mod.StartPrintContext.Provider>
    ),
  };
});

beforeEach(() => {
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
});
afterEach(() => {
  vi.unstubAllGlobals();
  FakeXhr.reset();
  openStartPrint.mockReset();
});

const benchy = fileSummary('f1', 'benchy.gcode.3mf');
const plates = fileSummary('f2', 'organizer.gcode.3mf', {
  meta: {
    printerModel: null,
    plates: [
      { ...benchy.meta.plates[0]!, index: 1, thumbnail: null },
      { ...benchy.meta.plates[0]!, index: 2, estimatedS: 1200, weightG: 10 },
    ],
  },
});

/** Uploading needs print on some printer: robin operates one. */
const canPrint: ApiMock = { 'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'H2C', 'operator')] }) };

function renderFiles(files: FileSummary[], extra: ApiMock = {}, path = '/files') {
  let list = files;
  const api = mockApi({
    ...signedIn(false),
    ...canPrint,
    'GET /api/files': () => ({ status: 200, body: list }),
    ...extra,
  });
  const utils = renderApp(path);
  return { ...api, ...utils, setList: (l: FileSummary[]) => (list = l) };
}

const card = (name: string) => screen.findByRole('article', { name });

/** Picks files in the picker behind `label`. `accept` is only the picker's hint: users can pick anything. */
async function pick(label: string, ...files: File[]) {
  // The picker appears once the printers have loaded.
  const input = await screen.findByLabelText(label, { selector: 'input' });
  return userEvent.setup({ applyAccept: false }).upload(input, files);
}

describe('Files page', () => {
  it('lists files with model, time and swatches', async () => {
    renderFiles([benchy, plates]);
    const a = await card('benchy.gcode.3mf');
    expect(a).toHaveTextContent('Bambu Lab H2C');
    expect(a).toHaveTextContent('1 h 2 min');
    expect(a).toHaveTextContent('24.6 g');
    expect(within(a).getByRole('listitem', { name: 'Filament 1, PLA' })).toBeInTheDocument();
    expect(within(a).getByRole('listitem', { name: 'Filament 2, PETG' })).toBeInTheDocument();
    expect(within(a).getByRole('img')).toHaveAttribute('src', '/api/files/f1/thumbnail?plate=1');
    expect(a).not.toHaveTextContent(/plates/);

    const b = await card('organizer.gcode.3mf');
    expect(b).toHaveTextContent('Unknown printer');
    expect(b).toHaveTextContent('2 plates');
    // Both plates together: 3723 s + 1200 s, 24.6 g + 10 g.
    expect(b).toHaveTextContent('1 h 22 min');
    expect(b).toHaveTextContent('34.6 g');
    expect(within(b).queryByRole('img')).not.toBeInTheDocument();
  });

  it('shows the empty state', async () => {
    renderFiles([]);
    expect(await screen.findByRole('heading', { name: 'No files yet.' })).toBeInTheDocument();
    expect(screen.getByText('Upload a .gcode or .gcode.3mf sliced in Bambu Studio or OrcaSlicer.')).toBeInTheDocument();
  });

  it('shows the error state with a retry', async () => {
    mockApi({ ...signedIn(false), 'GET /api/files': () => ({ status: 500, body: { error: 'Database is locked' } }) });
    renderApp('/files');
    expect(await screen.findByRole('alert')).toHaveTextContent('Database is locked');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('upload shows progress and then the new card', async () => {
    const { setList } = renderFiles([]);
    await screen.findByRole('heading', { name: 'No files yet.' });
    const file = new File(['G28\n'], 'part.gcode');
    await pick('Upload files', file);

    const xhr = FakeXhr.latest();
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe('/api/files');
    expect((xhr.body as FormData).get('file')).toBe(file);

    act(() => xhr.progress(42, 100));
    const up = await card('part.gcode');
    const bar = within(up).getByRole('progressbar', { name: 'Uploading part.gcode' });
    expect(bar).toHaveAttribute('aria-valuenow', '42');
    expect(up).toHaveTextContent('42%');
    expect(within(up).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

    const created = fileSummary('f9', 'part.gcode');
    setList([created]);
    act(() => xhr.respond(201, created));
    const done = await screen.findByRole('button', { name: 'Print…' });
    expect(within(await card('part.gcode')).queryByRole('progressbar')).not.toBeInTheDocument();
    expect(done).toBeInTheDocument();
    expect(openStartPrint).not.toHaveBeenCalled();
  });

  it('several uploads run at once, each with its own card', async () => {
    renderFiles([]);
    await screen.findByRole('heading', { name: 'No files yet.' });
    await pick('Upload files', new File(['a'], 'a.gcode'), new File(['b'], 'b.gcode'));
    expect(FakeXhr.instances).toHaveLength(2);
    act(() => FakeXhr.instances[0]!.progress(10, 100));
    act(() => FakeXhr.instances[1]!.progress(70, 100));
    expect(within(await card('a.gcode')).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '10');
    expect(within(await card('b.gcode')).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '70');
  });

  it('a 400 from the upload shows the server\'s message on the card', async () => {
    renderFiles([]);
    await screen.findByRole('heading', { name: 'No files yet.' });
    await pick('Upload files', new File(['x'], 'model.stl'));
    act(() => FakeXhr.latest().respond(400, { error: 'Upload a sliced file: .gcode or .gcode.3mf' }));
    const up = await card('model.stl');
    expect(within(up).getByRole('alert')).toHaveTextContent('Upload a sliced file: .gcode or .gcode.3mf');
    await userEvent.setup().click(within(up).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('article', { name: 'model.stl' })).not.toBeInTheDocument();
  });

  it('a lost connection during the upload says so on the card', async () => {
    renderFiles([]);
    await screen.findByRole('heading', { name: 'No files yet.' });
    await pick('Upload files', new File(['x'], 'part.gcode'));
    act(() => FakeXhr.latest().fail());
    expect(within(await card('part.gcode')).getByRole('alert')).toHaveTextContent(/can’t reach the printhub server/i);
  });

  it('a successful upload refetches the files list', async () => {
    const { calls } = renderFiles([]);
    await screen.findByRole('heading', { name: 'No files yet.' });
    const gets = () => calls.filter((c) => c.method === 'GET' && c.path === '/api/files').length;
    const before = gets();
    await pick('Upload files', new File(['G28\n'], 'part.gcode'));
    act(() => FakeXhr.latest().respond(201, fileSummary('f9', 'part.gcode')));
    await vi.waitFor(() => expect(gets()).toBe(before + 1));
  });

  it('logging out aborts uploads still in flight', async () => {
    mockApi({
      ...signedIn(false),
      ...canPrint,
      'GET /api/files': () => ({ status: 200, body: [] }),
      'POST /api/auth/logout': () => ({ status: 204 }),
    });
    const { router } = renderApp('/files');
    await screen.findByRole('heading', { name: 'No files yet.' });
    await pick('Upload files', new File(['x'], 'part.gcode'));
    const xhr = FakeXhr.latest();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /account menu/i }));
    await user.click(await screen.findByText('Log out'));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(xhr.aborted).toBe(true);
  });

  it('cancel aborts the upload and removes its card', async () => {
    renderFiles([]);
    await screen.findByRole('heading', { name: 'No files yet.' });
    await pick('Upload files', new File(['x'], 'part.gcode'));
    const up = await card('part.gcode');
    await userEvent.setup().click(within(up).getByRole('button', { name: 'Cancel' }));
    expect(FakeXhr.latest().aborted).toBe(true);
    expect(screen.queryByRole('article', { name: 'part.gcode' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'No files yet.' })).toBeInTheDocument();
  });

  it('dropping files anywhere on the page uploads them, with a drop target while dragging', async () => {
    renderFiles([benchy]);
    await card('benchy.gcode.3mf');
    const file = new File(['G28\n'], 'dropped.gcode');
    fireEvent.dragEnter(document.body, { dataTransfer: { types: ['Files'], files: [] } });
    expect(screen.getByText('Drop to upload')).toBeInTheDocument();
    fireEvent.drop(document.body, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(screen.queryByText('Drop to upload')).not.toBeInTheDocument();
    expect((FakeXhr.latest().body as FormData).get('file')).toBe(file);
    expect(await card('dropped.gcode')).toBeInTheDocument();
  });

  describe('the drop target does not get stuck', () => {
    async function dragging() {
      renderFiles([benchy]);
      await card('benchy.gcode.3mf');
      fireEvent.dragEnter(document.body, { dataTransfer: { types: ['Files'], files: [] } });
      expect(screen.getByText('Drop to upload')).toBeInTheDocument();
    }
    it('clears on dragend', async () => {
      await dragging();
      fireEvent.dragEnd(document.body, { dataTransfer: { types: ['Files'], files: [] } });
      expect(screen.queryByText('Drop to upload')).not.toBeInTheDocument();
    });
    it('clears on a drop that carries no files', async () => {
      await dragging();
      fireEvent.drop(document.body, { dataTransfer: { types: ['text/plain'], files: [] } });
      expect(screen.queryByText('Drop to upload')).not.toBeInTheDocument();
      expect(FakeXhr.instances).toHaveLength(0);
    });
    it('clears when the window loses focus', async () => {
      await dragging();
      fireEvent.blur(window);
      expect(screen.queryByText('Drop to upload')).not.toBeInTheDocument();
    });
  });

  it('delete asks for confirmation and removes the card', async () => {
    const { calls, setList } = renderFiles([benchy, plates], {
      'DELETE /api/files/f1': () => {
        setList([plates]);
        return { status: 204 };
      },
    });
    const user = userEvent.setup();
    await user.click(within(await card('benchy.gcode.3mf')).getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete benchy.gcode.3mf?' });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Delete file' }));
    await vi.waitFor(() => expect(screen.queryByRole('article', { name: 'benchy.gcode.3mf' })).not.toBeInTheDocument());
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/files/f1')).toBe(true);
    // ...and the list is fetched again after the delete.
    const del = calls.findIndex((c) => c.method === 'DELETE');
    await vi.waitFor(() => expect(calls.slice(del).some((c) => c.method === 'GET' && c.path === '/api/files')).toBe(true));
    expect(screen.getByRole('article', { name: 'organizer.gcode.3mf' })).toBeInTheDocument();
  });

  it('a refused delete shows the server\'s message on the card', async () => {
    renderFiles([benchy], {
      'DELETE /api/files/f1': () => ({ status: 409, body: { error: "This file is being sent to a printer. Try again when it's done" } }),
    });
    const user = userEvent.setup();
    const a = await card('benchy.gcode.3mf');
    await user.click(within(a).getByRole('button', { name: 'Delete' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete file' }));
    expect(await within(a).findByRole('alert')).toHaveTextContent("This file is being sent to a printer. Try again when it's done");
  });

  it('"Print…" opens the start-print dialog for that file', async () => {
    renderFiles([benchy]);
    await userEvent.setup().click(within(await card('benchy.gcode.3mf')).getByRole('button', { name: 'Print…' }));
    expect(openStartPrint).toHaveBeenCalledWith('f1');
  });

  it('formatDuration', () => {
    expect(formatDuration(3723)).toBe('1 h 2 min');
    expect(formatDuration(2700)).toBe('45 min');
    expect(formatDuration(7200)).toBe('2 h');
    expect(formatDuration(20)).toBe('<1 min');
    expect(formatDuration(null)).toBe('—');
  });
});

describe('uploadFile', () => {
  const file = () => new File(['G28\n'], 'part.gcode');
  async function rejection(p: Promise<unknown>): Promise<ApiError> {
    const err = await p.then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    return err as ApiError;
  }

  it.each([
    ['null', 'null'],
    ['a string', '"ok"'],
    ['an HTML page', '<html>proxy says hi</html>'],
    ['an object without an id', '{"name":"part.gcode"}'],
  ])('a 2xx answer with %s is not a file', async (_, text) => {
    const p = uploadFile(file(), () => {});
    FakeXhr.latest().respondRaw(201, text);
    const err = await rejection(p);
    expect(err.message).toBe('Something went wrong on the server. Try again in a moment.');
    expect(err.status).toBe(201);
  });

  it('a non-JSON error body falls back to the generic copy', async () => {
    const p1 = uploadFile(file(), () => {});
    FakeXhr.latest().respondRaw(502, '<html>Bad gateway</html>');
    expect((await rejection(p1)).message).toBe('Something went wrong on the server. Try again in a moment.');

    const p2 = uploadFile(file(), () => {});
    FakeXhr.latest().respondRaw(404, 'Not here');
    expect((await rejection(p2)).message).toBe('Request failed (404)');
  });

  it('reports progress only when the whole percent changes', () => {
    const onProgress = vi.fn();
    void uploadFile(file(), onProgress).catch(() => {});
    const xhr = FakeXhr.latest();
    xhr.progress(10, 1000);
    xhr.progress(15, 1000);
    xhr.progress(19, 1000);
    xhr.progress(20, 1000);
    expect(onProgress.mock.calls).toEqual([[1], [2]]);
    xhr.abort();
  });
});

describe('without print on any printer', () => {
  it('there is no Upload & print, no Upload files and no drop target; my files are still listed and can be deleted', async () => {
    renderFiles([benchy], { 'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'H2C', 'viewer')] }) });
    const a = await card('benchy.gcode.3mf');
    await screen.findByRole('heading', { name: 'Files' });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByLabelText('Upload files', { selector: 'input' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upload & print' })).not.toBeInTheDocument();
    fireEvent.dragEnter(document.body, { dataTransfer: { types: ['Files'], files: [] } });
    expect(screen.queryByText('Drop to upload')).not.toBeInTheDocument();
    expect(within(a).getByRole('button', { name: /delete/i })).toBeInTheDocument();
  });

  it('the empty state says why there is nothing to upload with', async () => {
    renderFiles([], { 'GET /api/printers': () => ({ status: 200, body: [] }) });
    expect(await screen.findByText('You need permission to print on at least one printer to upload files.')).toBeInTheDocument();
  });
});

describe('"Upload & print" in the top bar', () => {
  it('uploads the picked file, then opens the start-print dialog for it', async () => {
    renderFiles([]);
    await screen.findByRole('heading', { name: 'No files yet.' });
    await pick('Upload & print', new File(['G28\n'], 'part.gcode'));
    act(() => FakeXhr.latest().respond(201, fileSummary('f9', 'part.gcode')));
    await vi.waitFor(() => expect(openStartPrint).toHaveBeenCalledWith('f9', undefined));
  });

  it('on a printer\'s page, shows progress off the Files page and preselects that printer', async () => {
    renderFiles([], {}, '/printers/p1');
    await screen.findByRole('button', { name: 'Upload & print' });
    await pick('Upload & print', new File(['G28\n'], 'part.gcode'));
    act(() => FakeXhr.latest().progress(30, 100));
    expect(await screen.findByRole('progressbar', { name: 'Uploading part.gcode' })).toHaveAttribute('aria-valuenow', '30');
    act(() => FakeXhr.latest().respond(201, fileSummary('f9', 'part.gcode')));
    await vi.waitFor(() => expect(openStartPrint).toHaveBeenCalledWith('f9', 'p1'));
    expect(screen.queryByRole('progressbar', { name: 'Uploading part.gcode' })).not.toBeInTheDocument();
  });

  it('a failed upload from the top bar shows the server\'s message and does not open the dialog', async () => {
    renderFiles([], {}, '/printers');
    await screen.findByRole('button', { name: 'Upload & print' });
    await pick('Upload & print', new File(['x'], 'big.gcode'));
    act(() => FakeXhr.latest().respond(413, { error: 'Files can be at most 1024 MB' }));
    expect(await screen.findByText('Files can be at most 1024 MB')).toBeInTheDocument();
    expect(openStartPrint).not.toHaveBeenCalled();
  });
});

describe('Files page: everyone’s uploads', () => {
  const at = (day: number) => Date.UTC(2026, 11, day);
  const mine = fileSummary('m1', 'benchy.gcode.3mf', { createdAt: at(1), mine: true, canDelete: true, owner: { id: 'u1', username: 'robin' }, printCount: 1, lastPrintedAt: at(2) });
  const theirs = fileSummary('t1', 'Gear 10.gcode', { createdAt: at(5), sizeBytes: 9_000_000, mine: false, canDelete: false, owner: { id: 'u2', username: 'sam' }, printCount: 4, lastPrintedAt: at(6) });
  const other = fileSummary('t2', 'gear 2.gcode', { createdAt: at(3), mine: false, canDelete: false, owner: { id: 'u2', username: 'sam' }, printCount: 0, lastPrintedAt: null });
  const names = () => screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'));

  it('shows who uploaded a file and how often it was printed; someone else’s can be printed but not deleted', async () => {
    renderFiles([theirs, mine, other]);
    const a = await card('Gear 10.gcode');
    expect(a).toHaveTextContent('sam');
    expect(a).toHaveTextContent('Printed 4 times');
    expect(within(a).queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    await userEvent.click(within(a).getByRole('button', { name: 'Print…' }));
    expect(openStartPrint).toHaveBeenCalledWith('t1');
    const b = await card('benchy.gcode.3mf');
    expect(b).toHaveTextContent('Printed once');
    expect(b).not.toHaveTextContent('robin');
    expect(within(b).getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(await card('gear 2.gcode')).not.toHaveTextContent('Printed');
  });

  it('searches by name or person, narrows to mine, and sorts', async () => {
    renderFiles([theirs, other, mine]);
    await card('Gear 10.gcode');
    const user = userEvent.setup();
    expect(names()).toEqual(['Gear 10.gcode', 'gear 2.gcode', 'benchy.gcode.3mf']);
    expect(screen.getByText('3 files')).toBeInTheDocument();

    await user.selectOptions(screen.getByRole('combobox', { name: 'Sort by' }), 'Name');
    expect(names()).toEqual(['benchy.gcode.3mf', 'gear 2.gcode', 'Gear 10.gcode']);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Sort by' }), 'Most printed');
    expect(names()).toEqual(['Gear 10.gcode', 'benchy.gcode.3mf', 'gear 2.gcode']);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Sort by' }), 'Largest first');
    expect(names()[0]).toBe('Gear 10.gcode');

    await user.type(screen.getByRole('searchbox', { name: 'Search files' }), 'gear sam');
    expect(names()).toEqual(['Gear 10.gcode', 'gear 2.gcode']);
    expect(screen.getByText('2 of 3 files')).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Mine' }));
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
    expect(screen.getByText('Nothing matches.')).toBeInTheDocument();
    await user.clear(screen.getByRole('searchbox', { name: 'Search files' }));
    expect(names()).toEqual(['benchy.gcode.3mf']);
  });

  it('says how much room the uploads take, each person’s share, and what is free', async () => {
    renderFiles([theirs, mine], {
      'GET /api/files/storage': () => ({
        status: 200,
        body: {
          files: { bytes: 3 * 1024 ** 3, count: 48 },
          timelapses: { bytes: 512 * 1024 ** 2, count: 9 },
          byUser: [
            { userId: 'u2', username: 'sam', bytes: 2 * 1024 ** 3, count: 30 },
            { userId: 'u1', username: 'robin', bytes: 1024 ** 3, count: 18 },
          ],
          disk: { freeBytes: 310 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 },
        },
      }),
    });
    const strip = await screen.findByRole('region', { name: 'Storage' });
    expect(strip).toHaveTextContent('3.00 GB in 48 files');
    expect(strip).toHaveTextContent('Timelapses take another 512 MB · 310 GB free on the server');
    const key = within(strip).getAllByRole('listitem').map((li) => li.textContent);
    expect(key).toEqual(['sam2.00 GB · 30 files', 'robin1.00 GB · 18 files']);
  });

  it('renames my file from its card, keeping what kind of file it is; someone else’s has no Rename', async () => {
    const { calls } = renderFiles([mine, theirs], {
      'PATCH /api/files/m1': () => ({ status: 200, body: { ...mine, name: 'Desk hook.gcode.3mf' } }),
    });
    const user = userEvent.setup();
    expect(within(await card('Gear 10.gcode')).queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument();
    await user.click(within(await card('benchy.gcode.3mf')).getByRole('button', { name: 'Rename' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename file' });
    const field = within(dialog).getByRole('textbox', { name: 'Name' });
    expect(field).toHaveValue('benchy');
    expect(dialog).toHaveTextContent('Stays a .gcode.3mf file.');
    await user.clear(field);
    expect(within(dialog).getByRole('button', { name: 'Rename' })).toBeDisabled();
    await user.type(field, 'Desk hook{Enter}');
    expect(await card('Desk hook.gcode.3mf')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Rename file' })).not.toBeInTheDocument();
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ name: 'Desk hook' });
  });
});
