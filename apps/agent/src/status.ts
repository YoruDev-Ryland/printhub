import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * What `printhub-agent status` reports about the last hub connection. Written by the running agent on every
 * connect and disconnect. Holds no secrets (hub origin only, never the key), so it is world-readable and
 * `status` works without admin rights.
 */
export interface AgentStatus {
  /** The hub's origin (no path, no credentials). */
  hub: string;
  connected: boolean;
  /** "connected", or why the last attempt failed. */
  detail: string;
  /** When this changed (ISO 8601). */
  at: string;
}

/** `status.json` next to the config file: the one directory the service account may write to. */
export function statusFile(configPath: string): string {
  return join(dirname(configPath), 'status.json');
}

export async function writeStatus(
  file: string,
  status: Omit<AgentStatus, 'at'>,
  now: () => Date = () => new Date(),
): Promise<void> {
  const body: AgentStatus = { hub: status.hub, connected: status.connected, detail: status.detail, at: now().toISOString() };
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(body)}\n`, { mode: 0o644 });
  await rename(tmp, file);
}

/** The last status, or null if there is none (never written, unreadable or garbled). */
export async function readStatus(file: string): Promise<AgentStatus | null> {
  try {
    const s = JSON.parse(await readFile(file, 'utf8')) as Partial<AgentStatus>;
    if (typeof s.hub !== 'string' || typeof s.connected !== 'boolean' || typeof s.detail !== 'string' || typeof s.at !== 'string') return null;
    return { hub: s.hub, connected: s.connected, detail: s.detail, at: s.at };
  } catch {
    return null;
  }
}
