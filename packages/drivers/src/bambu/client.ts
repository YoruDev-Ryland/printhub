import { randomBytes } from 'node:crypto';
import tls, { type ConnectionOptions, type PeerCertificate, type TLSSocket } from 'node:tls';
import { MqttClient, type IClientOptions } from 'mqtt';

/** The printer refused the access code (CONNACK 4 or 5). */
export class BambuAuthError extends Error {
  constructor() {
    super('The printer rejected the access code');
    this.name = 'BambuAuthError';
  }
}

/** The printer's certificate did not verify, or its CN is not the printer's serial. */
export class BambuTlsError extends Error {
  constructor(detail: string) {
    super(`The printer's certificate could not be verified (${detail})`);
    this.name = 'BambuTlsError';
  }
}

/** The printer answered a request with `result: "failed"`. `signing` = the reason says the message failed verification. */
export class BambuCommandRefused extends Error {
  readonly signing: boolean;
  constructor(command: string, reason: string) {
    super(`The printer refused "${command}"${reason ? `: ${reason}` : ''}`);
    this.name = 'BambuCommandRefused';
    this.signing = /verify/i.test(reason);
  }
}

/** The connection closed while a request was waiting for its reply. */
export class BambuConnectionLost extends Error {
  constructor() {
    super('Connection to the printer closed');
    this.name = 'BambuConnectionLost';
  }
}

export interface BambuMqttOptions {
  host: string;
  /** Default 8883. */
  port?: number;
  serial: string;
  accessCode: string;
  /** PEM CA certificates the printer's certificate must chain to. */
  ca: string;
  /** false: accept any chain, but still require the certificate's CN to be the serial. */
  verifyCertificate: boolean;
  /** How long request() waits for the printer's reply. Default 5000. */
  replyTimeoutMs?: number;
}

type Obj = Record<string, unknown>;
type Body = Record<string, Record<string, unknown>>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const KEEPALIVE_S = 30;
const DEFAULT_PORT = 8883;
const DEFAULT_REPLY_TIMEOUT_MS = 5_000;
/** Marks the error our own CN check raises, so it is reported as a certificate failure. */
const CN_MISMATCH = 'ERR_BAMBU_CN_MISMATCH';
/** OpenSSL/Node certificate verification error codes (UNABLE_TO_VERIFY_LEAF_SIGNATURE, SELF_SIGNED_CERT_IN_CHAIN, …). */
const CERT_ERROR = /CERT|ISSUER|SELF_SIGNED|LEAF_SIGNATURE|INVALID_CA|CHAIN|ALTNAME|PATH_LENGTH|INVALID_PURPOSE/;

function cnMismatch(): Error {
  // Never put the serial or the certificate's CN (also a serial) in the message.
  return Object.assign(new Error("the certificate's CN is not the printer's serial"), { code: CN_MISMATCH });
}

/**
 * TLS options for every Bambu port (MQTT 8883, FTPS 990): the vendored CAs, SNI = the serial, TLS 1.2 at most, and a
 * CN check against the serial. With `verifyCertificate` false Node does not enforce checkServerIdentity: callers must
 * also check `peerCnMatches()` once the handshake is done, before sending anything.
 */
export function bambuTlsOptions(o: { host: string; serial: string; ca: string; verifyCertificate: boolean }): ConnectionOptions {
  return {
    host: o.host,
    ca: o.ca,
    servername: o.serial, // Node sends no SNI for an IP literal; the printer wants its serial
    maxVersion: 'TLSv1.2', // the P2S never answers a TLS 1.3 ClientHello
    rejectUnauthorized: o.verifyCertificate,
    checkServerIdentity: (_host: string, cert: PeerCertificate) => (cert.subject?.CN === o.serial ? undefined : cnMismatch()),
  };
}

/** The connected socket's certificate CN is the printer's serial. */
export function peerCnMatches(socket: TLSSocket, serial: string): boolean {
  return socket.getPeerCertificate().subject?.CN === serial;
}

/** A TLS error code means the certificate failed verification (also our own CN check). */
export function isCertificateError(code: unknown): boolean {
  return code === CN_MISMATCH || (typeof code === 'string' && CERT_ERROR.test(code));
}

interface Pending {
  kind: string;
  command: string;
  resolve(r: 'success' | 'no-reply'): void;
  reject(e: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One MQTT connection to a Bambu Lab printer in LAN mode. No automatic reconnect: the owner decides when to retry.
 * Errors never carry the serial or the access code.
 */
export class BambuMqtt {
  private client: MqttClient | null = null;
  private seq = 0;
  private closed = false;
  private connected = false;
  private readonly reportCbs = new Set<(msg: Obj) => void>();
  private readonly closeCbs = new Set<() => void>();
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly opts: BambuMqttOptions) {}

  private get reportTopic(): string {
    return `device/${this.opts.serial}/report`;
  }
  private get requestTopic(): string {
    return `device/${this.opts.serial}/request`;
  }

  connect(): Promise<void> {
    if (this.client) throw new Error('BambuMqtt.connect() may be called once');
    const { host, port = DEFAULT_PORT, serial, accessCode, ca, verifyCertificate } = this.opts;

    const options: IClientOptions = {
      protocolVersion: 4,
      username: 'bblp',
      password: accessCode,
      clientId: `printhub_${randomBytes(6).toString('hex')}`,
      clean: true,
      keepalive: KEEPALIVE_S,
      reconnectPeriod: 0,
    };
    // Our own TLS stream: MQTT.js's builder swallows errors when rejectUnauthorized is false, and the CN check must
    // hold in both modes.
    const client = new MqttClient(() => {
      const socket = tls.connect({ ...bambuTlsOptions({ host, serial, ca, verifyCertificate }), port });
      // With rejectUnauthorized false Node computes but does not enforce checkServerIdentity: enforce the CN here.
      socket.once('secureConnect', () => {
        if (!peerCnMatches(socket, serial)) socket.destroy(cnMismatch());
      });
      return socket;
    }, options);
    this.client = client;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        this.close();
        reject(err);
      };
      client.on('error', (err: Error & { code?: unknown }) => {
        if (this.connected) return; // after connect, a failure surfaces as 'close'
        const code = typeof err.code === 'string' || typeof err.code === 'number' ? err.code : undefined;
        if (code === 4 || code === 5) return fail(new BambuAuthError());
        if (code === CN_MISMATCH) return fail(new BambuTlsError("the certificate's CN is not the printer's serial"));
        if (typeof code === 'string' && CERT_ERROR.test(code)) return fail(new BambuTlsError(code));
        fail(new Error(`Could not connect to the printer (${code ?? 'connection failed'})`));
      });
      client.on('close', () => {
        if (!settled) return fail(new Error('Could not connect to the printer (connection closed)'));
        this.onClosed();
      });
      client.on('message', (topic, payload) => this.onMessage(topic, payload));
      client.once('connect', () => {
        client.subscribe(this.reportTopic, { qos: 0 }, (err) => {
          if (err) return fail(new Error('Could not subscribe to the printer reports'));
          if (settled) return;
          settled = true;
          this.connected = true;
          resolve();
        });
      });
      if (this.closed) fail(new Error('Closed'));
    });
  }

  onReport(cb: (msg: Record<string, unknown>) => void): () => void {
    this.reportCbs.add(cb);
    return () => {
      this.reportCbs.delete(cb);
    };
  }

  onClose(cb: () => void): () => void {
    this.closeCbs.add(cb);
    return () => {
      this.closeCbs.delete(cb);
    };
  }

  /** Publish without waiting for a reply (pushall, get_version). Adds `sequence_id`; returns it. */
  send(body: Body): string {
    const [kind, inner] = Object.entries(body)[0] ?? [];
    if (!kind || !inner) throw new Error('Empty request');
    const client = this.client;
    if (!client || !this.connected || this.closed) throw new Error('Not connected to the printer');
    const sequence_id = String(++this.seq);
    client.publish(this.requestTopic, JSON.stringify({ [kind]: { ...inner, sequence_id } }), { qos: 0 });
    return sequence_id;
  }

  /**
   * Publish a command and wait up to `replyTimeoutMs` for its reply. `result: "success"` resolves 'success';
   * `result: "failed"` rejects BambuCommandRefused; no reply (or a reply without `result`) resolves 'no-reply'.
   */
  request(body: Body): Promise<'success' | 'no-reply'> {
    const [kind, inner] = Object.entries(body)[0] ?? [];
    const command = String(inner?.command ?? '');
    let id: string;
    try {
      id = this.send(body);
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve('no-reply');
      }, this.opts.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { kind: kind!, command, resolve, reject, timer });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.client?.end(true);
    this.onClosed();
  }

  private onClosed(): void {
    const wasConnected = this.connected;
    this.connected = false;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new BambuConnectionLost());
    }
    this.pending.clear();
    if (!wasConnected) return;
    for (const cb of [...this.closeCbs]) cb();
    this.closeCbs.clear();
  }

  private onMessage(topic: string, payload: Buffer): void {
    if (topic !== this.reportTopic || this.closed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(payload.toString('utf8'));
    } catch {
      return;
    }
    if (!isObj(msg)) return;
    this.matchReply(msg);
    for (const cb of [...this.reportCbs]) cb(msg);
  }

  private matchReply(msg: Obj): void {
    for (const [kind, inner] of Object.entries(msg)) {
      if (!isObj(inner) || typeof inner.sequence_id !== 'string') continue;
      const p = this.pending.get(inner.sequence_id);
      // push_status frames carry their own sequence_id: match the command too.
      if (!p || p.kind !== kind || inner.command !== p.command) continue;
      if (inner.result === 'success') {
        this.settle(inner.sequence_id, p);
        p.resolve('success');
      } else if (inner.result === 'failed') {
        this.settle(inner.sequence_id, p);
        p.reject(new BambuCommandRefused(p.command, typeof inner.reason === 'string' ? inner.reason : ''));
      }
      // No `result` (some firmware): inconclusive, the timeout resolves 'no-reply'.
    }
  }

  private settle(id: string, p: Pending): void {
    clearTimeout(p.timer);
    this.pending.delete(id);
  }
}
