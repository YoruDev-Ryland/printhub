import type {
  ConsoleView,
  SpoolInput,
  HotendView,
  AdminPrinterSummary,
  AgentSummary,
  ApproveBody,
  CheckResult,
  CreateAgentResponse,
  EnqueueBody,
  FileSummary,
  StorageView,
  JobView,
  PrintRequestBody,
  DriverCommandInput,
  Me,
  PrinterConfigView,
  PrinterAccessEntry,
  PrinterSummary,
  QueueEntryView,
  Role,
  TempRange,
  TempSample,
  UserDirectoryEntry,
  UserSummary,
} from '@printhub/shared';

/** An HTTP error from the Printhub API. `message` is the server's `{ error }` text, ready to show. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const SERVER_ERROR_MESSAGE = 'Something went wrong on the server. Try again in a moment.';

export const OFFLINE_MESSAGE = 'Can’t reach the Printhub server. Check your connection and try again.';

export async function api<T>(path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const init: RequestInit = { method: opts.method ?? 'GET', credentials: 'same-origin' };
  if (opts.signal) init.signal = opts.signal;
  if (opts.body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (e) {
    // A request the caller aborted is not a lost connection.
    if (opts.signal?.aborted) throw e;
    throw new ApiError(OFFLINE_MESSAGE, 0);
  }
  const data = parseBody(await res.text());
  if (!res.ok) throw apiError(res.status, data);
  return data as T;
}

/** A response body: JSON when it parses, else the raw text, else `null`. */
export function parseBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The `ApiError` for a non-2xx response: the server's `{ error }` text when it sent one. Shared by `api()` and uploads. */
export function apiError(status: number, data: unknown): ApiError {
  const msg =
    data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
      ? data.error
      : status >= 500 || status === 0
        ? SERVER_ERROR_MESSAGE
        : `Request failed (${status})`;
  return new ApiError(msg, status, data);
}

export type InviteProblem = 'expired' | 'used' | 'unknown';
export interface Credentials {
  username: string;
  password: string;
}

/** Commands that take no arguments: the action buttons. */
export type PrinterCommandKind = 'pause' | 'resume' | 'cancel' | 'estop' | 'confirmBedClear';
/** Any printer command, as POST /api/printers/:id/commands takes it. */
export type PrinterCommand = DriverCommandInput;

const enc = encodeURIComponent;

/** POST /api/printers. `agentId` omitted = the hub's built-in agent. */
export interface NewPrinter {
  name: string;
  driver: string;
  config: Record<string, unknown>;
  secrets?: Record<string, string>;
  ownerUserIds: string[];
  agentId?: string;
}
/** PATCH /api/printers/:id. `agentId: null` moves the printer back to the built-in agent (a site admin who manages the printer). */
export interface PrinterPatch {
  name?: string;
  /** The printer model as the slicer names it; null = use what the printer reports. */
  model?: string | null;
  config?: Record<string, unknown>;
  agentId?: string | null;
  /** Prints by non-owners wait in the queue for an owner's approval. */
  requireApproval?: boolean;
  /** Events from this printer may post to the install's shared Discord webhook. */
  discordShared?: boolean;
  /** Record a timelapse of this printer's prints. */
  timelapse?: boolean;
}

export const endpoints = {
  setupStatus: () => api<{ needed: boolean }>('/api/setup'),
  setup: (c: Credentials) => api<Me>('/api/setup', { method: 'POST', body: c }),
  login: (c: Credentials) => api<Me>('/api/auth/login', { method: 'POST', body: c }),
  logout: () => api<null>('/api/auth/logout', { method: 'POST' }),
  /** The signed-in user, or `null` when nobody is signed in. */
  me: async (): Promise<Me | null> => {
    try {
      return await api<Me>('/api/me');
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return null;
      throw e;
    }
  },
  invite: (token: string) => api<{ valid: true }>(`/api/invites/${encodeURIComponent(token)}`),
  acceptInvite: (token: string, c: Credentials) =>
    api<Me>(`/api/invites/${encodeURIComponent(token)}/accept`, { method: 'POST', body: c }),

  printers: () => api<PrinterSummary[]>('/api/printers'),
  console: (printerId: string) => api<ConsoleView>(`/api/printers/${enc(printerId)}/console`),
  setSpool: (printerId: string, slotId: string, spool: SpoolInput) =>
    api<null>(`/api/printers/${enc(printerId)}/spools/${enc(slotId)}`, { method: 'PUT', body: spool }),
  removeSpool: (printerId: string, slotId: string) => api<null>(`/api/printers/${enc(printerId)}/spools/${enc(slotId)}`, { method: 'DELETE' }),
  command: (printerId: string, cmd: PrinterCommandKind | PrinterCommand) =>
    api<null>(`/api/printers/${enc(printerId)}/commands`, {
      method: 'POST',
      body: typeof cmd === 'string' ? { kind: cmd } : cmd,
    }),
  /** Up to 30 minutes of temperatures, one sample per 5 s, oldest first. */
  temps: (printerId: string, range: TempRange = '30m') => api<TempSample[]>(`/api/printers/${enc(printerId)}/temps?range=${range}`),
  /** Every hotend the printer has reported, most used first, with its recorded runtime. */
  hotends: (printerId: string) => api<HotendView[]>(`/api/printers/${enc(printerId)}/hotends`),
  access: (printerId: string) => api<PrinterAccessEntry[]>(`/api/printers/${enc(printerId)}/access`),
  setAccess: (printerId: string, userId: string, grant: { role: Role | null; estop: boolean }) =>
    api<null>(`/api/printers/${enc(printerId)}/access/${enc(userId)}`, { method: 'PUT', body: grant }),

  printerConfig: (printerId: string) => api<PrinterConfigView>(`/api/printers/${enc(printerId)}/config`),
  createPrinter: (body: NewPrinter) => api<PrinterSummary>('/api/printers', { method: 'POST', body }),
  updatePrinter: (printerId: string, patch: PrinterPatch) =>
    api<PrinterSummary>(`/api/printers/${enc(printerId)}`, { method: 'PATCH', body: patch }),
  /** Replaces all of the printer's secrets. */
  setSecrets: (printerId: string, secrets: Record<string, string>) =>
    api<null>(`/api/printers/${enc(printerId)}/secrets`, { method: 'PUT', body: secrets }),
  deletePrinter: (printerId: string) => api<null>(`/api/printers/${enc(printerId)}`, { method: 'DELETE' }),
  adminPrinters: () => api<AdminPrinterSummary[]>('/api/admin/printers'),

  agents: () => api<AgentSummary[]>('/api/admin/agents'),
  createAgent: (name: string) => api<CreateAgentResponse>('/api/admin/agents', { method: 'POST', body: { name } }),
  rotateAgentKey: (agentId: string) =>
    api<{ key: string }>(`/api/admin/agents/${enc(agentId)}/rotate-key`, { method: 'POST' }),
  deleteAgent: (agentId: string) => api<null>(`/api/admin/agents/${enc(agentId)}`, { method: 'DELETE' }),
  updateAgent: (agentId: string, force = false) =>
    api<{ version: string }>(`/api/admin/agents/${enc(agentId)}/update`, { method: 'POST', body: { force } }),
  setAgentAutoUpdate: (agentId: string, autoUpdate: boolean) =>
    api<null>(`/api/admin/agents/${enc(agentId)}`, { method: 'PATCH', body: { autoUpdate } }),

  /** The caller's own uploaded files, newest first. */
  files: () => api<FileSummary[]>('/api/files'),
  storage: () => api<StorageView>('/api/files/storage'),
  renameFile: (fileId: string, name: string) => api<FileSummary>(`/api/files/${enc(fileId)}`, { method: 'PATCH', body: { name } }),
  deleteFile: (fileId: string) => api<null>(`/api/files/${enc(fileId)}`, { method: 'DELETE' }),
  /** The pre-print check of a file on a printer. `mapping` omitted = the server proposes one. */
  checkFile: (fileId: string, body: CheckRequest, signal?: AbortSignal) =>
    api<CheckResult>(`/api/files/${enc(fileId)}/check`, { method: 'POST', body, signal }),
  /** 202 with the new job (status `sending`); 409 with the reason it can't start. */
  startPrint: (printerId: string, body: PrintRequestBody) =>
    api<JobView>(`/api/printers/${enc(printerId)}/print`, { method: 'POST', body }),

  /** Everything in the queue the caller may see, in queue order. */
  queue: () => api<QueueEntryView[]>('/api/queue'),
  enqueue: (body: EnqueueBody) => api<QueueEntryView>('/api/queue', { method: 'POST', body }),
  removeQueueEntry: (id: string) => api<null>(`/api/queue/${enc(id)}`, { method: 'DELETE' }),
  approveQueueEntry: (id: string, body: ApproveBody) =>
    api<null>(`/api/queue/${enc(id)}/approve`, { method: 'POST', body }),
  rejectQueueEntry: (id: string) => api<null>(`/api/queue/${enc(id)}/reject`, { method: 'POST' }),
  retryQueueEntry: (id: string) => api<null>(`/api/queue/${enc(id)}/retry`, { method: 'POST' }),
  moveQueueEntryToFront: (id: string) => api<null>(`/api/queue/${enc(id)}/front`, { method: 'POST' }),

  users: () => api<UserSummary[]>('/api/users'),
  /** Enabled users (id + username), for any signed-in user: printer owners pick people from it. */
  directory: () => api<UserDirectoryEntry[]>('/api/users/directory'),
  updateUser: (userId: string, patch: { isAdmin?: boolean; disabled?: boolean }) =>
    api<UserSummary>(`/api/users/${enc(userId)}`, { method: 'PATCH', body: patch }),
  createInvite: (makeAdmin: boolean) =>
    api<{ token: string; path: string; expiresAt: string }>('/api/invites', { method: 'POST', body: { makeAdmin } }),
};

/** POST /api/files/:id/check */
export interface CheckRequest {
  printerId: string;
  plate: number;
  mapping?: (string | null)[];
}

/** A queued entry's plate preview (only when the entry says it has one). */
export const queueThumbnailUrl = (entryId: string) => `/api/queue/${enc(entryId)}/thumbnail`;

/** A job's own copy of its plate preview: it outlives the file. */
export const jobThumbnailUrl = (jobId: string) => `/api/jobs/${enc(jobId)}/thumbnail`;
/** The camera photo taken as the print ended. */
export const jobPhotoUrl = (jobId: string) => `/api/jobs/${enc(jobId)}/photo`;
export const jobPhotoDownloadUrl = (jobId: string) => `${jobPhotoUrl(jobId)}?download=1`;

/** A plate's preview image (the browser sends the session cookie with it). */
export const fileThumbnailUrl = (fileId: string, plate: number) => `/api/files/${enc(fileId)}/thumbnail?plate=${plate}`;

export const PASSWORD_MIN = 10;
