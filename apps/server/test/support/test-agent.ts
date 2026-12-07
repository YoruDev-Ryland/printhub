import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import {
  HubToAgentSchema,
  PROTOCOL_VERSION,
  type AgentToHub,
  type HubToAgent,
} from '@printhub/shared';

type MsgOf<T extends HubToAgent['type']> = Extract<HubToAgent, { type: T }>;

export interface TestAgentOptions {
  /** Answer the hub's pings (default true). Off simulates a hung agent. */
  pong?: boolean;
}

/**
 * A minimal agent-protocol client for tests: connects with a Bearer key, records every hub message
 * (validated against the protocol schema), and lets the test send agent messages.
 * Connects in-process via `app.injectWS`, or over the network when given a `ws://` URL.
 */
export class TestAgent {
  readonly messages: HubToAgent[] = [];
  /** Hub messages that failed validation (should stay empty). */
  readonly invalid: unknown[] = [];
  closeInfo: { code: number; reason: string } | null = null;
  private readonly waiters = new Set<() => void>();

  private constructor(readonly ws: WebSocket) {}

  static async connect(
    target: FastifyInstance | string,
    key: string | null,
    opts: TestAgentOptions = {},
  ): Promise<TestAgent> {
    const headers: Record<string, string> = key === null ? {} : { authorization: `Bearer ${key}` };
    let agent: TestAgent | undefined;
    const init = (ws: WebSocket): void => {
      agent = new TestAgent(ws);
      agent.attach(opts);
    };
    if (typeof target === 'string') {
      const ws = new WebSocket(`${target.replace(/\/$/, '')}/api/agent/connect`, { headers, autoPong: false });
      init(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('unexpected-response', (_req, res) => reject(new Error(`Unexpected server response: ${res.statusCode}`)));
        ws.once('error', reject);
      });
    } else {
      await target.injectWS('/api/agent/connect', { headers }, { onInit: init });
    }
    return agent!;
  }

  private attach(opts: TestAgentOptions): void {
    // injectWS clients never auto-pong, so answering pings is explicit (and switchable) here.
    if (opts.pong !== false) this.ws.on('ping', (data) => this.ws.pong(data));
    this.ws.on('message', (data) => {
      const parsed = HubToAgentSchema.safeParse(JSON.parse(String(data)));
      if (parsed.success) this.messages.push(parsed.data);
      else this.invalid.push(JSON.parse(String(data)));
      this.notify();
    });
    this.ws.on('close', (code, reason) => {
      this.closeInfo = { code, reason: reason.toString() };
      this.notify();
    });
  }

  private notify(): void {
    for (const w of [...this.waiters]) w();
  }

  private until<T>(check: () => T | undefined, what: string, timeoutMs: number): Promise<T> {
    return new Promise((resolve, reject) => {
      const done = (): boolean => {
        const v = check();
        if (v === undefined) return false;
        cleanup();
        resolve(v);
        return true;
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`TestAgent: timed out waiting for ${what}`));
      }, timeoutMs);
      const waiter = (): void => {
        done();
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
      };
      if (!done()) this.waiters.add(waiter);
    });
  }

  send(msg: AgentToHub | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  hello(overrides: Partial<Extract<AgentToHub, { type: 'hello' }>> = {}): void {
    this.send({ type: 'hello', protocol: PROTOCOL_VERSION, version: '0.0.0-test', platform: 'linux-x64', hostname: 'test-pc', ...overrides });
  }

  /** Sends `hello` and resolves with the `welcome`. */
  async handshake(): Promise<MsgOf<'welcome'>> {
    this.hello();
    return this.next('welcome');
  }

  /** The first recorded message of `type` matching `pred` (already received or arriving within `timeoutMs`). */
  next<T extends HubToAgent['type']>(type: T, pred: (m: MsgOf<T>) => boolean = () => true, timeoutMs = 2000): Promise<MsgOf<T>> {
    return this.until(
      () => this.messages.find((m): m is MsgOf<T> => m.type === type && pred(m as MsgOf<T>)),
      `"${type}"`,
      timeoutMs,
    );
  }

  of<T extends HubToAgent['type']>(type: T): MsgOf<T>[] {
    return this.messages.filter((m): m is MsgOf<T> => m.type === type);
  }

  closed(timeoutMs = 2000): Promise<{ code: number; reason: string }> {
    return this.until(() => this.closeInfo ?? undefined, 'close', timeoutMs);
  }

  close(): void {
    this.ws.terminate();
  }
}
