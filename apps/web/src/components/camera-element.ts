import { VideoRTC } from '../vendor/go2rtc/video-rtc.js';

export type PlayerEvent = 'connecting' | 'playing' | 'closed';

/**
 * go2rtc's `<video-rtc>` player with Printhub's behaviour on top (the vendored file stays untouched):
 *
 * - Modes `mse,mjpeg`, video only, muted, no native controls.
 * - MJPEG fallback that works through the hub. go2rtc's player only falls back when an error's text starts with
 *   "mse", but the hub replaces every go2rtc error text (it can quote the camera source). So any error while MSE
 *   is negotiating means "try MJPEG", and an error after that ends the stream.
 * - No automatic reconnect and no visibility handling of its own: a closed socket is reported as `closed` and
 *   the React wrapper decides (probe, show Retry, pause while the tab is hidden).
 * - Reports `connecting` / `playing` / `closed` through {@link onplayer}.
 */
export class PrinthubVideoRTC extends VideoRTC {
  onplayer: ((e: PlayerEvent) => void) | null = null;
  private last: PlayerEvent | null = null;
  /** The socket MJPEG was requested on, so it is asked for once per connection. */
  private mjpegWs: WebSocket | null = null;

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
    video.addEventListener('playing', () => this.emit('playing'));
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
    this.last = null;
  }

  override onconnect(): boolean {
    const started = super.onconnect();
    if (started) this.emit('connecting');
    return started;
  }

  override onopen(): string[] {
    this.mjpegWs = null;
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
    super.onmjpeg();
    const draw = this.ondata!;
    this.ondata = (data) => {
      draw(data);
      this.emit('playing');
    };
  }

  /** The socket closed under us (server, network, a failed stream): report it instead of reconnecting. */
  override onclose(): boolean {
    if (this.wsState === WebSocket.CLOSED) return false;
    this.ws = null;
    this.stop();
    this.emit('closed');
    return false;
  }
}

export const CAMERA_TAG = 'video-rtc';

/** Register the player once per page. */
export function defineCameraElement(): void {
  if (!customElements.get(CAMERA_TAG)) customElements.define(CAMERA_TAG, PrinthubVideoRTC);
}
