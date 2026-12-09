import type { JobView } from './jobs.js';
import type { PrinterGrant, Role } from './permissions.js';

export interface Me {
  id: string;
  username: string;
  isAdmin: boolean;
}

export interface UserSummary {
  id: string;
  username: string;
  isAdmin: boolean;
  disabled: boolean;
  /** ISO 8601 */
  createdAt: string;
}

/** Minimal entry from GET /api/users/directory: enough to pick someone, nothing more. */
export interface UserDirectoryEntry {
  id: string;
  username: string;
}

/** A printer as seen by one user. Never contains secrets or other users' grants. */
export interface PrinterSummary {
  id: string;
  name: string;
  driver: string;
  grant: PrinterGrant;
  /** The agent that runs this printer; null = the hub's built-in agent. Agent names are not secret. */
  agent: { id: string; name: string } | null;
  /** The printer records timelapses (owners choose). */
  timelapse: boolean;
  /** The printer's latest job while it is active, or when it failed to start in the last 15 minutes; else null. */
  activeJob: JobView | null;
}

/** How far back GET /api/printers/:id/temps?range= reaches. */
export const TEMP_RANGES = ['30m', '6h', '24h', '7d'] as const;
export type TempRange = (typeof TEMP_RANGES)[number];
/** Each range's length and the spacing of its samples, in ms. */
export const TEMP_RANGE_MS: Record<TempRange, { window: number; step: number }> = {
  '30m': { window: 30 * 60_000, step: 5_000 },
  '6h': { window: 6 * 3_600_000, step: 60_000 },
  '24h': { window: 24 * 3_600_000, step: 60_000 },
  '7d': { window: 7 * 24 * 3_600_000, step: 10 * 60_000 },
};

/** One point of a printer's temperature history (GET /api/printers/:id/temps). `t` is epoch ms. */
export interface TempSample {
  t: number;
  bed: number | null;
  chamber: number | null;
  tools: (number | null)[];
  bedTarget: number | null;
  chamberTarget: number | null;
  toolTargets: (number | null)[];
}

/** A row of GET /api/admin/printers: every printer, for site admins, with who owns it. */
export interface AdminPrinterSummary {
  id: string;
  name: string;
  driver: string;
  agent: { id: string; name: string } | null;
  owners: UserDirectoryEntry[];
  /** The admin's own role on the printer; null when they hold no grant. */
  myRole: Role | null;
}

/** GET /api/printers/:id/config (owners). Secret values are never included, only their names. */
export interface PrinterConfigView {
  name: string;
  driver: string;
  /** `canPrint`: whether the agent announced the print feature; null while it is not connected. */
  agent: { id: string; name: string; canPrint: boolean | null } | null;
  /** Owner-set printer model ("Bambu Lab H2C"); null = the driver's own report is used. */
  model: string | null;
  config: Record<string, unknown>;
  secretKeys: string[];
  /** Prints by non-owners wait for an owner's approval. */
  requireApproval: boolean;
  /** This printer's events may post to the install's shared Discord webhook. */
  discordShared: boolean;
  /** Record a timelapse of this printer's prints (needs a camera). */
  timelapse: boolean;
  /** The printer has its own Discord webhook (the URL is never returned). */
  hasDiscordWebhook: boolean;
  /** The install-wide Discord webhook is set. */
  sharedDiscordConfigured: boolean;
}

export interface PrinterAccessEntry {
  userId: string;
  username: string;
  role: Role | null;
  estop: boolean;
}

/** A remote Printhub agent as an admin sees it (GET /api/admin/agents). Never contains its key. */
export interface AgentSummary {
  id: string;
  name: string;
  connected: boolean;
  /** ISO 8601; null until the agent first connects. */
  lastSeenAt: string | null;
  version: string | null;
  platform: string | null;
  printerCount: number;
  /** Whether the agent announced the print feature; null while it is not connected. */
  canPrint: boolean | null;
  /** Whether the agent can update itself (it announced the update feature); null while it is not connected. */
  canUpdate: boolean | null;
  /** Whether the hub updates it to new releases by itself. */
  autoUpdate: boolean;
  /** The newer release it can update to now, or null. */
  updateTo: string | null;
  /** Its last update since the hub started, or null. */
  update: AgentUpdateView | null;
  /** Its printers that are printing, paused or in an error: an update now would restart the agent under them. */
  busyPrinters: number;
}

export interface AgentUpdateView {
  state: 'updating' | 'updated' | 'failed';
  version: string;
  error?: string;
  /** ISO 8601. */
  at: string;
}

/** POST /api/admin/agents. `key` is shown once and cannot be retrieved again. */
export interface CreateAgentResponse {
  agent: AgentSummary;
  key: string;
}
