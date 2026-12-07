import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import tls, { type TLSSocket } from 'node:tls';
import { PrintStartError } from '../driver.js';
import { bambuTlsOptions, isCertificateError, peerCnMatches } from './client.js';
import type { BambuTlsOptions } from './ftps.js';

const TUNNEL_PORT = 6000;
const CONNECT_TIMEOUT_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 3_000;
/** From the upload init to the final reply: the longest the socket may go without progress. */
const TRANSFER_TIMEOUT_MS = 120_000;
const HEADER = 16;
/** A reply is a few hundred bytes of JSON: a larger frame is a protocol error, never buffered. */
const MAX_PAYLOAD = 16 * 1024 * 1024;
const MIN_CHUNK = 1024;
const MAX_CHUNK = 64 * 1024 * 1024;
const DEFAULT_CHUNK_KIB = 255;
const MAX_PROGRESS_FRAMES = 32;

const LOGIN_REQ = 0x0101013f;
const LOGIN_ACK = 0x0001013f;
const CTRL_REQ = 0x0102013f;
const CTRL_REPLY = 0x0002013f;
const MTYPE_SETUP = 12291;
const MTYPE_CTRL = 12289;
const CMD_UPLOAD = 5;
const CMD_ABILITY = 7;
const SEQ_ABILITY = 1;
const SEQ_UPLOAD = 2;
const RESULT_OK = 0;
const RESULT_CONTINUE = 1;
const RESULT_STORAGE_FULL = 20;
const RESULT_FILE_EXISTS = 19;
const RESULT_MD5 = 23;

const FILE_GONE = 'The file is no longer available on the Printhub server';
const UPLOAD_FAILED = 'The upload to the printer failed. Try again';
const STALLED = 'The printer stopped answering during the upload. Try again';
const RESUME = 'The printer asked to resume an earlier upload. Try again';
const DAMAGED = 'The file was damaged on the way to the printer. Try again';
const FULL = "The printer's storage is full";

/** The TunnelUnavailableError reason for a certificate that failed verification or doesn't name the serial. */
export const TUNNEL_CERTIFICATE_REASON = 'certificate not verified';

/** The tunnel isn't there or refused us before any file data was sent: safe to fall back to USB. */
export class TunnelUnavailableError extends Error {
  /** Short and secret-free, e.g. "login refused", "connect: ECONNREFUSED". */
  readonly reason: string;
  /**
   * The printer answered and refused (login nack or a camera port, setup refused, no "emmc", init refused): trying
   * again will not help until its firmware changes. False for transient failures (connect, TLS, EOF, timeouts).
   */
  readonly definitive: boolean;
  constructor(reason: string, definitive = false) {
    super(`The printer's file tunnel is unavailable (${reason})`);
    this.name = 'TunnelUnavailableError';
    this.reason = reason;
    this.definitive = definitive;
  }
}

class TunnelProtocolError extends Error {}
class Timeout extends Error {}
class Closed extends Error {}
class Aborted extends Error {}

export interface TunnelFrame {
  magic: number;
  seq: number;
  payload: Buffer;
}

/** Cuts a byte stream into frames: copes with frames split across reads and several frames in one read. */
export class FrameSplitter {
  private chunks: Buffer[] = [];
  private length = 0;

  push(data: Buffer): TunnelFrame[] {
    this.chunks.push(data);
    this.length += data.length;
    const out: TunnelFrame[] = [];
    while (this.length >= HEADER) {
      const head = this.chunks[0]!.length >= HEADER ? this.chunks[0]! : this.flatten();
      const len = head.readUInt32LE(0);
      if (len > MAX_PAYLOAD) throw new TunnelProtocolError('frame too large');
      if (this.length < HEADER + len) break;
      const buf = this.flatten();
      out.push({ magic: buf.readUInt32LE(4), seq: buf.readUInt32LE(8), payload: Buffer.from(buf.subarray(HEADER, HEADER + len)) });
      const rest = buf.subarray(HEADER + len);
      this.chunks = rest.length > 0 ? [rest] : [];
      this.length = rest.length;
    }
    return out;
  }

  private flatten(): Buffer {
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)];
    return this.chunks[0]!;
  }
}

const SEPARATOR = Buffer.from('\n\n');

/** Header + `payload`; `trailing` more payload bytes follow in a separate write. */
function encodeFrame(magic: number, seq: number, payload: Buffer, trailing = 0): Buffer {
  const head = Buffer.alloc(HEADER);
  head.writeUInt32LE(payload.length + trailing, 0);
  head.writeUInt32LE(magic, 4);
  head.writeUInt32LE(seq >>> 0, 8);
  return Buffer.concat([head, payload]);
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The JSON at the start of a payload (binary may follow after `\n\n`), or null. */
function payloadJson(payload: Buffer): Obj | null {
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
      try {
        const v: unknown = JSON.parse(payload.subarray(0, i + 1).toString('utf8'));
        return isObj(v) ? v : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** One TLS connection: buffers incoming frames passively, and fails every wait once it is closed, timed out or aborted. */
class Session {
  private readonly splitter = new FrameSplitter();
  private readonly frames: TunnelFrame[] = [];
  private failure: Error | null = null;
  private secured = false;
  private wake: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private idleMs = 0;
  private seq = 1;

  constructor(readonly socket: TLSSocket) {
    socket.on('secureConnect', () => {
      this.secured = true;
      this.notify();
    });
    socket.on('data', (data: Buffer) => {
      try {
        this.frames.push(...this.splitter.push(data));
      } catch (err) {
        this.fail(err as Error);
      }
      this.notify();
    });
    socket.on('drain', () => this.notify());
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => this.fail(new Closed('closed')));
  }

  fail(err: Error): void {
    this.failure ??= err;
    clearTimeout(this.timer);
    this.socket.destroy();
    this.notify();
  }

  /** Fail with Timeout unless `ms` passes with progress; `idle` re-arms it on every flushed write and on touch(). */
  deadline(ms: number, idle = false): void {
    this.idleMs = idle ? ms : 0;
    clearTimeout(this.timer);
    if (this.failure) return;
    this.timer = setTimeout(() => this.fail(new Timeout('timeout')), ms);
  }

  touch(): void {
    if (this.idleMs > 0) this.deadline(this.idleMs, true);
  }

  close(): void {
    clearTimeout(this.timer);
    this.socket.destroy();
  }

  async secure(): Promise<void> {
    while (!this.secured) await this.waitFor();
  }

  /** The next frame. Frames that arrived before a close or reset are still delivered; an abort or timeout wins at once. */
  async next(): Promise<TunnelFrame> {
    for (;;) {
      if (this.failure instanceof Aborted || this.failure instanceof Timeout) throw this.failure;
      const f = this.frames.shift();
      if (f) return f;
      await this.waitFor();
    }
  }

  /** A queued frame matching `pred`, without waiting. */
  queued(pred: (f: TunnelFrame) => boolean): TunnelFrame | undefined {
    return this.frames.find(pred);
  }

  /** Write one frame (seq +1), waiting for 'drain' when the socket's buffer is full. */
  async send(magic: number, payload: Buffer, binary?: Buffer): Promise<void> {
    if (this.failure) throw this.failure;
    const flushed = (): void => this.touch();
    let ok: boolean;
    if (binary) {
      // Header + JSON + "\n\n", then the bytes as they are: no copy of the chunk.
      const head = encodeFrame(magic, this.seq++, Buffer.concat([payload, SEPARATOR]), binary.length);
      this.socket.write(head);
      ok = this.socket.write(binary, flushed);
    } else {
      ok = this.socket.write(encodeFrame(magic, this.seq++, payload), flushed);
    }
    while (!ok && this.socket.writableNeedDrain && !this.failure) await this.waitFor();
    if (this.failure) throw this.failure;
  }

  sendJson(json: Obj, binary?: Buffer): Promise<void> {
    return this.send(CTRL_REQ, Buffer.from(JSON.stringify(json)), binary);
  }

  private waitFor(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve) => (this.wake = resolve));
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}

/** A CTRL reply frame's JSON, or null for any other frame. */
const ctrlJson = (f: TunnelFrame): Obj | null => (f.magic === CTRL_REPLY ? payloadJson(f.payload) : null);

/** Read frames until a CTRL reply's JSON matches `pred` (other frames, stale replies and notifies are skipped). */
async function reply(s: Session, pred: (json: Obj) => boolean): Promise<Obj> {
  for (;;) {
    const json = ctrlJson(await s.next());
    if (json && pred(json)) return json;
  }
}

const isUpload = (json: Obj): boolean => json.cmdtype === CMD_UPLOAD && json.sequence === SEQ_UPLOAD;

/** A final upload reply that is not success, as the user sees it. */
function finalError(result: unknown): PrintStartError {
  if (result === RESULT_MD5) return new PrintStartError(DAMAGED);
  if (result === RESULT_STORAGE_FULL) return new PrintStartError(FULL);
  return new PrintStartError(`The printer refused the file (code ${typeof result === 'number' ? result : '?'})`);
}

/** Why the tunnel is unavailable, from an error before the upload was accepted. Never the host, serial or code. */
function unavailableReason(err: unknown, phase: string): string {
  if (err instanceof Timeout) return `timeout during ${phase}`;
  if (err instanceof Closed) return `closed during ${phase}`;
  if (err instanceof TunnelProtocolError) return `protocol error during ${phase}`;
  const code = (err as { code?: unknown } | null)?.code;
  if (isCertificateError(code)) return TUNNEL_CERTIFICATE_REASON;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? `${phase}: ${code}` : `${phase} failed`;
}

/**
 * Upload a file to the printer's internal storage ("emmc") through the port-6000 file tunnel, with OBN's
 * framing. One connection per upload: login, setup, ability, init, then every chunk back-to-back (never waiting for a
 * reply in between), then one final reply. Before the init is accepted every failure is a TunnelUnavailableError;
 * after it, a PrintStartError. An abort rejects PrintStartError('Cancelled') at once. The socket is always destroyed.
 */
export async function uploadToInternal(
  tlsOpts: BambuTlsOptions,
  accessCode: string,
  localPath: string,
  remoteName: string,
  signal: AbortSignal,
  opts: { /** From init to the final reply, the longest time without progress; default 120 s. Tests only. */ transferTimeoutMs?: number } = {},
): Promise<void> {
  if (signal.aborted) throw new PrintStartError('Cancelled');
  let size: number;
  try {
    const st = await stat(localPath);
    if (!st.isFile()) throw new Error('not a file');
    size = st.size;
  } catch {
    throw new PrintStartError(FILE_GONE);
  }
  if (signal.aborted) throw new PrintStartError('Cancelled');

  let s: Session | null = null;
  const onAbort = (): void => s?.fail(new Aborted('aborted'));
  signal.addEventListener('abort', onAbort, { once: true });
  let phase = 'connect';
  let accepted = false;
  try {
    s = new Session(tls.connect({ ...bambuTlsOptions(tlsOpts), port: tlsOpts.port ?? TUNNEL_PORT }));
    s.deadline(CONNECT_TIMEOUT_MS);
    await s.secure();
    // With verifyCertificate false Node does not enforce the CN: check it before the access code is sent.
    if (!peerCnMatches(s.socket, tlsOpts.serial)) throw new TunnelUnavailableError(TUNNEL_CERTIFICATE_REASON);

    phase = 'login';
    s.deadline(HANDSHAKE_TIMEOUT_MS);
    const login = Buffer.alloc(16);
    login.write('bblp', 0, 8, 'latin1');
    login.write(accessCode, 8, 8, 'latin1');
    await s.send(LOGIN_REQ, login);
    const ack = await s.next();
    if (ack.magic !== LOGIN_ACK || ack.payload.length === 0 || ack.payload.some((b) => b !== 0)) {
      throw new TunnelUnavailableError('login refused', true);
    }

    phase = 'setup';
    s.deadline(HANDSHAKE_TIMEOUT_MS);
    const pid = randomBytes(4).toString('hex');
    await s.sendJson({ sequence: 0, mtype: MTYPE_SETUP, req: { t_av: 0, mtype: MTYPE_CTRL, peer_t: 3, pid, ver: '' } });
    const setup = await reply(s, (j) => j.mtype === MTYPE_SETUP);
    if (setup.result !== RESULT_OK) throw new TunnelUnavailableError('setup refused', true);

    phase = 'ability';
    s.deadline(HANDSHAKE_TIMEOUT_MS);
    await s.sendJson({ mtype: MTYPE_CTRL, cmdtype: CMD_ABILITY, sequence: SEQ_ABILITY, req: { api_version: 3, peer: 'studio', peer_t: 3 } });
    const ability = await reply(s, (j) => j.cmdtype === CMD_ABILITY && j.sequence === SEQ_ABILITY);
    const r = isObj(ability.reply) ? ability.reply : {};
    const storages = Array.isArray(r.upload_storage) ? r.upload_storage : Array.isArray(r.storage) ? r.storage : [];
    if (ability.result !== RESULT_OK || !storages.includes('emmc')) throw new TunnelUnavailableError('no internal storage', true);

    phase = 'init';
    s.deadline(opts.transferTimeoutMs ?? TRANSFER_TIMEOUT_MS, true);
    await s.sendJson({ mtype: MTYPE_CTRL, cmdtype: CMD_UPLOAD, sequence: SEQ_UPLOAD, req: { type: 'model', storage: 'emmc', path: remoteName, total: size } });
    const init = await reply(s, isUpload);
    if (init.result === RESULT_STORAGE_FULL) throw new PrintStartError(FULL);
    if (init.result !== RESULT_CONTINUE && init.result !== RESULT_FILE_EXISTS) {
      throw new TunnelUnavailableError(`init refused (${typeof init.result === 'number' ? init.result : '?'})`, true);
    }
    accepted = true;
    const ir = isObj(init.reply) ? init.reply : {};
    if (ir.offset !== 0) throw new PrintStartError(typeof ir.offset === 'number' ? RESUME : UPLOAD_FAILED);
    const kib = typeof ir.chunk_size === 'number' && Number.isFinite(ir.chunk_size) ? ir.chunk_size : DEFAULT_CHUNK_KIB;
    const chunkSize = Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, Math.floor(kib) * 1024));

    phase = 'upload';
    s.touch();
    try {
      await sendChunks(s, localPath, size, chunkSize, signal);
    } catch (err) {
      // The printer may have said why before it closed (-9203 on a pipelining violation).
      const early = s.queued((f) => {
        const j = ctrlJson(f);
        return j !== null && isUpload(j) && j.result !== RESULT_CONTINUE;
      });
      const result = early && ctrlJson(early)?.result;
      if (!signal.aborted && early && result !== RESULT_OK && result !== RESULT_FILE_EXISTS) throw finalError(result);
      throw err;
    }

    let progress = 0;
    for (;;) {
      const fin = await reply(s, isUpload);
      if (fin.result === RESULT_OK || fin.result === RESULT_FILE_EXISTS) return;
      if (fin.result !== RESULT_CONTINUE) throw finalError(fin.result);
      if (++progress > MAX_PROGRESS_FRAMES) throw new PrintStartError(UPLOAD_FAILED);
      s.touch();
    }
  } catch (err) {
    if (signal.aborted) throw new PrintStartError('Cancelled');
    if (err instanceof PrintStartError || err instanceof TunnelUnavailableError) throw err;
    if (!accepted) throw new TunnelUnavailableError(unavailableReason(err, phase));
    if (err instanceof Timeout) throw new PrintStartError(STALLED);
    throw new PrintStartError(UPLOAD_FAILED);
  } finally {
    signal.removeEventListener('abort', onAbort);
    s?.close();
  }
}

/** Stream the file from disk as `chunkSize` fragments, written back-to-back; the last one carries the file's MD5. */
async function sendChunks(s: Session, localPath: string, size: number, chunkSize: number, signal: AbortSignal): Promise<void> {
  const md5 = createHash('md5');
  let fragId = 0;
  let offset = 0;
  const sendChunk = async (data: Buffer): Promise<void> => {
    md5.update(data);
    const last = offset + data.length === size;
    const req: Obj = { frag_id: fragId, offset, size: data.length };
    if (last) req.file_md5 = md5.digest('hex');
    await s.sendJson({ mtype: MTYPE_CTRL, cmdtype: CMD_UPLOAD, sequence: SEQ_UPLOAD, req }, data);
    fragId += 1;
    offset += data.length;
  };
  if (size === 0) return sendChunk(Buffer.alloc(0));

  const stream = createReadStream(localPath, { start: 0, end: size - 1, highWaterMark: Math.min(chunkSize, 1024 * 1024), signal });
  let parts: Buffer[] = [];
  let partsLen = 0;
  try {
    for await (const piece of stream as AsyncIterable<Buffer>) {
      parts.push(piece);
      partsLen += piece.length;
      while (partsLen >= chunkSize) {
        const all = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
        await sendChunk(all.subarray(0, chunkSize));
        const rest = all.subarray(chunkSize);
        parts = rest.length > 0 ? [rest] : [];
        partsLen = rest.length;
      }
    }
  } catch (err) {
    if (s.socket.destroyed || signal.aborted) throw err;
    throw new PrintStartError(FILE_GONE);
  } finally {
    stream.destroy();
  }
  if (partsLen > 0) await sendChunk(Buffer.concat(parts));
  // The file shrank while it was read: the printer would wait for bytes that never come.
  if (offset !== size) throw new PrintStartError(FILE_GONE);
}
