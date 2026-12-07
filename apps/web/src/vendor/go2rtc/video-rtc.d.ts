/** Types for the parts of go2rtc's VideoRTC (v1.10.0) that Printhub uses. See README.md. */
export class VideoRTC extends HTMLElement {
  DISCONNECT_TIMEOUT: number;
  RECONNECT_TIMEOUT: number;
  /** Comma-separated modes: webrtc, webrtc/tcp, mse, hls, mp4, mjpeg. */
  mode: string;
  /** Comma-separated: video, audio, microphone. */
  media: string;
  background: boolean;
  visibilityThreshold: number;
  visibilityCheck: boolean;
  wsState: number;
  pcState: number;
  video: HTMLVideoElement | null;
  ws: WebSocket | null;
  wsURL: string;
  pc: RTCPeerConnection | null;
  connectTS: number;
  reconnectTID: ReturnType<typeof setTimeout> | 0;
  disconnectTID: ReturnType<typeof setTimeout> | 0;
  ondata: ((data: ArrayBuffer) => void) | null;
  onmessage: Record<string, (msg: { type: string; value?: string }) => void> | null;
  /** A ws(s):, http(s): or same-origin "/path" URL; setting it connects. */
  set src(value: string | URL);
  play(): void;
  send(value: unknown): void;
  connectedCallback(): void;
  disconnectedCallback(): void;
  oninit(): void;
  onconnect(): boolean;
  ondisconnect(): void;
  onopen(): string[];
  onclose(): boolean;
  onmse(): void;
  onmjpeg(): void;
}
