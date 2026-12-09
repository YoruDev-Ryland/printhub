import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { ConsoleLine, JobView, PrinterSnapshot } from '@printhub/shared';

/**
 * `unreachable`: the socket has never opened (e.g. a proxy not forwarding WebSocket upgrades);
 * `reconnecting`: it was open and dropped. Both keep retrying with backoff.
 */
export type LiveStatus = 'connecting' | 'open' | 'reconnecting' | 'unreachable';

export interface LiveState {
  snapshots: Map<string, PrinterSnapshot>;
  /** Printers the server told us we can no longer see. Cleared per printer if a snapshot arrives again. */
  removed: Set<string>;
  status: LiveStatus;
}

type Action =
  | { type: 'open' }
  | { type: 'closed'; everOpened: boolean }
  | { type: 'snapshot'; snapshot: PrinterSnapshot }
  | { type: 'removed'; printerId: string }
  | { type: 'grantChanged'; printerId: string };

function reducer(state: LiveState, action: Action): LiveState {
  switch (action.type) {
    case 'open':
      return { ...state, status: 'open' };
    case 'closed':
      return { ...state, status: action.everOpened ? 'reconnecting' : 'unreachable' };
    case 'snapshot': {
      const snapshots = new Map(state.snapshots).set(action.snapshot.printerId, action.snapshot);
      if (!state.removed.has(action.snapshot.printerId)) return { ...state, snapshots };
      const removed = new Set(state.removed);
      removed.delete(action.snapshot.printerId);
      return { ...state, snapshots, removed };
    }
    case 'grantChanged': {
      if (!state.removed.has(action.printerId)) return state;
      const removed = new Set(state.removed);
      removed.delete(action.printerId);
      return { ...state, removed };
    }
    case 'removed': {
      const snapshots = new Map(state.snapshots);
      snapshots.delete(action.printerId);
      return { ...state, snapshots, removed: new Set(state.removed).add(action.printerId) };
    }
  }
}

/** Same-origin live socket URL; `wss:` when the page is served over https. */
export function liveUrl(loc: Pick<Location, 'protocol' | 'host'> = window.location): string {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/api/live`;
}

/** Exponential backoff from 0.5 s, capped at 10 s. */
export function backoffMs(attempt: number): number {
  return Math.min(10_000, 500 * 2 ** attempt);
}

const SESSION_ENDED = 1008;

function isSnapshot(v: unknown): v is PrinterSnapshot {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return typeof s.printerId === 'string' && typeof s.state === 'string' && Array.isArray(s.slots) && Array.isArray(s.tools);
}

function isJob(v: unknown): v is JobView {
  if (!v || typeof v !== 'object') return false;
  const j = v as Record<string, unknown>;
  return typeof j.id === 'string' && typeof j.printerId === 'string' && typeof j.status === 'string';
}

/** What a socket message means: a change to the live state, or a job event for the callbacks. */
type Message =
  | Action
  | { type: 'job'; job: JobView }
  | { type: 'queue' }
  | { type: 'console'; printerId: string; lines: ConsoleLine[]; reset: boolean };

function parseMessage(data: unknown): Message | null {
  if (typeof data !== 'string') return null;
  let msg: unknown;
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== 'object' || !('type' in msg)) return null;
  if (msg.type === 'removed' && 'printerId' in msg && typeof msg.printerId === 'string') {
    return { type: 'removed', printerId: msg.printerId };
  }
  if (msg.type === 'grantChanged' && 'printerId' in msg && typeof msg.printerId === 'string') {
    return { type: 'grantChanged', printerId: msg.printerId };
  }
  // Same-origin server output, already validated server-side: a shape check is enough (and keeps zod out of the bundle).
  if (msg.type === 'snapshot' && 'snapshot' in msg && isSnapshot(msg.snapshot)) {
    return { type: 'snapshot', snapshot: msg.snapshot };
  }
  // The queue message carries no payload: it only says the queue may have changed.
  if (msg.type === 'queue') return { type: 'queue' };
  if (msg.type === 'job' && 'job' in msg && isJob(msg.job)) return { type: 'job', job: msg.job };
  if (msg.type === 'console' && 'printerId' in msg && typeof msg.printerId === 'string' && 'lines' in msg && Array.isArray(msg.lines)) {
    return { type: 'console', printerId: msg.printerId, lines: msg.lines as ConsoleLine[], reset: 'reset' in msg && msg.reset === true };
  }
  return null;
}

export interface LiveCallbacks {
  /** The socket (re)opened after having been closed. The server resends every snapshot. */
  onReconnect?: () => void;
  /** The user's role or e-stop right on a printer changed while they keep view access. */
  onGrantChanged?: () => void;
  /** The server closed the socket because the session ended (logout, disabled account). */
  onSessionEnded?: () => void;
  /** A job was created or changed status. */
  onJob?: (job: JobView) => void;
  /** The print queue may have changed (entries added, removed, approved, started). */
  onQueue?: () => void;
  /** New console lines of a printer; with `reset` they are its whole console. */
  onConsole?: (printerId: string, lines: ConsoleLine[], reset: boolean) => void;
}

/* ---------- one shared connection ---------- */

const initialState = (): LiveState => ({ snapshots: new Map(), removed: new Set(), status: 'connecting' });

/**
 * The page and anything open over it (the start-print dialog) share one socket and one state. The first user opens
 * the socket, the last one closes it and forgets the state.
 */
let state: LiveState = initialState();
const listeners = new Set<() => void>();
const users = new Set<{ current: LiveCallbacks }>();
let disconnect: (() => void) | null = null;

function setState(next: LiveState): void {
  if (next === state) return;
  state = next;
  for (const l of listeners) l();
}
const dispatch = (action: Action) => setState(reducer(state, action));
const notify = (f: (cb: LiveCallbacks) => void) => {
  for (const u of [...users]) f(u.current);
};

/** Connects with exponential backoff (max 10 s). Returns the function that closes it for good. */
function connect(): () => void {
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let everOpened = false;
  let disposed = false;

  const open = () => {
    const socket = new WebSocket(liveUrl());
    ws = socket;
    socket.onopen = () => {
      attempt = 0;
      dispatch({ type: 'open' });
      if (everOpened) notify((cb) => cb.onReconnect?.());
      everOpened = true;
    };
    socket.onmessage = (e) => {
      const msg = parseMessage(e.data);
      if (!msg) return;
      if (msg.type === 'job') {
        const { job } = msg;
        notify((cb) => cb.onJob?.(job));
        return;
      }
      if (msg.type === 'console') {
        const { printerId, lines, reset } = msg;
        notify((cb) => cb.onConsole?.(printerId, lines, reset));
        return;
      }
      if (msg.type === 'queue') {
        notify((cb) => cb.onQueue?.());
        return;
      }
      dispatch(msg);
      if (msg.type === 'grantChanged') notify((cb) => cb.onGrantChanged?.());
    };
    socket.onclose = (e) => {
      if (disposed || ws !== socket) return;
      dispatch({ type: 'closed', everOpened });
      if (e.code === SESSION_ENDED) notify((cb) => cb.onSessionEnded?.());
      timer = setTimeout(open, backoffMs(attempt++));
    };
  };

  open();
  return () => {
    disposed = true;
    clearTimeout(timer);
    ws?.close();
  };
}

function join(user: { current: LiveCallbacks }): () => void {
  users.add(user);
  disconnect ??= connect();
  return () => {
    users.delete(user);
    if (users.size > 0) return;
    disconnect?.();
    disconnect = null;
    setState(initialState());
  };
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const getState = () => state;

/**
 * Live printer snapshots from `/api/live`. Reconnects with exponential backoff (max 10 s) and keeps the last known
 * snapshots on screen while it does. Every caller shares the one connection.
 */
export function useLiveSnapshots(callbacks: LiveCallbacks = {}): LiveState {
  const cb = useRef(callbacks);
  useEffect(() => {
    cb.current = callbacks;
  });
  useEffect(() => join(cb), []);
  return useSyncExternalStore(subscribe, getState);
}
