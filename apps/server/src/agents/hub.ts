import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  AGENT_CLOSE,
  AGENT_FEATURE_CONSOLE,
  AGENT_FEATURE_MISSED,
  CONSOLE_COMMAND_KINDS,
  AGENT_FEATURE_PRINT,
  AGENT_FEATURE_UPDATE,
  AgentToHubSchema,
  FRAME_ERROR_FFMPEG_MISSING,
  PRINT_ERROR_FILE_DAMAGED,
  PROTOCOL_VERSION,
  type AgentToHub,
  type HubToAgent,
  type PrintStartParams,
  type SignedManifest,
} from '@printhub/shared';
import { CommandStateError, PrintStartError, UnsupportedCommandError, type DriverCommand } from '@printhub/drivers';
import type { EventBus } from '../bus/event-bus.js';
import type { Db } from '../db/client.js';
import { agents } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { liveAgent, recordAgentSeen, type AgentRow } from './registry.js';
import type { AgentLink, RemotePrinter } from './remote-printer.js';
import { Transfers } from './transfers.js';

export interface HubLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

export interface AgentHubTimings {
  helloTimeoutMs: number;
  pingIntervalMs: number;
  /** An agent is dead after this long without a pong. */
  deadAfterMs: number;
  commandTimeoutMs: number;
  frameTimeoutMs: number;
  streamOpenTimeoutMs: number;
  /** On hub shutdown, how long to wait for agents to answer the close before dropping them. */
  shutdownGraceMs: number;
  /** After a key rotation or deletion, how long the old socket may take to answer the close before it is terminated. */
  revokeGraceMs: number;
}

const CANNOT_START = "This printer can't start prints from Printhub";
/**
 * After a `print` is aborted (cancel, the start limit, shutdown), how long the hub still waits for the agent's
 * answer. A `printSent` may be on its way: the job must not be ended as "nothing reached the printer" before it.
 */
const PRINT_ABORT_GRACE_MS = 10_000;

/** How long an agent may take to download and stage an update. */
const UPDATE_TIMEOUT_MS = 20 * 60_000;

const DEFAULT_TIMINGS: AgentHubTimings = {
  helloTimeoutMs: 10_000,
  pingIntervalMs: 15_000,
  deadAfterMs: 30_000,
  commandTimeoutMs: 10_000,
  frameTimeoutMs: 8_000,
  streamOpenTimeoutMs: 10_000,
  shutdownGraceMs: 2_000,
  revokeGraceMs: 1_000,
};

/** The agent is not connected (cameras map this to 503). */
export class AgentUnavailableError extends Error {
  constructor(message = 'Agent is not connected') {
    super(message);
    this.name = 'AgentUnavailableError';
  }
}

/** The agent has no ffmpeg, so it cannot give a snapshot of this camera (cameras map this to 503 with its own copy). */
export class AgentFfmpegMissingError extends Error {
  constructor(readonly agentName: string) {
    super(`Camera snapshots need ffmpeg on ${agentName}`);
    this.name = 'AgentFfmpegMissingError';
  }
}

/** The agent did not answer in time (cameras map this to 504). */
export class AgentTimeoutError extends Error {
  constructor(message = 'Agent did not respond') {
    super(message);
    this.name = 'AgentTimeoutError';
  }
}

type Reply = Extract<AgentToHub, { type: 'result' | 'frame' }>;

interface Pending {
  expect: Reply['type'];
  resolve(msg: Reply): void;
  /** The connection went away before the reply. */
  reject(): void;
  timer: NodeJS.Timeout | undefined;
  /** For `print`: the agent's `printSent`. */
  onSent?: () => void;
}

interface Connection {
  agentId: string;
  socket: WebSocket;
  pending: Map<string, Pending>;
  /** Revoked (key rotated, agent deleted): no longer the agent's connection; anything it still sends is ignored. */
  retired: boolean;
  /** `ffmpeg` from the agent's hello: undefined for an agent that did not say. */
  ffmpeg?: boolean;
  /** `features` from the agent's hello: empty for an agent that did not say (older agents). */
  features: string[];
  /** `version` and `platform` from the agent's hello. */
  version?: string;
  platform?: string;
  /** When its hello arrived (ms). */
  since?: number;
}

interface PendingStream {
  agentId: string;
  resolve(socket: WebSocket): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

/**
 * Holds the connected agents and the RemotePrinters they run. One connection per agent:
 * a newer one replaces the older (4001). On connect and disconnect the affected printers publish
 * snapshots through their RemotePrinter (offline with AGENT_OFFLINE on disconnect). The printer changes an agent
 * saw while it could not reach the hub (`missed`) go on the bus as `snapshotsMissed`, not as live snapshots.
 *
 * Never logs agent keys, printer secrets or camera URLs; inbound messages are never logged verbatim.
 */
export class AgentHub implements AgentLink {
  private readonly conns = new Map<string, Connection>();
  private readonly printers = new Map<string, Map<string, RemotePrinter>>();
  /** One-time file transfers for `print` (served by GET /api/agent/files/:transferId). */
  readonly transfers = new Transfers();
  private readonly streams = new Map<string, PendingStream>();
  /** Delivered (open) camera stream sockets per agent; closed with the agent's connection, key rotation or deletion. */
  private readonly openStreams = new Map<string, Set<WebSocket>>();
  /** Authenticated sockets that have not completed hello yet. */
  private readonly handshaking = new Set<WebSocket>();
  private readonly timings: AgentHubTimings;
  private closing = false;

  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
    private readonly log: HubLogger,
    timings: Partial<AgentHubTimings> = {},
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  agentName(agentId: string): string {
    return this.db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).get()?.name ?? 'Unknown';
  }

  isConnected(agentId: string): boolean {
    return this.conns.has(agentId);
  }

  /** Told when a connecting agent reports how its last update ended (hello's `lastUpdate`). */
  onLastUpdate: ((agentId: string, result: { version: string; ok: boolean; error?: string }) => void) | null = null;

  /** What the connected agent said in its hello; null when it is not connected. */
  connection(agentId: string): { version: string; platform: string; features: string[]; since: number } | null {
    const c = this.conns.get(agentId);
    return c ? { version: c.version ?? '', platform: c.platform ?? '', features: c.features, since: c.since ?? 0 } : null;
  }

  /**
   * The agent's printers that are printing, paused or in an error (perhaps mid-print): an update restarts the
   * agent, so it waits for those.
   */
  busyPrinters(agentId: string): number {
    let n = 0;
    for (const p of this.printers.get(agentId)?.values() ?? []) {
      const state = p.snapshot().state;
      if (state === 'printing' || state === 'paused' || state === 'error') n++;
    }
    return n;
  }

  /**
   * Asks the agent to update to the signed release. Resolves once the agent has checked and downloaded it and
   * handed it to its OS (it restarts on the new version shortly after); rejects with the agent's reason.
   */
  async update(agentId: string, release: SignedManifest): Promise<void> {
    const conn = this.conns.get(agentId);
    if (!conn) throw new CommandStateError(`${this.agentName(agentId)} agent is not connected`);
    if (!conn.features.includes(AGENT_FEATURE_UPDATE)) throw new CommandStateError('This agent cannot update itself; run the new setup on its PC once');
    const reply = await this.request(
      conn,
      'result',
      { type: 'update', reqId: randomUUID(), release },
      UPDATE_TIMEOUT_MS,
      () => new CommandStateError('The agent did not finish downloading the update in time'),
      () => new CommandStateError('The agent disconnected during the update'),
    );
    if (reply.type === 'result' && !reply.ok) throw new CommandStateError(reply.error.message);
  }

  /** The features the connected agent announced in its hello; null when it is not connected. */
  features(agentId: string): string[] | null {
    return this.conns.get(agentId)?.features ?? null;
  }

  // RemotePrinter registry (AgentLink)

  attach(printer: RemotePrinter): void {
    let set = this.printers.get(printer.agentId);
    if (!set) this.printers.set(printer.agentId, (set = new Map()));
    set.set(printer.printerId, printer);
    this.send(printer.agentId, { type: 'assign', printer: printer.assignment });
  }

  detach(printer: RemotePrinter): void {
    const set = this.printers.get(printer.agentId);
    if (set?.get(printer.printerId) !== printer) return;
    set.delete(printer.printerId);
    if (set.size === 0) this.printers.delete(printer.agentId);
    // On hub shutdown the agent keeps its printers running; it gets a fresh welcome on reconnect.
    if (!this.closing) this.send(printer.agentId, { type: 'unassign', printerId: printer.printerId });
  }

  async command(agentId: string, printerId: string, cmd: DriverCommand): Promise<void> {
    const conn = this.conns.get(agentId);
    if (!conn) throw new CommandStateError(`${this.agentName(agentId)} agent is not connected`);
    // An older agent would drop a message holding a command it does not know, and the request would time out.
    if (CONSOLE_COMMAND_KINDS.has(cmd.kind) && !conn.features.includes(AGENT_FEATURE_CONSOLE)) {
      throw new CommandStateError(`Update the Printhub agent on ${this.agentName(agentId)} to use this`);
    }
    const reply = await this.request(conn, 'result', { type: 'command', reqId: randomUUID(), printerId, cmd }, this.timings.commandTimeoutMs, () => new CommandStateError('Agent did not respond'), () => new CommandStateError(`${this.agentName(agentId)} agent disconnected`));
    if (reply.type !== 'result' || reply.ok) return;
    const { kind, message } = reply.error;
    if (kind === 'unsupported') throw new UnsupportedCommandError(message);
    if (kind === 'state') throw new CommandStateError(message);
    throw new Error(message);
  }

  /**
   * Asks the agent to download the file of transfer `transferId` and start it on `printerId`, and waits for its
   * `result`. There is no timer of its own: the caller's `signal` is the limit (the start route's 20 min). The
   * agent's `printSent` calls `onSent`. An abort sends `printCancel`, then waits up to 10 s more for the agent's
   * answer (a `printSent` may still be on its way); without one it rejects with PrintStartError('Cancelled'). The agent going away fails it with CommandStateError.
   */
  async print(
    agentId: string,
    printerId: string,
    transferId: string,
    start: PrintStartParams,
    signal: AbortSignal,
    onSent?: () => void,
  ): Promise<void> {
    const name = this.agentName(agentId);
    const conn = this.conns.get(agentId);
    if (!conn) throw new CommandStateError(`${name} agent is not connected`);
    if (signal.aborted) throw new PrintStartError('Cancelled');
    // The route checks this too; the agent may have reconnected as an older version since.
    if (!conn.features.includes(AGENT_FEATURE_PRINT)) throw new PrintStartError(`Update the Printhub agent on ${name} to print from Printhub`);
    const reqId = randomUUID();
    const reply = await this.request(
      conn,
      'result',
      { type: 'print', reqId, printerId, transferId, start },
      null,
      () => new PrintStartError('Cancelled'), // never: no timeout
      () => new CommandStateError(`${name} agent disconnected`),
      {
        signal,
        onAbort: () => this.sendOn(conn, { type: 'printCancel', reqId }),
        graceMs: PRINT_ABORT_GRACE_MS,
        error: () => new PrintStartError('Cancelled'),
      },
      onSent,
    );
    // ok, even after an abort: the printer took the start, and the start route follows it from there.
    if (reply.type !== 'result' || reply.ok) return;
    const { kind, message, refused } = reply.error;
    if (kind === 'state') {
      if (message === PRINT_ERROR_FILE_DAMAGED) throw new PrintStartError(`The file was damaged on the way to ${name}. Try again`);
      throw new PrintStartError(message, { refused: refused === true });
    }
    if (kind === 'unsupported') throw new PrintStartError(CANNOT_START);
    // Not written for users: the job shows a plain message, the hub log has this one.
    throw new Error(`agent could not start the print: ${message}`);
  }

  /** One JPEG from a camera on the agent's LAN (8 s timeout). */
  async requestFrame(agentId: string, printerId: string, cameraId: string): Promise<Buffer> {
    const conn = this.conns.get(agentId);
    if (!conn) throw new AgentUnavailableError();
    const reply = await this.request(conn, 'frame', { type: 'frameRequest', reqId: randomUUID(), printerId, cameraId }, this.timings.frameTimeoutMs, () => new AgentTimeoutError(), () => new AgentUnavailableError('Agent disconnected'));
    if (reply.type === 'frame' && 'error' in reply && reply.error === FRAME_ERROR_FFMPEG_MISSING && conn.ffmpeg === false) {
      throw new AgentFfmpegMissingError(this.agentName(agentId));
    }
    if (reply.type !== 'frame' || !('jpegBase64' in reply)) throw new AgentUnavailableError('Camera unavailable');
    return Buffer.from(reply.jpegBase64, 'base64');
  }

  /**
   * Asks the agent to open a camera stream. The agent dials `/api/agent/streams/:streamId` with its key;
   * the promise resolves with that socket (10 s timeout).
   */
  openStream(agentId: string, printerId: string, cameraId: string): Promise<WebSocket> {
    if (!this.conns.has(agentId)) return Promise.reject(new AgentUnavailableError());
    const streamId = randomUUID();
    return new Promise<WebSocket>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.streams.delete(streamId);
        reject(new AgentTimeoutError());
      }, this.timings.streamOpenTimeoutMs);
      this.streams.set(streamId, { agentId, resolve, reject, timer });
      this.send(agentId, { type: 'openStream', streamId, printerId, cameraId });
    });
  }

  /** Whether `streamId` is an open request from this agent (checked before the stream socket upgrade). */
  expectsStream(agentId: string, streamId: string): boolean {
    return this.streams.get(streamId)?.agentId === agentId;
  }

  /** Hands an agent's stream socket (paused) to whoever called openStream. Single use. */
  deliverStream(agentId: string, streamId: string, socket: WebSocket): void {
    const pending = this.streams.get(streamId);
    if (!pending || pending.agentId !== agentId) {
      socket.close(1008, 'unknown stream');
      return;
    }
    this.streams.delete(streamId);
    clearTimeout(pending.timer);
    let set = this.openStreams.get(agentId);
    if (!set) this.openStreams.set(agentId, (set = new Set()));
    set.add(socket);
    socket.once('close', () => {
      set.delete(socket);
      if (set.size === 0 && this.openStreams.get(agentId) === set) this.openStreams.delete(agentId);
    });
    // Paused until the caller listens (relay() resumes it), so the agent's first messages are not lost.
    socket.pause();
    pending.resolve(socket);
  }

  /**
   * Key rotated or agent deleted: the connection stops counting at once. It leaves the connected set, its
   * printers go offline (AGENT_OFFLINE), its pending requests fail, and anything it still sends is ignored.
   * The socket and its camera streams get `code`; a socket that has not closed after `revokeGraceMs` is
   * terminated (a peer that ignores the close must not hold it open for ws's 30 s close timeout).
   */
  disconnect(agentId: string, code: number, reason: string): void {
    this.closeStreams(agentId, code, reason);
    const conn = this.conns.get(agentId);
    if (!conn) return;
    this.retire(conn);
    const { socket } = conn;
    socket.resume(); // a paused socket would never read the close reply
    const timer = setTimeout(() => socket.terminate(), this.timings.revokeGraceMs);
    socket.once('close', () => clearTimeout(timer));
    socket.close(code, reason);
  }

  private closeStreams(agentId: string, code: number, reason: string): void {
    for (const socket of this.openStreams.get(agentId) ?? []) {
      socket.resume(); // a socket nobody consumed yet is still paused and would never read the close reply
      socket.close(code, reason);
    }
  }

  /**
   * Hub shutdown: closes every agent connection with 1001 without unassigning their printers, and waits
   * (up to `shutdownGraceMs`) for the close handshakes, so agents see 1001 rather than a dropped socket,
   * and no close handler runs after the database is gone.
   */
  async close(): Promise<void> {
    this.closing = true;
    const sockets = [
      ...[...this.conns.values()].map((c) => c.socket),
      ...this.handshaking,
      ...[...this.openStreams.values()].flatMap((set) => [...set]),
    ];
    for (const s of sockets) s.resume();
    this.handshaking.clear();
    for (const [id, s] of this.streams) {
      clearTimeout(s.timer);
      s.reject(new AgentUnavailableError());
      this.streams.delete(id);
    }
    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve) => {
            if (socket.readyState === socket.CLOSED) return resolve();
            const timer = setTimeout(() => socket.terminate(), this.timings.shutdownGraceMs);
            socket.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
            // 1001 (going away), not 4003: agents use normal backoff and come back once the hub is up again.
            socket.close(1001, 'hub shutting down');
          }),
      ),
    );
  }

  /** Runs one authenticated agent socket: hello handshake, keep-alive, then message dispatch. */
  accept(socket: WebSocket, agent: AgentRow): void {
    if (this.closing) {
      socket.close(1001, 'hub shutting down');
      return;
    }
    const conn: Connection = { agentId: agent.id, socket, pending: new Map(), retired: false, features: [] };
    let ready = false;
    this.handshaking.add(socket);

    const helloTimer = setTimeout(() => socket.close(AGENT_CLOSE.protocolMismatch, 'hello timeout'), this.timings.helloTimeoutMs);

    // Liveness: ping every pingIntervalMs; dead once deadAfterMs pass without a pong.
    let lastPong = 0;
    let elapsed = 0;
    const onPong = (): void => {
      lastPong = elapsed;
    };
    socket.on('pong', onPong);
    const pinger = setInterval(() => {
      elapsed += this.timings.pingIntervalMs;
      if (elapsed - lastPong >= this.timings.deadAfterMs) {
        this.log.warn({ agentId: agent.id }, 'agent stopped answering pings; dropping its connection');
        socket.terminate();
        return;
      }
      socket.ping();
    }, this.timings.pingIntervalMs);

    socket.on('message', (data, isBinary) => {
      if (conn.retired) return; // revoked: its close is pending, nothing it says counts any more
      let msg: AgentToHub | null = null;
      if (!isBinary) {
        try {
          const parsed = AgentToHubSchema.safeParse(JSON.parse(String(data)));
          if (parsed.success) msg = parsed.data;
        } catch {
          // not JSON
        }
      }
      if (!ready) {
        clearTimeout(helloTimer);
        this.handshaking.delete(socket);
        if (this.closing) {
          socket.close(1001, 'hub shutting down');
          return;
        }
        if (msg?.type !== 'hello' || msg.protocol !== PROTOCOL_VERSION) {
          socket.close(AGENT_CLOSE.protocolMismatch, 'protocol mismatch');
          return;
        }
        // The key may have been rotated or the agent deleted between the upgrade and this hello.
        const current = liveAgent(this.db, agent.id);
        if (!current || current.keyHash !== agent.keyHash) {
          socket.close(AGENT_CLOSE.revoked, 'key revoked');
          return;
        }
        ready = true;
        this.onHello(conn, current.name, msg);
        return;
      }
      if (!msg) {
        this.log.warn({ agentId: agent.id }, 'ignoring an invalid message from agent');
        return;
      }
      this.dispatch(conn, msg);
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      this.handshaking.delete(socket);
      clearInterval(pinger);
      socket.off('pong', onPong);
      this.retire(conn);
    });
    socket.on('error', (err) => this.log.warn({ agentId: agent.id, err: err.message }, 'agent socket error'));
  }

  /**
   * Ends `conn` as the agent's connection (closed, or revoked): idempotent. If it is still the current one,
   * the agent counts as disconnected and its printers go offline; its pending requests fail either way.
   */
  private retire(conn: Connection): void {
    if (conn.retired) return;
    conn.retired = true;
    const { agentId } = conn;
    for (const p of conn.pending.values()) clearTimeout(p.timer);
    const pending = [...conn.pending.values()];
    conn.pending.clear();
    if (this.conns.get(agentId) === conn) {
      this.conns.delete(agentId);
      this.dropStreams(agentId);
      this.closeStreams(agentId, 1011, 'agent disconnected');
      recordAgentSeen(this.db, agentId, {});
      this.log.info({ agentId }, 'agent disconnected');
      for (const p of this.printers.get(agentId)?.values() ?? []) p.agentDisconnected();
    }
    // Reject after the printers went offline, so a retried command already sees the agent as gone.
    for (const p of pending) p.reject();
  }

  private onHello(conn: Connection, name: string, hello: Extract<AgentToHub, { type: 'hello' }>): void {
    const old = this.conns.get(conn.agentId);
    conn.ffmpeg = hello.ffmpeg;
    conn.features = hello.features ?? [];
    conn.version = hello.version;
    conn.platform = hello.platform;
    conn.since = Date.now();
    this.conns.set(conn.agentId, conn);
    old?.socket.close(AGENT_CLOSE.replaced, 'replaced by a newer connection');
    recordAgentSeen(this.db, conn.agentId, { version: hello.version, platform: hello.platform });
    this.log.info({ agentId: conn.agentId, name, version: hello.version, platform: hello.platform }, 'agent connected');
    const printers = [...(this.printers.get(conn.agentId)?.values() ?? [])];
    this.sendOn(conn, { type: 'welcome', agentId: conn.agentId, printers: printers.map((p) => p.assignment), features: [AGENT_FEATURE_MISSED, AGENT_FEATURE_CONSOLE] });
    for (const p of printers) p.agentConnected();
    if (hello.lastUpdate) this.onLastUpdate?.(conn.agentId, hello.lastUpdate);
  }

  private dispatch(conn: Connection, msg: AgentToHub): void {
    switch (msg.type) {
      case 'hello':
        return; // already connected; a repeated hello changes nothing
      case 'snapshot': {
        // An agent may only report printers assigned to it.
        const printer = this.printers.get(conn.agentId)?.get(msg.snapshot.printerId);
        if (printer) printer.receive(msg.snapshot);
        return;
      }
      case 'missed': {
        // Only for a printer assigned to this agent, and only that printer's snapshots.
        if (!this.printers.get(conn.agentId)?.has(msg.printerId)) return;
        const snapshots = msg.snapshots.filter((s) => s.printerId === msg.printerId);
        if (snapshots.length === 0) return;
        // Hub clock minus the agent's, taken as the message arrives.
        const offsetMs = Date.now() - Date.parse(msg.sentAt);
        this.bus.publish({ type: 'snapshotsMissed', printerId: msg.printerId, snapshots, offsetMs });
        return;
      }
      case 'console': {
        this.printers.get(conn.agentId)?.get(msg.printerId)?.receiveConsole(msg.lines, msg.reset);
        return;
      }
      case 'printSent': {
        const pending = conn.pending.get(msg.reqId);
        if (pending?.expect === 'result') pending.onSent?.(); // late or unknown: ignore
        return;
      }
      case 'result':
      case 'frame': {
        const pending = conn.pending.get(msg.reqId);
        if (!pending || pending.expect !== msg.type) return; // late or unknown: ignore
        conn.pending.delete(msg.reqId);
        clearTimeout(pending.timer);
        pending.resolve(msg);
        return;
      }
    }
  }

  private request(
    conn: Connection,
    expect: Reply['type'],
    msg: Extract<HubToAgent, { reqId: string }>,
    /** null: no timeout (the abort signal is the limit). */
    timeoutMs: number | null,
    onTimeout: () => Error,
    onGone: () => Error,
    /**
     * `onAbort` runs when `signal` aborts; the request then rejects with `error()` after `graceMs` unless a reply
     * or a disconnect settles it first.
     */
    abort?: { signal: AbortSignal; onAbort: () => void; graceMs: number; error: () => Error },
    onSent?: () => void,
  ): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      const { reqId } = msg;
      // Exactly one of reply, timeout, disconnect or abort settles the request; whatever comes after changes nothing.
      let settled = false;
      const settle = (done: () => void): void => {
        if (settled) return;
        settled = true;
        if (conn.pending.get(reqId) === pending) conn.pending.delete(reqId);
        clearTimeout(pending.timer);
        abort?.signal.removeEventListener('abort', onAbort);
        done();
      };
      const onAbort = (): void => {
        if (settled) return;
        abort!.onAbort();
        clearTimeout(pending.timer);
        pending.timer = setTimeout(() => settle(() => reject(abort!.error())), abort!.graceMs);
        pending.timer.unref?.();
      };
      const pending: Pending = {
        expect,
        resolve: (reply) => settle(() => resolve(reply)),
        reject: () => settle(() => reject(onGone())),
        timer: timeoutMs === null ? undefined : setTimeout(() => settle(() => reject(onTimeout())), timeoutMs),
        onSent,
      };
      conn.pending.set(reqId, pending);
      abort?.signal.addEventListener('abort', onAbort, { once: true });
      if (!this.sendOn(conn, msg)) pending.reject();
    });
  }

  private dropStreams(agentId: string): void {
    for (const [id, s] of this.streams) {
      if (s.agentId !== agentId) continue;
      clearTimeout(s.timer);
      this.streams.delete(id);
      s.reject(new AgentUnavailableError('Agent disconnected'));
    }
  }

  private send(agentId: string, msg: HubToAgent): boolean {
    const conn = this.conns.get(agentId);
    return conn ? this.sendOn(conn, msg) : false;
  }

  private sendOn(conn: Connection, msg: HubToAgent): boolean {
    if (conn.socket.readyState !== conn.socket.OPEN) return false;
    conn.socket.send(JSON.stringify(msg));
    return true;
  }
}
