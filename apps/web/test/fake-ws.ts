/**
 * A minimal in-memory WebSocket for jsdom tests. Installed globally by setup.ts so no test ever
 * opens a real socket. Tests drive it with `open()`, `message()`, `binary()` and `serverClose()`.
 * Both `on*` handlers and `addEventListener` listeners are called (go2rtc's player uses the latter).
 */
export class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  binaryType: BinaryType = 'blob';
  /** Text messages the client sent, in order. */
  sent: string[] = [];
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }

  static latest(): FakeWebSocket {
    const ws = FakeWebSocket.instances.at(-1);
    if (!ws) throw new Error('no WebSocket was opened');
    return ws;
  }

  /** The most recent socket whose URL contains `part`. */
  static find(part: string): FakeWebSocket | undefined {
    return FakeWebSocket.instances.filter((ws) => ws.url.includes(part)).at(-1);
  }

  static reset(): void {
    FakeWebSocket.instances = [];
  }

  private fire(type: string, e: Event): void {
    if (type === 'open') this.onopen?.(e);
    if (type === 'message') this.onmessage?.(e as MessageEvent);
    if (type === 'close') this.onclose?.(e as CloseEvent);
    this.dispatchEvent(e);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.fire('open', new Event('open'));
  }

  message(data: unknown): void {
    this.fire('message', new MessageEvent('message', { data: JSON.stringify(data) }));
  }

  /** A binary frame (e.g. one MJPEG picture from go2rtc). */
  binary(bytes: Uint8Array = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])): void {
    this.fire('message', new MessageEvent('message', { data: bytes.slice().buffer }));
  }

  /** The server (or network) closed the connection. */
  serverClose(code = 1006): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.fire('close', new CloseEvent('close', { code }));
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.fire('close', new CloseEvent('close', { code: 1000 }));
  }
}
