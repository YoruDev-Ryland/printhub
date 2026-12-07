import Fastify, { type FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import type { WebSocket } from 'ws';

/**
 * A JPEG-shaped payload (SOI … EOI) of ~100 KiB: big enough that relaying it over a socket with the
 * browser's 64 KiB inbound limit would fail with 1009.
 */
export const FAKE_JPEG: Buffer = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(100 * 1024, 0x42),
  Buffer.from([0xff, 0xd9]),
]);

export interface FakeGo2rtcOptions {
  /** Answer frame requests with 200 and an empty body (what go2rtc does when the producer fails). */
  emptyFrames?: boolean;
  /** Require HTTP basic auth with these credentials on every request and ws upgrade (401 otherwise). */
  auth?: { username: string; password: string };
}

/**
 * Stands in for go2rtc's HTTP API in tests:
 * - `PUT /api/streams?name=&src=` registers (and records) a stream,
 * - `GET /api/streams?src=` is 200 for a known stream, 404 otherwise,
 * - `GET /api/frame.jpeg?src=` serves {@link FAKE_JPEG} (404 for an unknown stream),
 * - `/api/ws?src=` echoes every frame back with the same type (text stays text, binary stays binary).
 */
export class FakeGo2rtc {
  readonly puts: { name: string; src: string }[] = [];
  readonly frameRequests: string[] = [];
  /** Requests refused for missing or wrong basic auth. */
  unauthorized = 0;
  readonly streams = new Map<string, string>();
  /** Open /api/ws sockets, with the stream they asked for. */
  readonly sockets = new Set<{ src: string; ws: WebSocket }>();
  /** Every /api/ws socket ever opened (closed ones included). */
  readonly opened: { src: string; ws: WebSocket; closed: boolean }[] = [];
  url = '';

  private constructor(
    private readonly app: FastifyInstance,
    readonly opts: FakeGo2rtcOptions,
  ) {}

  static async start(opts: FakeGo2rtcOptions = {}): Promise<FakeGo2rtc> {
    const app = Fastify();
    const fake = new FakeGo2rtc(app, opts);
    await app.register(fastifyWebsocket, { options: { maxPayload: 16 * 1024 * 1024 } });
    if (opts.auth) {
      const want = `Basic ${Buffer.from(`${opts.auth.username}:${opts.auth.password}`).toString('base64')}`;
      app.addHook('onRequest', async (req, reply) => {
        if (req.headers.authorization === want) return;
        fake.unauthorized++;
        return reply.code(401).header('www-authenticate', 'Basic realm="go2rtc"').send('Unauthorized');
      });
    }
    type Q = { Querystring: { name?: string; src?: string } };
    app.put<Q>('/api/streams', async (req, reply) => {
      const { name, src } = req.query;
      if (!name || !src) return reply.code(400).send('');
      fake.puts.push({ name, src });
      fake.streams.set(name, src);
      return reply.code(200).send('');
    });
    app.get<Q>('/api/streams', async (req, reply) => {
      const src = req.query.src ?? '';
      if (!fake.streams.has(src)) return reply.code(404).send('');
      return reply.send({ producers: [{ url: fake.streams.get(src) }] });
    });
    app.get<Q>('/api/frame.jpeg', async (req, reply) => {
      const src = req.query.src ?? '';
      fake.frameRequests.push(src);
      if (!fake.streams.has(src)) return reply.code(404).send('stream not found');
      if (fake.opts.emptyFrames) return reply.code(200).type('image/jpeg').send(Buffer.alloc(0));
      return reply.type('image/jpeg').send(FAKE_JPEG);
    });
    app.get<Q>('/api/ws', { websocket: true }, (ws, req) => {
      const src = req.query.src ?? '';
      const entry = { src, ws };
      const rec = { src, ws, closed: false };
      fake.sockets.add(entry);
      fake.opened.push(rec);
      ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
      ws.on('close', () => {
        fake.sockets.delete(entry);
        rec.closed = true;
      });
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    fake.url = address;
    return fake;
  }

  /** Forgets every stream, like a go2rtc restart. */
  restart(): void {
    this.streams.clear();
  }

  /** Sends a text message to every open /api/ws socket. */
  broadcastText(text: string): void {
    for (const { ws } of this.sockets) ws.send(text);
  }

  /** Sends a binary message to every open /api/ws socket. */
  broadcastBinary(data: Buffer): void {
    for (const { ws } of this.sockets) ws.send(data, { binary: true });
  }

  async stop(): Promise<void> {
    for (const { ws } of this.sockets) ws.terminate();
    await this.app.close();
  }
}
