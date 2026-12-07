import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import tls, { type TLSSocket } from 'node:tls';

export interface FakeBambuTunnelOptions {
  model: 'H2C' | 'P2S'; // picks the server certificate (CN = the model's fake serial), as in FakeBambu
  accessCode?: string; // default '12345678'
  port?: number; // 0 = random
  /**
   * 'connection': nothing listens on the port (ECONNREFUSED). 'auth': every login is closed without an ack, as a wrong
   * access code is. 'no-ack': the login is never answered and the connection stays open. 'camera': an A1/P1 camera
   * port, which answers the login with the 24-byte `0x0003013F` reject and closes. 'nack': the ack carries a
   * non-zero payload. 'empty-ack': the ack has no payload at all. Changeable later with setRefuse().
   */
  refuse?: 'connection' | 'auth' | 'no-ack' | 'camera' | 'nack' | 'empty-ack';
  /** The ability reply's `upload_storage`; default ['emmc', 'udisk']. */
  uploadStorage?: string[];
  /** The init reply's `chunk_size` in KiB; default 255. */
  chunkSizeKiB?: number;
  /** The init reply's `offset`; default 0. Not always a number, to test the client's check; 'omit' leaves it out. */
  resumeOffset?: unknown;
  /** Answer init with this result instead of 1 (or 19 for an existing name). */
  initResult?: number;
  /** Answer the last chunk with this result instead of checking the MD5. */
  finalResult?: number;
  /** Flip a byte of what arrives, so the MD5 check fails (23). */
  corrupt?: boolean;
  /**
   * The P2S pipelining rule: if no chunk arrives within this many ms while bytes remain, answer `result -9203` and
   * close. Off by default.
   */
  pipelineGapMs?: number;
  /** Send a stale frame (another sequence, and a notify) before every reply, to test the client's filtering. */
  staleFrames?: boolean;
  /** Before every CTRL reply, send a misleading copy (result 99, empty reply) under the login-ack magic. */
  decoys?: boolean;
  /** Destroy the connection after this many fragments. */
  dropAfterFrags?: number;
  /** Answer the login ack with a frame header announcing a 4 GiB payload. */
  hostileFrame?: boolean;
  /** Stop reading from the socket after this many fragments (the client's writes then back up). */
  pauseAfterFrags?: number;
  /** Runs after the last chunk is stored and before the final reply. */
  beforeFinal?: () => Promise<void> | void;
}

/** A received CTRL frame: its JSON, and the length of the binary part after `\n\n`. */
export interface TunnelFrameLog {
  seq: number;
  json: Record<string, unknown>;
  binaryBytes: number;
}

const FIXTURES = new URL('../fixtures/bambu/', import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, FIXTURES), 'utf8');

const LOGIN_REQ = 0x0101013f;
const LOGIN_ACK = 0x0001013f;
const CTRL_REQ = 0x0102013f;
const CTRL_REPLY = 0x0002013f;
const CAMERA_REJECT = 0x0003013f;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function frame(magic: number, seq: number, payload: Buffer): Buffer {
  const h = Buffer.alloc(16);
  h.writeUInt32LE(payload.length, 0);
  h.writeUInt32LE(magic, 4);
  h.writeUInt32LE(seq >>> 0, 8);
  return Buffer.concat([h, payload]);
}

/** JSON then optional `\n\n` + binary: find the JSON's closing brace (string-aware). */
function split(payload: Buffer): { json: string; binary: Buffer } {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < payload.length; i++) {
    const c = payload[i]!;
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b) depth++;
    else if (c === 0x7d && --depth === 0) {
      const rest = payload.subarray(i + 1);
      return { json: payload.subarray(0, i + 1).toString('utf8'), binary: rest.subarray(rest[0] === 0x0a && rest[1] === 0x0a ? 2 : 0) };
    }
  }
  return { json: payload.toString('utf8'), binary: Buffer.alloc(0) };
}

/**
 * A stand-in for the port-6000 file tunnel of a Bambu H2/P2S printer (test and dev use only): implicit
 * TLS, login, setup, ability, and the pipelined `FILE_UPLOAD` to "emmc". LIST_INFO and FILE_DEL are not served.
 */
export class FakeBambuTunnel {
  /** Uploaded files by name. */
  readonly files = new Map<string, Buffer>();
  /** Every CTRL frame received, in order, across sessions. */
  readonly frames: TunnelFrameLog[] = [];
  /** The raw login frames received (they carry the access code: never print them). */
  readonly logins: Buffer[] = [];
  /** TLS sessions accepted. */
  sessions = 0;
  openSessions = 0;
  peakSessions = 0;

  private readonly sockets = new Set<TLSSocket>();
  private readonly paused = new Set<TLSSocket>();
  private boundPort = 0;

  private constructor(
    private opts: FakeBambuTunnelOptions,
    private readonly server: tls.Server | null,
  ) {}

  static async start(opts: FakeBambuTunnelOptions): Promise<FakeBambuTunnel> {
    if (opts.refuse === 'connection') {
      // A port that was free a moment ago and is closed now.
      const probe = createServer();
      await new Promise<void>((r) => probe.listen(opts.port ?? 0, '127.0.0.1', () => r()));
      const port = (probe.address() as { port: number }).port;
      await new Promise<void>((r) => probe.close(() => r()));
      const fake = new FakeBambuTunnel(opts, null);
      fake.boundPort = port;
      return fake;
    }
    const m = opts.model.toLowerCase();
    const server = tls.createServer({ key: read(`tls/server-${m}.key`), cert: read(`tls/server-${m}.pem`), maxVersion: 'TLSv1.2' });
    server.on('tlsClientError', () => undefined);
    const fake = new FakeBambuTunnel(opts, server);
    server.on('secureConnection', (s) => fake.onSession(s));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
    });
    fake.boundPort = (server.address() as { port: number }).port;
    return fake;
  }

  get port(): number {
    return this.boundPort;
  }

  /** Change how later logins are answered ('connection' cannot be switched on or off after start). */
  setRefuse(refuse: FakeBambuTunnelOptions['refuse']): void {
    this.opts = { ...this.opts, refuse };
  }

  /** Read again from sockets paused by `pauseAfterFrags` (what arrives is dropped), so their close is seen. */
  resumeReading(): void {
    for (const s of this.paused) s.resume();
    this.paused.clear();
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    const server = this.server;
    if (server) await new Promise<void>((r) => server.close(() => r()));
  }

  private onSession(socket: TLSSocket): void {
    this.sockets.add(socket);
    this.sessions += 1;
    this.openSessions += 1;
    this.peakSessions = Math.max(this.peakSessions, this.openSessions);
    socket.on('error', () => undefined);
    socket.once('close', () => {
      this.sockets.delete(socket);
      this.openSessions -= 1;
    });

    let buf = Buffer.alloc(0);
    let loggedIn = false;
    let paused = false;
    let seq = 1000;
    let upload: { name: string; total: number; parts: Buffer[]; received: number; nextFrag: number; gap?: NodeJS.Timeout } | null = null;
    let queue = Promise.resolve();
    const send = (magic: number, json: Obj | Buffer): void => {
      if (socket.destroyed) return;
      socket.write(frame(magic, seq++, Buffer.isBuffer(json) ? json : Buffer.from(JSON.stringify(json))));
    };
    const reply = (json: Obj): void => {
      if (this.opts.staleFrames) {
        send(CTRL_REPLY, { cmdtype: json.cmdtype, mtype: 12289, sequence: 99, result: 0, reply: {} });
        send(CTRL_REPLY, { cmdtype: 0x100, mtype: 12289, sequence: 0, result: 0, reply: {} });
      }
      if (this.opts.decoys) send(LOGIN_ACK, { ...json, result: 99, reply: {} });
      send(CTRL_REPLY, json);
    };
    const armGap = (): void => {
      const gap = this.opts.pipelineGapMs;
      if (!upload || gap === undefined) return;
      clearTimeout(upload.gap);
      upload.gap = setTimeout(() => {
        reply({ cmdtype: 5, mtype: 12289, sequence: 2, result: -9203 });
        socket.end();
      }, gap);
    };

    socket.on('data', (chunk: Buffer) => {
      if (paused) return;
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 16) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 16 + len) break;
        const magic = buf.readUInt32LE(4);
        const fseq = buf.readUInt32LE(8);
        const raw = buf.subarray(0, 16 + len);
        const payload = buf.subarray(16, 16 + len);
        buf = buf.subarray(16 + len);
        queue = queue.then(() => handle(magic, fseq, Buffer.from(raw), Buffer.from(payload)));
      }
    });
    socket.once('close', () => clearTimeout(upload?.gap));

    const handle = async (magic: number, fseq: number, raw: Buffer, payload: Buffer): Promise<void> => {
      if (socket.destroyed || paused) return;
      if (!loggedIn) {
        if (magic !== LOGIN_REQ) return void socket.destroy();
        this.logins.push(raw);
        const refuse = this.opts.refuse;
        if (refuse === 'no-ack') return;
        if (refuse === 'nack') return send(LOGIN_ACK, Buffer.from([1, 0, 0, 0]));
        if (refuse === 'camera') {
          send(CAMERA_REJECT, Buffer.from([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]));
          return void socket.end();
        }
        const user = payload.subarray(0, 8).toString('latin1').replace(/\0+$/, '');
        const code = payload.subarray(8, 16).toString('latin1').replace(/\0+$/, '');
        if (refuse === 'auth' || payload.length !== 16 || user !== 'bblp' || code !== (this.opts.accessCode ?? '12345678')) {
          return void socket.end();
        }
        loggedIn = true;
        send(LOGIN_ACK, Buffer.alloc(refuse === 'empty-ack' ? 0 : 4));
        if (this.opts.hostileFrame) {
          const h = Buffer.alloc(16);
          h.writeUInt32LE(0xffffffff, 0);
          h.writeUInt32LE(CTRL_REPLY, 4);
          socket.write(h);
        }
        return;
      }
      if (magic !== CTRL_REQ) return;
      const { json: text, binary } = split(payload);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return;
      }
      if (!isObj(json)) return;
      this.frames.push({ seq: fseq, json, binaryBytes: binary.length });
      const req = isObj(json.req) ? json.req : {};

      if (json.mtype === 12291) return reply({ mtype: 12291, sequence: 0, result: 0, reply: {} });
      if (json.cmdtype === 7) {
        if (req.api_version !== 3) return reply({ cmdtype: 7, mtype: 12289, sequence: json.sequence, result: 2 });
        const storage = this.opts.uploadStorage ?? ['emmc', 'udisk'];
        return reply({ cmdtype: 7, mtype: 12289, sequence: json.sequence, result: 0, reply: { api_version: 3, storage, upload_storage: storage } });
      }
      if (json.cmdtype !== 5) return reply({ cmdtype: json.cmdtype, mtype: 12289, sequence: json.sequence, result: 2 });

      if (req.type === 'model') {
        const name = String(req.path);
        const result = this.opts.initResult ?? (this.files.has(name) ? 19 : 1);
        if (result === 1 || result === 19) {
          upload = { name, total: Number(req.total), parts: [], received: 0, nextFrag: 0 };
          armGap();
        }
        return reply({ cmdtype: 5, mtype: 12289, sequence: json.sequence, result, reply: { chunk_size: this.opts.chunkSizeKiB ?? 255, ...(this.opts.resumeOffset === 'omit' ? {} : { offset: this.opts.resumeOffset ?? 0 }) } });
      }
      if (!upload) return reply({ cmdtype: 5, mtype: 12289, sequence: json.sequence, result: 2 });
      const fail = (result: number): void => {
        clearTimeout(upload?.gap);
        upload = null;
        reply({ cmdtype: 5, mtype: 12289, sequence: json.sequence, result });
      };
      if (req.frag_id !== upload.nextFrag || req.offset !== upload.received || req.size !== binary.length) return fail(2);
      upload.parts.push(binary);
      upload.received += binary.length;
      upload.nextFrag += 1;
      if (upload.nextFrag === this.opts.dropAfterFrags) return void socket.destroy();
      if (upload.nextFrag === this.opts.pauseAfterFrags) {
        paused = true;
        socket.pause();
        this.paused.add(socket);
        return;
      }
      if (upload.received < upload.total) {
        if (req.file_md5 !== undefined) return fail(2);
        return armGap();
      }
      clearTimeout(upload.gap);
      const data = Buffer.concat(upload.parts);
      if (this.opts.corrupt && data.length > 0) data[0] = data[0]! ^ 0xff;
      const done = upload;
      upload = null;
      if (done.received !== done.total) return fail(12);
      await this.opts.beforeFinal?.();
      if (this.opts.finalResult !== undefined) return reply({ cmdtype: 5, mtype: 12289, sequence: json.sequence, result: this.opts.finalResult });
      if (createHash('md5').update(data).digest('hex') !== req.file_md5) return reply({ cmdtype: 5, mtype: 12289, sequence: json.sequence, result: 23 });
      this.files.set(done.name, data);
      reply({ cmdtype: 5, mtype: 12289, sequence: json.sequence, result: 0 });
    };
  }
}
