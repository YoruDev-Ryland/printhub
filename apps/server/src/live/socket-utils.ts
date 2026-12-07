import type { WebSocket } from 'ws';

/**
 * Pings every `intervalMs` and terminates the socket if no pong arrived since the previous ping.
 * Returns a stop function (also called automatically when the socket closes).
 */
export function keepAlive(socket: WebSocket, intervalMs = 30_000): () => void {
  let alive = true;
  const onPong = (): void => {
    alive = true;
  };
  socket.on('pong', onPong);
  const timer = setInterval(() => {
    if (!alive) {
      stop();
      socket.terminate();
      return;
    }
    alive = false;
    socket.ping();
  }, intervalMs);
  function stop(): void {
    clearInterval(timer);
    socket.off('pong', onPong);
  }
  socket.once('close', stop);
  return stop;
}

/** Sends `data` unless the socket's outgoing buffer is over `limitBytes` (a slow client); a later snapshot supersedes it. */
export function sendLatest(socket: WebSocket, data: string, limitBytes = 1_048_576): boolean {
  if (socket.bufferedAmount > limitBytes) return false;
  socket.send(data);
  return true;
}

/**
 * Sets the inbound message limit of one accepted socket. @fastify/websocket runs a single ws server for every
 * route, so its `maxPayload` (64 KiB, for browser sockets) applies to all of them; the plugin has no per-route
 * option and refuses a second server. Agent sockets carry camera frames and video segments, so their routes
 * raise the limit here, right after the upgrade and before any data is read. This touches ws's receiver
 * (private, stable since ws 1.x); a test fails if that ever changes, and this throws rather than silently
 * keeping the small limit.
 */
export function setMaxPayload(socket: WebSocket, bytes: number): void {
  const receiver = (socket as unknown as { _receiver?: { _maxPayload?: unknown } })._receiver;
  if (!receiver || typeof receiver._maxPayload !== 'number') {
    throw new Error('Cannot set the inbound message limit of this socket (ws internals changed)');
  }
  receiver._maxPayload = bytes;
}
