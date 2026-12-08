import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { CameraThumb } from '../src/components/CameraThumb';
import { CameraView } from '../src/components/CameraView';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';
import { FakeWebSocket } from './fake-ws';
import { snapshot, summary } from './fixtures';

/* ---------- IntersectionObserver: jsdom has none ---------- */

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(el: Element) {
    this.targets.add(el);
  }
  unobserve(el: Element) {
    this.targets.delete(el);
  }
  disconnect() {
    this.targets.clear();
  }
  takeRecords() {
    return [];
  }
}

/** Tell every observer watching `el` whether it is on screen. */
function intersect(el: Element, isIntersecting: boolean) {
  for (const io of FakeIntersectionObserver.instances) {
    if (!io.targets.has(el)) continue;
    act(() => io.callback([{ target: el, isIntersecting } as unknown as IntersectionObserverEntry], io as never));
  }
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

beforeEach(() => {
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // back to visible for the next test
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});

const CHAMBER = [{ id: 'chamber', label: 'Chamber' }];
const withCameras = (s: PrinterSnapshot, cameras = CHAMBER): PrinterSnapshot => ({
  ...s,
  capabilities: { ...s.capabilities, cameras },
});

/* ---------- CameraThumb ---------- */

/** The hub's answer to `?latest=1`: a kept frame taken at `at`, or 503 when it has none and the camera is down. */
function stubLatest(at: number | null) {
  const fetch = vi.fn(async () =>
    at === null
      ? new Response(JSON.stringify({ error: 'Camera unavailable' }), { status: 503 })
      : new Response(new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' }), { status: 200, headers: { 'x-frame-at': String(at) } }),
  );
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:kept', revokeObjectURL: vi.fn() }));
  return fetch;
}

/** Lets the `?latest=1` request settle. */
const settle = () => act(async () => {});
const fresh = (c: HTMLElement) => c.querySelector<HTMLImageElement>('img[src*="?t="]');

describe('CameraThumb', () => {
  it('asks for the kept frame first; with none, loads a fresh one', async () => {
    const fetch = stubLatest(null);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    expect(fetch).toHaveBeenCalledWith('/api/printers/p1/cameras/chamber/frame.jpeg?latest=1', expect.anything());
    await settle();
    expect(fresh(container)!.getAttribute('src')).toMatch(/^\/api\/printers\/p1\/cameras\/chamber\/frame\.jpeg\?t=\d+$/);
    fireEvent.load(fresh(container)!);
    expect(fresh(container)).toBeVisible();
  });

  it('shows a kept frame at once, with its age, until the fresh one has loaded', async () => {
    stubLatest(Date.now() - 5 * 60_000);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" alt="H2C" />);
    await settle();
    expect(screen.getByRole('img', { name: 'H2C' })).toHaveAttribute('src', 'blob:kept');
    expect(screen.getByText('5 min ago')).toBeInTheDocument();
    expect(fresh(container)).not.toBeVisible();
    fireEvent.load(fresh(container)!);
    expect(screen.getByRole('img', { name: 'H2C' })).toBe(fresh(container));
    expect(screen.queryByText('5 min ago')).not.toBeInTheDocument();
  });

  it('a kept frame from the last few seconds stands in for the first fresh one', async () => {
    stubLatest(Date.now() - 2_000);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    await settle();
    expect(container.querySelector('img')).toHaveAttribute('src', 'blob:kept');
    expect(fresh(container)).toBeNull();
    expect(container.querySelector('.cam-age')).toBeNull();
  });

  it('refreshes every 10 s only while on screen', async () => {
    vi.useFakeTimers();
    stubLatest(null);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    await settle();
    const src = () => fresh(container)!.getAttribute('src');
    const first = src();

    // not intersecting (the observer has not reported yet): no refresh
    act(() => vi.advanceTimersByTime(25_000));
    expect(src()).toBe(first);

    intersect(container.querySelector('.cam')!, true);
    act(() => vi.advanceTimersByTime(9_000));
    expect(src()).toBe(first);
    act(() => vi.advanceTimersByTime(1_000));
    const second = src();
    expect(second).not.toBe(first);
    expect(second).toContain('/api/printers/p1/cameras/chamber/frame.jpeg?t=');

    // scrolled away again: no more refreshes
    intersect(container.querySelector('.cam')!, false);
    act(() => vi.advanceTimersByTime(30_000));
    expect(src()).toBe(second);
  });

  it('does not refresh while the tab is hidden', async () => {
    vi.useFakeTimers();
    stubLatest(null);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    await settle();
    const src = () => fresh(container)!.getAttribute('src');
    intersect(container.querySelector('.cam')!, true);
    setHidden(true);
    const first = src();
    act(() => vi.advanceTimersByTime(30_000));
    expect(src()).toBe(first);
    setHidden(false);
    act(() => vi.advanceTimersByTime(10_000));
    expect(src()).not.toBe(first);
  });

  it('shows the neutral no-camera tile instead of a broken image', async () => {
    stubLatest(null);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    await settle();
    fireEvent.error(fresh(container)!);
    expect(fresh(container)).not.toBeVisible();
    expect(screen.getByText('No camera')).toBeInTheDocument();
    // a later frame that loads brings the picture back
    fireEvent.load(fresh(container)!);
    expect(fresh(container)).toBeVisible();
    expect(screen.queryByText('No camera')).not.toBeInTheDocument();
  });

  it('keeps showing the kept frame when the fresh one fails', async () => {
    stubLatest(Date.now() - 3 * 3_600_000);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    await settle();
    fireEvent.error(fresh(container)!);
    expect(container.querySelector('img')).toHaveAttribute('src', 'blob:kept');
    expect(screen.getByText('3 h ago')).toBeInTheDocument();
    expect(screen.queryByText('No camera')).not.toBeInTheDocument();
  });
});

/* ---------- CameraView ---------- */

describe('CameraView', () => {
  const camSocket = () => FakeWebSocket.find('/cameras/')!;

  it('opens go2rtc’s player on the hub’s camera socket, same origin', async () => {
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    expect(camSocket().url).toBe(`ws://${location.host}/api/printers/p1/cameras/chamber/ws`);
    expect(document.querySelector('video-rtc')).not.toBeNull();
  });

  it('shows a skeleton with the label while connecting, then the picture once frames arrive (MJPEG)', async () => {
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    expect(screen.getByText('Chamber')).toBeInTheDocument();
    expect(screen.getByLabelText('Connecting to Chamber')).toBeInTheDocument();
    act(() => camSocket().open());
    // jsdom has no MediaSource, so the player asks for MJPEG straight away
    expect(camSocket().sent.map((m) => JSON.parse(m))).toContainEqual({ type: 'mjpeg' });
    act(() => camSocket().binary());
    await vi.waitFor(() => expect(screen.queryByLabelText('Connecting to Chamber')).not.toBeInTheDocument());
    expect(document.querySelector('video-rtc video')!.getAttribute('poster')).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('falls back from MSE to MJPEG when the hub reports an error (MJPEG sources)', async () => {
    // Pretend MSE exists; the hub replaces go2rtc's error text, so any error during MSE means "try MJPEG".
    class FakeMediaSource extends EventTarget {
      readyState = 'closed';
      static isTypeSupported = () => true;
    }
    vi.stubGlobal('MediaSource', FakeMediaSource);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    act(() => camSocket().open());
    expect(camSocket().sent.map((m) => JSON.parse(m))).not.toContainEqual({ type: 'mjpeg' });
    act(() => camSocket().message({ type: 'error', value: 'Camera unavailable' }));
    expect(camSocket().sent.map((m) => JSON.parse(m))).toContainEqual({ type: 'mjpeg' });
    act(() => camSocket().binary());
    await vi.waitFor(() => expect(screen.queryByLabelText('Connecting to Chamber')).not.toBeInTheDocument());
  });

  it('says "Camera unavailable" with Retry when the socket fails, and Retry reconnects', async () => {
    const { calls } = mockApi({
      'GET /api/printers/p1/cameras/chamber/frame.jpeg': () => ({ status: 503, body: { error: 'Camera unavailable' } }),
    });
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    const first = camSocket();
    act(() => first.serverClose(1011));
    expect(await screen.findByText('Camera unavailable')).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/printers/p1/cameras/chamber/frame.jpeg')).toBe(true);
    // no automatic reconnect behind the message
    expect(FakeWebSocket.instances.filter((w) => w.url.includes('/cameras/'))).toHaveLength(1);

    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    await vi.waitFor(() => expect(camSocket()).not.toBe(first));
    expect(screen.getByLabelText('Connecting to Chamber')).toBeInTheDocument();
  });

  it('retries once on its own when the socket closed but the camera still answers (e.g. a hub restart)', async () => {
    mockApi({ 'GET /api/printers/p1/cameras/chamber/frame.jpeg': () => ({ status: 200, body: {} }) });
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    const first = camSocket();
    act(() => first.open());
    act(() => first.binary());
    act(() => first.serverClose(1006));
    expect(await screen.findByText('Camera unavailable')).toBeInTheDocument();
    // one automatic retry a few seconds later
    await vi.waitFor(() => expect(camSocket()).not.toBe(first), { timeout: 5_000 });
    const second = camSocket();
    // that retry fails too: the message stays, with no further automatic retries
    act(() => second.serverClose(1006));
    expect(await screen.findByText('Camera unavailable')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 3_500));
    expect(camSocket()).toBe(second);
  }, 15_000);

  it('says the relay is not set up when the hub answers 503 "Camera relay is not configured"', async () => {
    mockApi({
      'GET /api/printers/p1/cameras/chamber/frame.jpeg': () => ({ status: 503, body: { error: 'Camera relay is not configured' } }),
    });
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    // a rejected upgrade: the browser only sees the socket close, never the 503
    act(() => camSocket().serverClose(1006));
    expect(await screen.findByText('Camera relay isn’t set up. See the deploy guide.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('closes the stream on unmount', async () => {
    const { unmount } = render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    act(() => camSocket().open());
    unmount();
    expect(camSocket().readyState).toBe(FakeWebSocket.CLOSED);
  });

  it('stops while the tab is hidden and reconnects when it is visible again', async () => {
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    const first = camSocket();
    act(() => first.open());
    act(() => first.binary());
    setHidden(true);
    expect(first.readyState).toBe(FakeWebSocket.CLOSED);
    expect(screen.queryByText('Camera unavailable')).not.toBeInTheDocument();
    setHidden(false);
    await vi.waitFor(() => expect(camSocket()).not.toBe(first));
    expect(camSocket().readyState).toBe(FakeWebSocket.CONNECTING);
  });
});

/* ---------- fleet page ---------- */

async function renderFleet(summaries: PrinterSummary[], snaps: PrinterSnapshot[], extra: ApiMock = {}) {
  const api = mockApi({ ...signedIn(false), 'GET /api/printers': () => ({ status: 200, body: summaries }), ...extra });
  const utils = renderApp('/printers');
  await vi.waitFor(() => expect(FakeWebSocket.find('/api/live')).toBeDefined());
  const ws = FakeWebSocket.find('/api/live')!;
  act(() => {
    ws.open();
    for (const s of snaps) ws.message({ type: 'snapshot', snapshot: s });
  });
  return { ...api, ...utils, ws };
}

describe('Fleet page cameras', () => {
  it('shows the first camera as a thumbnail in each row', async () => {
    await renderFleet(
      [summary('p1', 'Creator 5 Pro')],
      [withCameras(snapshot('p1'), [...CHAMBER, { id: 'nozzle', label: 'Nozzle' }])],
    );
    const row = await screen.findByRole('article', { name: 'Creator 5 Pro' });
    await vi.waitFor(() => expect(row.querySelector('img')).not.toBeNull());
    expect(row.querySelector('img')!.getAttribute('src')).toContain('/api/printers/p1/cameras/chamber/frame.jpeg');
  });

  it('shows no thumbnail image for a printer without cameras', async () => {
    await renderFleet([summary('p1', 'Creator 5 Pro')], [snapshot('p1')]);
    const row = await screen.findByRole('article', { name: 'Creator 5 Pro' });
    expect(row.querySelector('img')).toBeNull();
    expect(within(row).getByText('No camera')).toBeInTheDocument();
  });

  it('links every printer name to its page', async () => {
    await renderFleet(
      [summary('c5', 'Creator 5 Pro'), summary('p2s', 'Bambu P2S')],
      [snapshot('c5'), snapshot('p2s', { state: 'paused', job: { progressPct: 41 } })],
    );
    await screen.findByRole('article', { name: 'Creator 5 Pro' });
    expect(screen.getByRole('link', { name: 'Creator 5 Pro' })).toHaveAttribute('href', '/printers/c5');
    expect(screen.getByRole('link', { name: 'Bambu P2S' })).toHaveAttribute('href', '/printers/p2s');
  });

  it('switches to cards, remembers it, and cards link and show the camera too', async () => {
    const { unmount } = await renderFleet([summary('c5', 'Creator 5 Pro')], [withCameras(snapshot('c5'))]);
    await screen.findByRole('article', { name: 'Creator 5 Pro' });
    const user = userEvent.setup();
    expect(screen.getByRole('radio', { name: 'List' })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('radio', { name: 'Cards' }));
    expect(localStorage.getItem('printhub.fleetView')).toBe('cards');
    const card = await screen.findByRole('article', { name: 'Creator 5 Pro' });
    expect(card).toHaveClass('pcard');
    expect(within(card).getByRole('link', { name: 'Creator 5 Pro' })).toHaveAttribute('href', '/printers/c5');
    expect(card.querySelector('img')!.getAttribute('src')).toContain('/api/printers/c5/cameras/chamber/frame.jpeg');

    unmount();
    FakeWebSocket.reset();
    await renderFleet([summary('c5', 'Creator 5 Pro')], [withCameras(snapshot('c5'))]);
    expect(await screen.findByRole('radio', { name: 'Cards' })).toHaveAttribute('aria-checked', 'true');
    expect(await screen.findByRole('article', { name: 'Creator 5 Pro' })).toHaveClass('pcard');
  });

  it('shows the live camera on the attention card', async () => {
    await renderFleet(
      [summary('p2s', 'Bambu P2S')],
      [withCameras(snapshot('p2s', { state: 'paused', job: { progressPct: 41 } }))],
    );
    const card = await screen.findByRole('article', { name: 'Bambu P2S' });
    await vi.waitFor(() => expect(card.querySelector('video-rtc')).not.toBeNull());
    expect(FakeWebSocket.find('/cameras/')!.url).toBe(`ws://${location.host}/api/printers/p2s/cameras/chamber/ws`);
  });

  const agentOffline = (id: string): PrinterSnapshot =>
    snapshot(id, {
      state: 'offline',
      job: null,
      error: {
        code: 'AGENT_OFFLINE',
        message: 'Garage PC agent is not connected',
        action: 'Check that the Printhub agent is running on that PC',
      },
    });
  const onAgent = (s: PrinterSummary): PrinterSummary => ({ ...s, agent: { id: 'a1', name: 'Garage PC' } });

  it('says which agent is not connected, with the fix for people who can act', async () => {
    await renderFleet([onAgent(summary('v', 'Voron 2.4', 'owner'))], [agentOffline('v')]);
    const row = await screen.findByRole('article', { name: 'Voron 2.4' });
    await vi.waitFor(() => expect(within(row).getByText('Garage PC agent is not connected')).toBeInTheDocument());
    expect(within(row).getByText(/Check that the Printhub agent is running on that PC/)).toBeInTheDocument();
  });

  it('gives viewers the agent message without fix actions', async () => {
    await renderFleet([onAgent(summary('v', 'Voron 2.4', 'viewer'))], [agentOffline('v')]);
    const row = await screen.findByRole('article', { name: 'Voron 2.4' });
    await vi.waitFor(() => expect(within(row).getByText('Garage PC agent is not connected')).toBeInTheDocument());
    expect(within(row).queryByText(/Check that the Printhub agent/)).not.toBeInTheDocument();
  });

  it('shows the agent message in cards too', async () => {
    localStorage.setItem('printhub.fleetView', 'cards');
    await renderFleet([onAgent(summary('v', 'Voron 2.4', 'viewer'))], [agentOffline('v')]);
    const card = await screen.findByRole('article', { name: 'Voron 2.4' });
    await vi.waitFor(() => expect(within(card).getByText('Garage PC agent is not connected')).toBeInTheDocument());
  });
});
