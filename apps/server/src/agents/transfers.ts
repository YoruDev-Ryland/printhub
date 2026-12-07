import { randomBytes } from 'node:crypto';

/** How long an agent has to start downloading a file it was sent: 15 min. */
export const TRANSFER_TTL_MS = 15 * 60_000;

interface Transfer {
  agentId: string;
  path: string;
  sizeBytes: number;
  expiresAt: number;
}

/**
 * One-time file transfers to agents: the hub sends a `print` with a transfer id, and the agent fetches the file
 * from `/api/agent/files/<id>`. An id is unguessable (256 random bits), bound to one agent, single use and
 * expires after 15 minutes. Ids are never logged.
 */
export class Transfers {
  private readonly byId = new Map<string, Transfer>();

  /**
   * A new transfer id for `agentId`, serving the file at `path`. The agent checks the size and SHA-256 it was
   * sent in the `print` message, so a transfer holds neither the file id nor the hash.
   */
  create(agentId: string, path: string, sizeBytes: number): string {
    this.sweep();
    const id = randomBytes(32).toString('base64url');
    this.byId.set(id, { agentId, path, sizeBytes, expiresAt: Date.now() + TRANSFER_TTL_MS });
    return id;
  }

  /**
   * The file behind `transferId`, if it was issued to `agentId` and has not expired or been taken: single use.
   * Another agent's request does not use it up.
   */
  take(agentId: string, transferId: string): { path: string; sizeBytes: number } | null {
    const t = this.byId.get(transferId);
    if (!t || t.agentId !== agentId) return null;
    this.byId.delete(transferId);
    if (Date.now() >= t.expiresAt) return null;
    return { path: t.path, sizeBytes: t.sizeBytes };
  }

  /** Invalidates a transfer (its start ended, failed or was cancelled). Unknown ids are fine. */
  drop(transferId: string): void {
    this.byId.delete(transferId);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, t] of this.byId) if (now >= t.expiresAt) this.byId.delete(id);
  }
}
