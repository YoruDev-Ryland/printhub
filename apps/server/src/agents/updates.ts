import { and, eq, isNull } from 'drizzle-orm';
import {
  AGENT_FEATURE_UPDATE,
  AGENT_MANIFEST_FILE,
  AGENT_MANIFEST_MAX_BYTES,
  AGENT_MANIFEST_SIG_FILE,
  AGENT_RELEASE_KEYS,
  SignedManifestSchema,
  assetFor,
  compareVersions,
  type AgentManifest,
  type AgentUpdateView,
  type SignedManifest,
} from '@printhub/shared';
import { audit } from '../audit/log.js';
import type { Db } from '../db/client.js';
import { agents } from '../db/schema.js';
import type { AgentHub, HubLogger } from './hub.js';
import { verifiedManifest } from './release-signature.js';

export interface AgentUpdatesOptions {
  db: Db;
  hub: AgentHub;
  log: HubLogger;
  /** Folder URL holding agent-manifest.json and its .sig; null: updates are off. */
  url: string | null;
  /** One more trusted key (tests). */
  extraKey?: string | null;
  fetch?: (url: string, init: { signal: AbortSignal; redirect: 'follow' }) => Promise<Response>;
  now?: () => number;
  /** How often the release is looked up. */
  checkEveryMs?: number;
  /** How often agents are considered for an automatic update. */
  tickEveryMs?: number;
}

/** An update counts as running for at most this long. */
const UPDATING_FOR_MS = 30 * 60_000;

/** An automatic update of the same version is not tried again for this long after it failed. */
const RETRY_AFTER_MS = 3600_000;

/**
 * An agent is updated automatically only once it has been connected this long: right after it connects its
 * printers may not have reported yet, and a printing one would look idle.
 */
const SETTLED_MS = 2 * 60_000;

/**
 * Agent updates: looks up the newest signed release (PRINTHUB_AGENT_UPDATES), offers it on the admin page and
 * sends it to agents, by hand or by itself for agents with automatic updates on, once none of their printers is
 * printing or paused. The hub only sends what passes its signature check; agents check again with their own keys.
 */
export class AgentUpdates {
  private release: { signed: SignedManifest; manifest: AgentManifest } | null = null;
  private readonly status = new Map<string, AgentUpdateView>();
  /** Automatic attempts: agent → the version tried and when. */
  private readonly tried = new Map<string, { version: string; at: number }>();
  private readonly keys: readonly string[];
  private readonly now: () => number;
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly o: AgentUpdatesOptions) {
    this.keys = o.extraKey ? [...AGENT_RELEASE_KEYS, o.extraKey] : AGENT_RELEASE_KEYS;
    this.now = o.now ?? (() => Date.now());
    o.hub.onLastUpdate = (agentId, r) => this.finished(agentId, r);
  }

  start(): void {
    if (!this.o.url) return;
    const first = setTimeout(() => void this.refresh().then(() => this.tick()), 5_000);
    const check = setInterval(() => void this.refresh(), this.o.checkEveryMs ?? 3600_000);
    const tick = setInterval(() => void this.tick(), this.o.tickEveryMs ?? 5 * 60_000);
    this.timers = [first, check, tick];
    for (const t of this.timers) t.unref?.();
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** The newest signed release's version, or null (none found yet, or updates are off). */
  latestVersion(): string | null {
    return this.release?.manifest.version ?? null;
  }

  /** Looks the release up; keeps the last good one when the lookup fails. Never throws. */
  async refresh(): Promise<void> {
    if (!this.o.url) return;
    try {
      const [manifest, signature] = await Promise.all([this.get(AGENT_MANIFEST_FILE), this.get(AGENT_MANIFEST_SIG_FILE)]);
      const signed = SignedManifestSchema.safeParse({ manifest, signature: signature.trim() });
      const parsed = signed.success ? verifiedManifest(signed.data, this.keys) : null;
      if (!signed.success || !parsed) {
        this.o.log.warn({ url: this.o.url }, 'agent release: the manifest signature does not check out; ignored');
        return;
      }
      if (this.release && compareVersions(parsed.version, this.release.manifest.version) < 0) return;
      if (this.release?.manifest.version !== parsed.version) this.o.log.info({ version: parsed.version }, 'agent release found');
      this.release = { signed: signed.data, manifest: parsed };
    } catch (err) {
      this.o.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'agent release: lookup failed');
    }
  }

  private async get(name: string): Promise<string> {
    const res = await (this.o.fetch ?? ((u, i) => fetch(u, i)))(new URL(name, this.o.url!).toString(), {
      signal: AbortSignal.timeout(15_000),
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > AGENT_MANIFEST_MAX_BYTES) throw new Error(`${name} is too large`);
    return text;
  }

  /** The version this agent can update to, or null (none newer, no build for its platform, or it cannot update itself). */
  available(agentId: string): string | null {
    const conn = this.o.hub.connection(agentId);
    if (!this.release || !conn?.features.includes(AGENT_FEATURE_UPDATE)) return null;
    if (!assetFor(this.release.manifest, conn.platform)) return null;
    return compareVersions(this.release.manifest.version, conn.version) > 0 ? this.release.manifest.version : null;
  }

  /** How the agent's last update went (this hub run), or null. */
  view(agentId: string): AgentUpdateView | null {
    const s = this.status.get(agentId);
    if (s?.state !== 'updating') return s ?? null;
    // Back on the new version (its result may come with a later hello), or gone quiet for too long.
    const conn = this.o.hub.connection(agentId);
    if (conn && compareVersions(conn.version, s.version) >= 0) return { ...s, state: 'updated' };
    if (this.now() - Date.parse(s.at) > UPDATING_FOR_MS) return { ...s, state: 'failed', error: 'The agent did not come back on the new version' };
    return s;
  }

  private updating(agentId: string): boolean {
    return this.view(agentId)?.state === 'updating';
  }

  /**
   * Sends the release to the agent; resolves once the agent has it staged and is restarting. `actorId` null: the
   * hub's own automatic update. Throws with a message for the admin page when it cannot or the agent refuses.
   */
  async request(agentId: string, actorId: string | null): Promise<string> {
    const version = this.check(agentId);
    const name = this.o.hub.agentName(agentId);
    this.status.set(agentId, { state: 'updating', version, at: new Date(this.now()).toISOString() });
    audit(this.o.db, { userId: actorId, action: 'agent_update_requested', detail: { agentId, name, version, automatic: actorId === null } });
    try {
      await this.o.hub.update(agentId, this.release!.signed);
      return version;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.status.set(agentId, { state: 'failed', version, error, at: new Date(this.now()).toISOString() });
      throw err;
    }
  }

  /** The version request() would send; throws UpdateUnavailableError (with why) when it would refuse. */
  check(agentId: string): string {
    if (!this.o.hub.connection(agentId)) throw new UpdateUnavailableError('The agent is not connected');
    if (!this.o.hub.connection(agentId)!.features.includes(AGENT_FEATURE_UPDATE)) {
      throw new UpdateUnavailableError('This agent cannot update itself; run the new setup on its PC once');
    }
    const version = this.available(agentId);
    if (!version) throw new UpdateUnavailableError();
    if (this.updating(agentId)) throw new UpdateUnavailableError('An update of this agent is already running');
    return version;
  }

  /** The agent's hello said how its update ended. */
  private finished(agentId: string, r: { version: string; ok: boolean; error?: string }): void {
    this.status.set(agentId, { state: r.ok ? 'updated' : 'failed', version: r.version, ...(r.error ? { error: r.error } : {}), at: new Date(this.now()).toISOString() });
    audit(this.o.db, {
      userId: null,
      action: r.ok ? 'agent_updated' : 'agent_update_failed',
      detail: { agentId, name: this.o.hub.agentName(agentId), version: r.version, ...(r.error ? { error: r.error } : {}) },
    });
    if (!r.ok) this.o.log.warn({ agentId, version: r.version, error: r.error }, 'agent update failed');
  }

  /** Updates agents that have automatic updates on, an update available and nothing printing. */
  async tick(): Promise<void> {
    if (!this.release) return;
    const rows = this.o.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(isNull(agents.revokedAt), eq(agents.autoUpdate, true)))
      .all();
    for (const { id } of rows) {
      const version = this.available(id);
      const since = this.o.hub.connection(id)?.since ?? this.now();
      if (!version || this.now() - since < SETTLED_MS || this.o.hub.busyPrinters(id) > 0 || this.updating(id)) continue;
      const last = this.tried.get(id);
      if (last && last.version === version && this.now() - last.at < RETRY_AFTER_MS) continue;
      this.tried.set(id, { version, at: this.now() });
      await this.request(id, null).catch((err: unknown) =>
        this.o.log.warn({ agentId: id, version, err: err instanceof Error ? err.message : String(err) }, 'automatic agent update failed'),
      );
    }
  }
}

export class UpdateUnavailableError extends Error {
  constructor(message = 'No newer agent release is available for this agent') {
    super(message);
    this.name = 'UpdateUnavailableError';
  }
}
