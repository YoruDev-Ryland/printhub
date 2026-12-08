import { hostname } from 'node:os';
import WebSocket from 'ws';
import {
  AGENT_CLOSE,
  HubToAgentSchema,
  PROTOCOL_VERSION,
  type AgentToHub,
  type HubToAgent,
} from '@printhub/shared';
import type { Logger } from './log.js';

export interface HubConnectionTimings {
  /** First reconnect delay; doubles per failed attempt. */
  backoffBaseMs: number;
  backoffCapMs: number;
  /** Retry interval after the hub rejects the key (401 at upgrade, or 4003). */
  authRetryMs: number;
  /** Drop the connection after this long without a ping or message from the hub (the hub pings every 15 s). */
  deadAfterMs: number;
  /** Give up on an upgrade that has not completed after this long. */
  handshakeTimeoutMs: number;
}

/** The hub's frames are small; a larger one is refused (close code 1009). */
const MAX_PAYLOAD = 16 * 1024 * 1024;

const DEFAULT_TIMINGS: HubConnectionTimings = {
  backoffBaseMs: 1_000,
  backoffCapMs: 30_000,
  authRetryMs: 60_000,
  deadAfterMs: 30_000,
  handshakeTimeoutMs: 10_000,
};

/**
 * Reconnect delay after `attempt` consecutive failures: 1 s doubling to a 30 s cap, ±20 % jitter.
 * The jittered value is clamped to the cap, so a running hub is always retried within 30 s.
 */
export function backoffDelayMs(
  attempt: number,
  random: () => number = Math.random,
  baseMs = DEFAULT_TIMINGS.backoffBaseMs,
  capMs = DEFAULT_TIMINGS.backoffCapMs,
): number {
  const raw = Math.min(capMs, baseMs * 2 ** Math.min(attempt, 30));
  const jittered = raw * (0.8 + 0.4 * random());
  return Math.round(Math.min(capMs, jittered));
}

/** ws(s)://…/api/agent/connect from the configured hub URL (http(s) or ws(s), optional path prefix). */
export function connectUrl(hubUrl: string): string {
  return hubSocketUrl(hubUrl, '/api/agent/connect');
}

/** ws(s)://…/api/agent/streams/<id>: where the agent dials a camera stream the hub asked for. */
export function streamUrl(hubUrl: string, streamId: string): string {
  return hubSocketUrl(hubUrl, `/api/agent/streams/${encodeURIComponent(streamId)}`);
}

/** http(s)://…/api/agent/files/<id>: where the agent downloads the file of a `print`. Holds no credentials. */
export function fileUrl(hubUrl: string, transferId: string): string {
  const u = new URL(hubSocketUrl(hubUrl, `/api/agent/files/${encodeURIComponent(transferId)}`));
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  return u.toString();
}

function hubSocketUrl(hubUrl: string, path: string): string {
  const u = new URL(hubUrl);
  if (u.protocol === 'http:') u.protocol = 'ws:';
  else if (u.protocol === 'https:') u.protocol = 'wss:';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}${path}`;
  u.search = '';
  u.hash = '';
  u.username = '';
  u.password = '';
  return u.toString();
}

type MsgOf<T extends HubToAgent['type']> = Extract<HubToAgent, { type: T }>;
type Handler = (msg: HubToAgent) => void;

/**
 * The agent's one outbound WebSocket to the hub. Connects with `Authorization: Bearer <key>`,
 * says `hello`, dispatches validated hub messages, and reconnects forever:
 * - normal drops (network, hub restart 1001, dead connection): backoff 1 s → 30 s, ±20 %; reset by a `welcome`.
 * - key rejected (401 at the upgrade, 4003 key revoked), protocol mismatch (4000) or replaced (4001): every 60 s.
 *
 * Never logs the key; inbound messages are never logged verbatim (an `assign` carries printer secrets).
 */
export class HubConnection {
  private readonly url: string;
  private readonly timings: HubConnectionTimings;
  private readonly handlers = new Map<string, Set<Handler>>();
  private ws: WebSocket | null = null;
  private running = false;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private deadTimer: ReturnType<typeof setTimeout> | null = null;
  private lastUpdate: { version: string; ok: boolean; error?: string } | undefined;

  constructor(
    private readonly opts: {
      hubUrl: string;
      agentKey: string;
      version: string;
      /** Whether ffmpeg is available on this PC; reported in `hello`. */
      ffmpeg?: boolean;
      /** Optional features this agent handles (`['print']`); reported in `hello`. */
      features?: string[];
      /** How the last update ended: sent in `hello` until a hub has welcomed it. */
      lastUpdate?: { version: string; ok: boolean; error?: string };
      log: Logger;
      timings?: Partial<HubConnectionTimings>;
      /** Told after every welcome and every drop (the agent's status file). `detail` never holds the key. */
      onStatus?: (status: { connected: boolean; detail: string }) => void;
    },
  ) {
    this.url = connectUrl(opts.hubUrl);
    this.lastUpdate = opts.lastUpdate;
    this.timings = { ...DEFAULT_TIMINGS, ...opts.timings };
  }

  /** Connects (and keeps reconnecting) until stop(). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.opts.log.info(`connecting to hub at ${new URL(this.url).host}`);
    this.connect();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.clearTimer('retryTimer');
    this.clearTimer('deadTimer');
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
        return;
      }
      ws.close(1000, 'agent stopping');
      // Do not hang shutdown on a hub that never answers the close.
      setTimeout(() => ws.terminate(), 2_000).unref();
    });
  }

  /** Sends if connected; otherwise drops the message (snapshots are resent after the next welcome). */
  send(msg: AgentToHub): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  on<T extends HubToAgent['type']>(type: T, cb: (msg: MsgOf<T>) => void): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    const h = cb as Handler;
    set.add(h);
    return () => {
      set.delete(h);
    };
  }

  private connect(): void {
    if (!this.running) return;
    let status: number | null = null;
    let opened = false;
    let lastError: string | null = null;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url, {
        headers: { authorization: `Bearer ${this.opts.agentKey}` },
        handshakeTimeout: this.timings.handshakeTimeoutMs,
        maxPayload: MAX_PAYLOAD,
      });
    } catch (err) {
      this.scheduleRetry(null, 1006, '', false, errorText(err));
      return;
    }
    this.ws = ws;

    ws.on('unexpected-response', (_req, res) => {
      status = res.statusCode ?? null;
      res.resume();
      ws.terminate();
    });
    ws.on('open', () => {
      opened = true;
      this.armDeadTimer(ws);
      this.send({
        type: 'hello',
        protocol: PROTOCOL_VERSION,
        version: this.opts.version,
        platform: `${process.platform}-${process.arch}`,
        hostname: hostname().slice(0, 255),
        ...(this.opts.ffmpeg === undefined ? {} : { ffmpeg: this.opts.ffmpeg }),
        ...(this.opts.features === undefined ? {} : { features: this.opts.features }),
        ...(this.lastUpdate === undefined ? {} : { lastUpdate: this.lastUpdate }),
      });
    });
    ws.on('ping', () => this.armDeadTimer(ws));
    ws.on('message', (data, isBinary) => {
      this.armDeadTimer(ws);
      if (isBinary) return;
      let parsed: ReturnType<typeof HubToAgentSchema.safeParse> | null = null;
      try {
        parsed = HubToAgentSchema.safeParse(JSON.parse(String(data)));
      } catch {
        // not JSON
      }
      if (!parsed?.success) {
        this.opts.log.warn('ignoring an invalid message from the hub');
        return;
      }
      const msg = parsed.data;
      if (msg.type === 'welcome') {
        this.attempt = 0; // a completed handshake resets the backoff
        this.lastUpdate = undefined; // the hub has it
        this.opts.onStatus?.({ connected: true, detail: 'connected' });
      }
      for (const h of [...(this.handlers.get(msg.type) ?? [])]) {
        try {
          h(msg);
        } catch (err) {
          this.opts.log.error(`handler for "${msg.type}" failed: ${errorText(err)}`);
        }
      }
    });
    ws.on('error', (err) => {
      // Always followed by 'close', which reports it.
      lastError = errorText(err);
    });
    ws.on('close', (code, reason) => {
      if (this.ws === ws) {
        this.ws = null;
        this.clearTimer('deadTimer');
      }
      if (!this.running) return;
      this.scheduleRetry(status, code, reason.toString(), opened, lastError);
    });
  }

  private scheduleRetry(status: number | null, code: number, reason: string, opened: boolean, error: string | null): void {
    let delay: number;
    let why: string;
    if (status === 401 || status === 403 || code === AGENT_CLOSE.revoked) {
      delay = this.timings.authRetryMs;
      why = status !== null ? `hub rejected the agent key (${status})` : 'hub revoked the agent key (4003)';
    } else if (code === AGENT_CLOSE.protocolMismatch) {
      delay = this.timings.authRetryMs;
      why = `hub refused the protocol (4000 ${reason || 'protocol mismatch'}); update the agent or the hub`;
    } else if (code === AGENT_CLOSE.replaced) {
      delay = this.timings.authRetryMs;
      why = 'another agent connected with this key (4001)';
    } else {
      delay = backoffDelayMs(this.attempt++, Math.random, this.timings.backoffBaseMs, this.timings.backoffCapMs);
      if (status !== null) why = `hub answered ${status}`;
      else if (!opened) why = `could not reach hub (${error ?? 'connection failed'})`;
      else why = `disconnected from hub (${code}${reason ? ` ${reason}` : ''}${error ? `, ${error}` : ''})`;
    }
    this.opts.log.warn(`${why}; retrying in ${formatDelay(delay)}`);
    this.opts.onStatus?.({ connected: false, detail: why });
    this.clearTimer('retryTimer');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  /** (Re)starts the dead-connection timer: no ping or message from the hub for deadAfterMs → terminate. */
  private armDeadTimer(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.clearTimer('deadTimer');
    this.deadTimer = setTimeout(() => {
      this.deadTimer = null;
      this.opts.log.warn(`no ping from hub for ${formatDelay(this.timings.deadAfterMs)}; dropping the connection`);
      ws.terminate();
    }, this.timings.deadAfterMs);
  }

  private clearTimer(which: 'retryTimer' | 'deadTimer'): void {
    const t = this[which];
    if (t) clearTimeout(t);
    this[which] = null;
  }
}

function formatDelay(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 100) / 10} s` : `${ms} ms`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
