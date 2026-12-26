import { VideoRTC } from '../vendor/go2rtc/video-rtc.js';

/** A picture that hasn't decoded after this long is given up on, so the next one can show. */
const PICTURE_DECODE_MAX_MS = 2_000;

export type PlayerEvent = 'connecting' | 'playing' | 'closed';

/**
 * go2rtc's `<video-rtc>` player with Printhub's behaviour on top (the vendored file stays untouched):
 *
 * - Modes `mse,mjpeg`, video only, muted, no native controls.
 * - MJPEG fallback that works through the hub. go2rtc's player only falls back when an error's text starts with
 *   "mse", but the hub replaces every go2rtc error text (it can quote the camera source). So any error while MSE
 *   is negotiating means "try MJPEG", and an error after that ends the stream.
 * - MJPEG pictures are decoded off screen and painted onto a `<canvas>`, one at a time: a picture that arrives
 *   while the last is still decoding replaces the one waiting. The canvas keeps the last picture until the next
 *   is ready, so nothing blanks in between (an `<img>` whose source is swapped goes empty for a moment in
 *   Chromium, which shows as flicker). go2rtc's own way (every picture as a base64 `poster` on the video) keeps
 *   so much alive at 15 large pictures a second that a phone runs out of memory and reloads the page.
 * - No automatic reconnect and no visibility handling of its own: a closed socket is reported as `closed` and
 *   the React wrapper decides (probe, show Retry, pause while the tab is hidden).
 * - Reports `connecting` / `playing` / `closed` through {@link onplayer}.
 */
export class PrinthubVideoRTC extends VideoRTC {
  onplayer: ((e: PlayerEvent) => void) | null = null;
  private last: PlayerEvent | null = null;
  /** The socket MJPEG was requested on, so it is asked for once per connection. */
  private mjpegWs: WebSocket | null = null;
  /** MJPEG mode: the canvas pictures are painted on, and the picture waiting for the current decode to finish. */
  private picture: HTMLCanvasElement | null = null;
  private decoding = false;
  /** Counts decodes, so one that was given up on cannot end or paint over a later one. */
  private turn = 0;
  private waiting: ArrayBuffer | null = null;
  private decodeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    super();
    this.mode = 'mse,mjpeg';
    this.media = 'video';
    this.visibilityCheck = false;
    this.background = false;
    this.DISCONNECT_TIMEOUT = 0;
  }

  private emit(e: PlayerEvent): void {
    if (e === this.last) return;
    this.last = e;
    this.onplayer?.(e);
  }

  override oninit(): void {
    super.oninit();
    const video = this.video!;
    video.controls = false;
    video.muted = true;
    video.addEventListener('playing', () => {
      this.endPictures(); // video took over from a picture kept through a reconnect
      this.emit('playing');
    });
  }

  /** Connect (or reconnect) to `url`, a same-origin path such as /api/printers/p1/cameras/c/ws. */
  start(url: string): void {
    if (this.wsURL) this.onconnect();
    else this.src = url; // the setter turns "/path" into ws(s)://<origin>/path and connects
  }

  /** Close the socket now and cancel any reconnect. Reports nothing. */
  stop(): void {
    if (this.reconnectTID) clearTimeout(this.reconnectTID);
    if (this.disconnectTID) clearTimeout(this.disconnectTID);
    this.reconnectTID = 0;
    this.disconnectTID = 0;
    if (this.video) this.ondisconnect();
    this.endPictures();
    this.last = null;
  }

  /** Leave MJPEG mode: drop the canvas. */
  private endPictures(): void {
    clearTimeout(this.decodeTimer);
    this.picture?.remove();
    this.picture = null;
    this.decoding = false;
    this.waiting = null;
    if (this.video) this.video.style.display = 'block';
  }

  private draw(data: ArrayBuffer): void {
    const canvas = this.picture;
    if (!canvas) return;
    if (this.decoding) {
      this.waiting = data; // only the newest waits
      return;
    }
    this.decoding = true;
    const turn = ++this.turn;
    const current = () => this.picture === canvas && this.decoding && this.turn === turn;
    const done = () => {
      if (!current()) return;
      clearTimeout(this.decodeTimer);
      this.decoding = false;
      const next = this.waiting;
      this.waiting = null;
      if (next) this.draw(next);
    };
    // a decode that never reports back must not freeze the picture
    this.decodeTimer = setTimeout(done, PICTURE_DECODE_MAX_MS);
    createImageBitmap(new Blob([data], { type: 'image/jpeg' })).then((bitmap) => {
      if (current()) {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
      }
      bitmap.close();
      done();
    }, done);
  }

  override onconnect(): boolean {
    const started = super.onconnect();
    if (started) this.emit('connecting');
    return started;
  }

  override onopen(): string[] {
    this.mjpegWs = null;
    // a picture left from before a reconnect stays until this connection shows something
    clearTimeout(this.decodeTimer);
    this.decoding = false;
    this.waiting = null;
    const modes = super.onopen();
    const ws = this.ws;
    if (this.onmessage) {
      delete this.onmessage.mjpeg; // replaced below: go2rtc's needs an error text the hub never sends
      this.onmessage.printhub = (msg) => {
        if (msg.type !== 'error' || this.ws !== ws) return;
        if (modes[0] === 'mse' && this.mjpegWs !== ws) this.onmjpeg();
        else ws?.close();
      };
    }
    return modes;
  }

  override onmjpeg(): void {
    if (this.mjpegWs === this.ws) return;
    this.mjpegWs = this.ws;
    if (!this.picture) {
      const canvas = document.createElement('canvas');
      canvas.style.cssText = 'display:block;width:100%;height:100%';
      this.picture = canvas;
      if (this.video) this.video.style.display = 'none';
      this.appendChild(canvas);
    }
    this.ondata = (data) => {
      this.draw(data);
      this.emit('playing');
    };
    this.send({ type: 'mjpeg' });
  }

  /**
   * The socket closed under us (server, network, a failed stream): report it instead of reconnecting. The last
   * picture stays on screen, so a reconnect that follows at once shows a short freeze, not an empty box;
   * {@link stop} clears it.
   */
  override onclose(): boolean {
    if (this.wsState === WebSocket.CLOSED) return false;
    this.ws = null;
    this.wsState = WebSocket.CLOSED;
    this.last = null;
    this.emit('closed');
    return false;
  }
}

export const CAMERA_TAG = 'video-rtc';

/** Register the player once per page. */
export function defineCameraElement(): void {
  if (!customElements.get(CAMERA_TAG)) customElements.define(CAMERA_TAG, PrinthubVideoRTC);
}
