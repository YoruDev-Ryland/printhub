import { WebSocket } from 'ws';

const DEFAULT_TIMEOUT_MS = 10_000;

/** Moonraker (or a proxy in front of it) refused our credentials. Never carries the key. */
export class MoonrakerAuthError extends Error {
  constructor(message = 'Moonraker rejected the API key') {
    super(message);
    this.name = 'MoonrakerAuthError';
  }
}

/** A JSON-RPC error answer from Moonraker. */
export class MoonrakerRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'MoonrakerRpcError';
  }
}

interface Pending {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Moonraker maps HTTP 401 to JSON-RPC -32602 ("Unauthorized" today; match any wording). server.info takes no
 * params, so a -32602 from it can only mean the connection isn't authorized.
 */
function isAuthError(method: string, code: number, message: string): boolean {
  if ((code === -32602 || code === 401) && /unauthori[sz]ed/i.test(message)) return true;
  return code === -32602 && method === 'server.info';
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Moonraker's websocket JSON-RPC 2.0 transport: one socket, request/response by id, notifications fanned out.
 * Moonraker accepts an unauthenticated upgrade and answers each request with -32602 "Unauthorized" (it maps HTTP
 * 401 to -32602); a reverse proxy may instead refuse the upgrade with 401/403. Both reject with MoonrakerAuthError.
 */
export class MoonrakerRpc {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private opened = false;
  private closed = false;
  private readonly pending = new Map<number, Pending>();
  private readonly notificationListeners = new Set<(method: string, params: unknown[]) => void>();
  private readonly closeListeners = new Set<() => void>();
  private readonly activityListeners = new Set<() => void>();
  private readonly timeoutMs: number;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    opts: { timeoutMs?: number } = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  connect(): Promise<void> {
    if (this.ws) return Promise.reject(new Error('MoonrakerRpc.connect() called twice'));
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (err?: Error): void => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      if (this.closed) return settle(new Error('Moonraker connection closed'));
      const ws = new WebSocket(this.url, { headers: this.headers, handshakeTimeout: this.timeoutMs });
      this.ws = ws;
      ws.on('unexpected-response', (req, res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        req.destroy();
        settle(status === 401 || status === 403 ? new MoonrakerAuthError() : new Error(`Moonraker refused the websocket (HTTP ${status})`));
        this.finish();
      });
      ws.on('open', () => {
        this.opened = true;
        if (this.closed) ws.terminate();
        settle();
      });
      // Error text from ws/net carries no credentials (the key travels in a header, never in the URL).
      ws.on('error', (err) => settle(new Error(`Moonraker connection failed: ${err.message}`)));
      ws.on('close', () => {
        settle(new Error('Moonraker connection closed'));
        this.finish();
      });
      ws.on('message', (data) => this.onMessage(data.toString()));
    });
  }

  /** `opts.onSent` runs right after the request went out on the socket (not when it could not be sent). */
  request<T>(method: string, params: object = {}, opts: { timeoutMs?: number; onSent?: () => void } = {}): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Moonraker is not connected'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Moonraker request ${method} timed out`));
      }, opts.timeoutMs ?? this.timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
      opts.onSent?.();
    });
  }

  onNotification(cb: (method: string, params: unknown[]) => void): () => void {
    this.notificationListeners.add(cb);
    return () => {
      this.notificationListeners.delete(cb);
    };
  }

  /** Fires on every inbound message (reply or notification): proof the peer is alive. */
  onActivity(cb: () => void): () => void {
    this.activityListeners.add(cb);
    return () => {
      this.activityListeners.delete(cb);
    };
  }

  /** Fires once when an opened connection ends (for any reason, including close()). */
  onClose(cb: () => void): () => void {
    this.closeListeners.add(cb);
    return () => {
      this.closeListeners.delete(cb);
    };
  }

  close(): void {
    if (this.closed) return;
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.close(1000);
      // Don't wait on a close handshake from a peer that may be wedged.
      const t = setTimeout(() => ws.terminate(), 1000);
      t.unref?.();
    } else if (ws?.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    }
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Moonraker connection closed'));
    }
    this.pending.clear();
    if (this.opened) for (const cb of [...this.closeListeners]) cb();
    this.closeListeners.clear();
    this.notificationListeners.clear();
    this.activityListeners.clear();
  }

  private onMessage(raw: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;
    for (const cb of [...this.activityListeners]) cb();
    if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (isRecord(msg.error)) {
        const code = typeof msg.error.code === 'number' ? msg.error.code : 0;
        const message = typeof msg.error.message === 'string' ? msg.error.message : 'Moonraker error';
        p.reject(isAuthError(p.method, code, message) ? new MoonrakerAuthError() : new MoonrakerRpcError(code, message));
      } else p.resolve(msg.result);
      return;
    }
    if (typeof msg.method === 'string') {
      const params = Array.isArray(msg.params) ? msg.params : [];
      for (const cb of [...this.notificationListeners]) cb(msg.method, params);
    }
  }
}
