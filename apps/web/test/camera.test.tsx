import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { CameraThumb } from '../src/components/CameraThumb';
import { CameraView } from '../src/components/CameraView';
import { forgetFrames } from '../src/lib/frames';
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
  forgetFrames();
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

type Answer = number | null | Promise<number | null>;

/**
 * The hub's frame endpoint. `kept` answers `?latest=1` and `fresh` answers `?t=`: a time means a frame taken
 * then, null a 503. Each frame gets its own object URL: blob:1, blob:2, ...
 */
function stubFrames(kept: Answer, fresh: Answer = null) {
  let n = 0;
  const fetch = vi.fn(async (url: string) => {
    const at = await (url.includes('latest=1') ? kept : fresh);
    return at === null
      ? new Response(JSON.stringify({ error: 'Camera unavailable' }), { status: 503 })
      : new Response(new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' }), { status: 200, headers: { 'x-frame-at': String(at) } });
  });
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => `blob:${++n}`, revokeObjectURL: vi.fn() }));
  const asked = (what: 'latest=1' | '?t=') => fetch.mock.calls.filter(([url]) => url.includes(what)).length;
  return { fetch, asked };
}

/** Lets requests in flight settle. */
const settle = () => act(async () => {});
const onScreen = (c: HTMLElement) => intersect(c.querySelector('.cam')!, true);

describe('CameraThumb', () => {
  it('asks for the kept frame at once, and for a fresh one when it comes on screen', async () => {
    const { fetch, asked } = stubFrames(null, Date.now());
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" alt="H2C" />);
    expect(fetch).toHaveBeenCalledWith('/api/printers/p1/cameras/chamber/frame.jpeg?latest=1', expect.anything());
    await settle();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.cam')).toHaveClass('cam-wait');
    expect(asked('?t=')).toBe(0);
    onScreen(container);
    await settle();
    expect(fetch.mock.calls.at(-1)![0]).toMatch(/^\/api\/printers\/p1\/cameras\/chamber\/frame\.jpeg\?t=\d+$/);
    expect(screen.getByRole('img', { name: 'H2C' })).toHaveAttribute('src', 'blob:1');
    expect(container.querySelector('.cam')).not.toHaveClass('cam-wait');
  });

  it('shows a kept frame at once, with its age, and keeps it up until the fresh one is ready', async () => {
    let arrive!: (at: number) => void;
    stubFrames(Date.now() - 5 * 60_000, new Promise<number>((r) => (arrive = r)));
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" alt="H2C" />);
    await settle();
    onScreen(container);
    await settle();
    // the fresh frame is still on its way: the kept one stays, there is never an empty picture
    expect(screen.getByRole('img', { name: 'H2C' })).toHaveAttribute('src', 'blob:1');
    expect(screen.getByText('5 min ago')).toBeInTheDocument();
    arrive(Date.now());
    await settle();
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(screen.getByRole('img', { name: 'H2C' })).toHaveAttribute('src', 'blob:2');
    expect(screen.queryByText('5 min ago')).not.toBeInTheDocument();
  });

  it('paints from this tab’s own cache when the camera is shown again, without asking for the kept frame', async () => {
    const first = stubFrames(Date.now() - 2_000);
    const one = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    await settle();
    expect(first.asked('latest=1')).toBe(1);
    one.unmount();
    const two = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    expect(two.container.querySelector('img')).toHaveAttribute('src', 'blob:1');
    await settle();
    expect(first.asked('latest=1')).toBe(1);
  });

  it('refreshes every 10 s only while on screen', async () => {
    vi.useFakeTimers();
    const { asked } = stubFrames(null, 1);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    await settle();

    // not intersecting (the observer has not reported yet): no refresh
    await act(async () => vi.advanceTimersByTime(25_000));
    expect(asked('?t=')).toBe(0);

    onScreen(container);
    await settle();
    expect(asked('?t=')).toBe(1);
    await act(async () => vi.advanceTimersByTime(9_000));
    expect(asked('?t=')).toBe(1);
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(asked('?t=')).toBe(2);

    // scrolled away again: no more refreshes
    intersect(container.querySelector('.cam')!, false);
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(asked('?t=')).toBe(2);
  });

  it('does not refresh while the tab is hidden', async () => {
    vi.useFakeTimers();
    const { asked } = stubFrames(null, 1);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    onScreen(container);
    await settle();
    setHidden(true);
    const before = asked('?t=');
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(asked('?t=')).toBe(before);
    setHidden(false);
    await settle();
    expect(asked('?t=')).toBe(before + 1);
  });

  it('shows the neutral no-camera tile instead of a broken image when there is no frame at all', async () => {
    stubFrames(null, null);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    onScreen(container);
    await settle();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('No camera')).toBeInTheDocument();
  });

  it('keeps showing the kept frame when the fresh one fails', async () => {
    stubFrames(Date.now() - 3 * 3_600_000, null);
    const { container } = render(<CameraThumb printerId="p1" cameraId="chamber" />);
    await settle();
    onScreen(container);
    await settle();
    expect(container.querySelector('img')).toHaveAttribute('src', 'blob:1');
    expect(screen.getByText('3 h ago')).toBeInTheDocument();
    expect(screen.queryByText('No camera')).not.toBeInTheDocument();
  });
});

/* ---------- CameraView ---------- */

describe('CameraView', () => {
  const camSocket = () => FakeWebSocket.find('/cameras/')!;

  // jsdom decodes no pictures and has no canvas: each decode waits until `decoded()` lets it finish
  let bitmaps: { decode: ReturnType<typeof vi.fn>; drawImage: ReturnType<typeof vi.fn>; decoded: () => Promise<void> };
  beforeEach(() => {
    const waiting: Array<(bitmap: unknown) => void> = [];
    const decode = vi.fn(() => new Promise((resolve) => waiting.push(resolve)));
    const drawImage = vi.fn();
    vi.stubGlobal('createImageBitmap', decode);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as never);
    const decoded = () => act(async () => waiting.shift()?.({ width: 1920, height: 1080, close: () => {} }));
    bitmaps = { decode, drawImage, decoded };
  });

  it('opens go2rtc’s player on the hub’s camera socket, same origin', async () => {
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    expect(camSocket().url).toBe(`ws://${location.host}/api/printers/p1/cameras/chamber/ws`);
    expect(document.querySelector('video-rtc')).not.toBeNull();
  });

  it('shows the camera’s last frame, blurred behind a spinner, until the stream plays', async () => {
    stubFrames(Date.now() - 30_000);
    const { container } = render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(container.querySelector('img.camview-last')).toHaveAttribute('src', 'blob:1'));
    const connecting = screen.getByLabelText('Connecting to Chamber');
    expect(connecting.querySelector('.spinner')).not.toBeNull();
    act(() => camSocket().open());
    act(() => camSocket().binary());
    await vi.waitFor(() => expect(screen.queryByLabelText('Connecting to Chamber')).not.toBeInTheDocument());
    expect(container.querySelector('img.camview-last')).toBeNull();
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
    expect(document.querySelector('video-rtc canvas')).not.toBeNull();
    expect(document.querySelector('video-rtc img')).toBeNull();
    expect(document.querySelector('video-rtc video')!.getAttribute('poster')).toBeNull();
  });

  it('MJPEG shows one picture at a time: the newest waits for the decode, and the last stays up until then', async () => {
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    act(() => camSocket().open());
    act(() => camSocket().binary());
    act(() => camSocket().binary());
    act(() => camSocket().binary());
    expect(bitmaps.decode).toHaveBeenCalledTimes(1); // two arrived mid-decode; only the newest is kept
    const canvas = document.querySelector('video-rtc canvas') as HTMLCanvasElement;
    expect(bitmaps.drawImage).not.toHaveBeenCalled(); // nothing is painted, or cleared, before a decode ends
    await bitmaps.decoded();
    expect(bitmaps.drawImage).toHaveBeenCalledTimes(1);
    expect([canvas.width, canvas.height]).toEqual([1920, 1080]);
    expect(bitmaps.decode).toHaveBeenCalledTimes(2);
    await bitmaps.decoded();
    expect(bitmaps.drawImage).toHaveBeenCalledTimes(2);
    expect(bitmaps.decode).toHaveBeenCalledTimes(2);
    expect(document.querySelector('video-rtc canvas')).toBe(canvas);
  });

  it('falls back from MSE to MJPEG when the hub reports an error (MJPEG sources)', async () => {
    // Pretend MSE exists; the hub replaces go2rtc's error text, so any error during MSE means "try MJPEG".
    class FakeMediaSource extends EventTarget {
      readyState = 'closed';
      static isTypeSupported = () => true;
    }
    vi.stubGlobal('MediaSource', FakeMediaSource);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x'); // the video's media source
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

  it('a playing stream that drops reconnects quietly with its picture kept, then falls back to the message and one slow retry', async () => {
    mockApi({ 'GET /api/printers/p1/cameras/chamber/frame.jpeg': () => ({ status: 200, body: {} }) });
    render(<CameraView printerId="p1" cameraId="chamber" label="Chamber" />);
    await vi.waitFor(() => expect(camSocket()).toBeDefined());
    const first = camSocket();
    act(() => first.open());
    act(() => first.binary());
    const picture = document.querySelector('video-rtc canvas');
    expect(picture).not.toBeNull();
    act(() => first.serverClose(1011));
    // no message, no spinner, and the picture is still there while it reconnects
    await vi.waitFor(() => expect(camSocket()).not.toBe(first), { timeout: 2_000 });
    expect(screen.queryByText('Camera unavailable')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Connecting to Chamber')).not.toBeInTheDocument();
    expect(document.querySelector('video-rtc canvas')).toBe(picture);
    // a second quiet reconnect, then the message with one retry a few seconds later
    const second = camSocket();
    act(() => second.serverClose(1011));
    await vi.waitFor(() => expect(camSocket()).not.toBe(second), { timeout: 2_000 });
    const third = camSocket();
    act(() => third.serverClose(1011));
    expect(await screen.findByText('Camera unavailable')).toBeInTheDocument();
    expect(document.querySelector('video-rtc canvas')).toBeNull();
    await vi.waitFor(() => expect(camSocket()).not.toBe(third), { timeout: 5_000 });
    const fourth = camSocket();
    act(() => fourth.serverClose(1011));
    expect(await screen.findByText('Camera unavailable')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 3_500));
    expect(camSocket()).toBe(fourth);
  }, 20_000);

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
    const { calls } = await renderFleet(
      [summary('p1', 'Creator 5 Pro')],
      [withCameras(snapshot('p1'), [...CHAMBER, { id: 'nozzle', label: 'Nozzle' }])],
    );
    const row = await screen.findByRole('article', { name: 'Creator 5 Pro' });
    expect(row.querySelector('.cam-thumb')).not.toBeNull();
    await vi.waitFor(() => expect(calls.map((c) => c.path)).toContain('/api/printers/p1/cameras/chamber/frame.jpeg'));
    expect(calls.map((c) => c.path)).not.toContain('/api/printers/p1/cameras/nozzle/frame.jpeg');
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
    const { unmount, calls } = await renderFleet([summary('c5', 'Creator 5 Pro')], [withCameras(snapshot('c5'))]);
    await screen.findByRole('article', { name: 'Creator 5 Pro' });
    const user = userEvent.setup();
    expect(screen.getByRole('radio', { name: 'List' })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('radio', { name: 'Cards' }));
    expect(localStorage.getItem('printhub.fleetView')).toBe('cards');
    const card = await screen.findByRole('article', { name: 'Creator 5 Pro' });
    expect(card).toHaveClass('pcard');
    expect(within(card).getByRole('link', { name: 'Creator 5 Pro' })).toHaveAttribute('href', '/printers/c5');
    expect(card.querySelector('.cam-thumb')).not.toBeNull();
    expect(calls.map((c) => c.path)).toContain('/api/printers/c5/cameras/chamber/frame.jpeg');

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
