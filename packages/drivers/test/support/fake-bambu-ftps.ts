import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import tls, { type TLSSocket } from 'node:tls';

export interface FakeBambuFtpsOptions {
  model: 'H2C' | 'P2S'; // picks the server certificate (CN = the model's fake serial), as in FakeBambu
  accessCode?: string; // default '12345678'
  port?: number; // 0 = random
  usb?: boolean; // default true; false → every STOR gets "553 Could not create file"
  answer426AfterUpload?: boolean; // store the file, then answer "426 Failure reading network stream" (P2S quirk)
  wrongPassword?: boolean; // every PASS gets 530
  /** Runs after a STOR's data is stored and before its 226/426 reply; `session` counts control connections from 1. */
  beforeReply?: (info: { path: string; session: number }) => Promise<void> | void;
}

const FIXTURES = new URL('../fixtures/bambu/', import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, FIXTURES), 'utf8');

interface DataConn {
  socket: TLSSocket;
  reused: boolean;
}

/**
 * A minimal implicit-TLS FTP server standing in for a Bambu printer's vsftpd on port 990 (test and dev use only).
 * Like the real one it requires the data connection to resume the control connection's TLS session
 * (`require_ssl_reuse`) and answers 522 otherwise.
 */
export class FakeBambuFtps {
  /** Uploaded files by path ("/name.gcode.3mf"). */
  readonly files = new Map<string, Buffer>();
  /** Every control command received, with PASS's argument masked. */
  readonly commands: string[] = [];
  sessions = 0;
  openSessions = 0;
  peakSessions = 0;

  private readonly sockets = new Set<TLSSocket>();
  /** Data connections waiting for a transfer command, in arrival order. */
  private readonly dataQueue: DataConn[] = [];
  private readonly dataWaiters: ((c: DataConn) => void)[] = [];

  private constructor(
    private readonly opts: FakeBambuFtpsOptions,
    private readonly control: tls.Server,
    private readonly data: tls.Server,
  ) {}

  static async start(opts: FakeBambuFtpsOptions): Promise<FakeBambuFtps> {
    const m = opts.model.toLowerCase();
    // Both servers share ticket keys, so a data connection can resume the control connection's session.
    const common = { key: read(`tls/server-${m}.key`), cert: read(`tls/server-${m}.pem`), maxVersion: 'TLSv1.2' as const, ticketKeys: randomBytes(48) };
    const control = tls.createServer(common);
    const data = tls.createServer(common);
    const fake = new FakeBambuFtps(opts, control, data);
    for (const server of [control, data]) server.on('tlsClientError', () => undefined);
    control.on('secureConnection', (s) => fake.onControl(s));
    data.on('secureConnection', (s) => fake.onData(s));
    await Promise.all(
      [
        [control, opts.port ?? 0],
        [data, 0],
      ].map(
        ([server, port]) =>
          new Promise<void>((resolve, reject) => {
            (server as tls.Server).once('error', reject);
            (server as tls.Server).listen(port as number, '127.0.0.1', () => resolve());
          }),
      ),
    );
    return fake;
  }

  get port(): number {
    return (this.control.address() as { port: number }).port;
  }

  private get dataPort(): number {
    return (this.data.address() as { port: number }).port;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await Promise.all([this.control, this.data].map((srv) => new Promise<void>((r) => srv.close(() => r()))));
  }

  private track(s: TLSSocket): void {
    this.sockets.add(s);
    s.on('error', () => undefined);
    s.once('close', () => this.sockets.delete(s));
  }

  private onData(socket: TLSSocket): void {
    this.track(socket);
    const conn = { socket, reused: socket.isSessionReused() };
    const waiter = this.dataWaiters.shift();
    if (waiter) waiter(conn);
    else this.dataQueue.push(conn);
  }

  private nextData(): Promise<DataConn> {
    const queued = this.dataQueue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => this.dataWaiters.push(resolve));
  }

  private onControl(socket: TLSSocket): void {
    this.track(socket);
    this.sessions += 1;
    const session = this.sessions;
    this.openSessions += 1;
    this.peakSessions = Math.max(this.peakSessions, this.openSessions);
    socket.once('close', () => {
      this.openSessions -= 1;
    });
    const accessCode = this.opts.accessCode ?? '12345678';
    let user: string | null = null;
    let loggedIn = false;
    let buf = '';
    let queue = Promise.resolve();
    const reply = (line: string): void => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };
    reply('220 Welcome to FakeBambu FTP');
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        // One command at a time: a transfer finishes before the next command is handled.
        queue = queue.then(() => handle(line));
      }
    });

    const handle = async (line: string): Promise<void> => {
      const sp = line.indexOf(' ');
      const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
      const arg = sp < 0 ? '' : line.slice(sp + 1);
      this.commands.push(cmd === 'PASS' ? 'PASS ***' : line);
      if (cmd === 'USER') {
        user = arg;
        return reply('331 Please specify the password.');
      }
      if (cmd === 'PASS') {
        if (user === 'bblp' && arg === accessCode && !this.opts.wrongPassword) {
          loggedIn = true;
          return reply('230 Login successful.');
        }
        return reply('530 Login incorrect.');
      }
      if (cmd === 'QUIT') {
        reply('221 Goodbye.');
        socket.end();
        return;
      }
      if (!loggedIn) return reply('530 Please login with USER and PASS.');
      switch (cmd) {
        case 'PBSZ':
          return reply('200 PBSZ set to 0.');
        case 'PROT':
          return reply(arg.toUpperCase() === 'P' ? '200 PROT now Private.' : '536 PROT must be P.');
        case 'TYPE':
          return reply('200 Switching to Binary mode.');
        case 'EPSV':
          return reply(`229 Entering Extended Passive Mode (|||${this.dataPort}|)`);
        case 'PASV': {
          const p = this.dataPort;
          return reply(`227 Entering Passive Mode (127,0,0,1,${p >> 8},${p & 255}).`);
        }
        case 'SIZE': {
          const f = this.files.get(normalize(arg));
          return reply(f ? `213 ${f.length}` : '550 Could not get file size.');
        }
        case 'DELE':
          return reply(this.files.delete(normalize(arg)) ? '250 Delete operation successful.' : '550 Delete operation failed.');
        case 'STOR':
          return this.stor(normalize(arg), session, reply);
        default:
          return reply('502 Command not implemented.');
      }
    };
  }

  private async stor(path: string, session: number, reply: (line: string) => void): Promise<void> {
    const conn = await this.nextData();
    // Refusals answer on the control connection first, then close the data connection gracefully.
    if (!conn.reused) {
      reply('522 SSL connection failed: session reuse required');
      return void conn.socket.end();
    }
    if (this.opts.usb === false) {
      reply('553 Could not create file.');
      return void conn.socket.end();
    }
    reply('150 Ok to send data.');
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve) => {
      conn.socket.on('data', (c: Buffer) => chunks.push(c));
      conn.socket.once('end', () => resolve());
      conn.socket.once('close', () => resolve());
    });
    this.files.set(path, Buffer.concat(chunks));
    conn.socket.end();
    await this.opts.beforeReply?.({ path, session });
    reply(this.opts.answer426AfterUpload ? '426 Failure reading network stream.' : '226 Transfer complete.');
  }
}

const normalize = (p: string): string => (p.startsWith('/') ? p : `/${p}`);
