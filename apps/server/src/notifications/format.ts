import type { JobView, MaintenanceUnit, NotifyKind } from '@printhub/shared';

export interface NotifyEvent {
  kind: NotifyKind | 'test';
  /** null only for 'test'. */
  printerId: string | null;
  printerName: string;
  /** People the event is about (job owner, waiting requesters, the requester asking for approval). */
  userIds: string[];
  /** The person who caused it; never notified. */
  actorId: string | null;
  title: string;
  body: string;
  /** Absolute, or null without a public URL. */
  link: string | null;
  at: number;
}

interface PrinterRef {
  id: string;
  name: string;
}
interface UserRef {
  id: string;
  username: string;
}

const link = (publicUrl: string | null, path: string): string | null => (publicUrl ? `${publicUrl}${path}` : null);

export function finishedEvent(a: { printer: PrinterRef; job: JobView; publicUrl: string | null; at: number }): NotifyEvent {
  const { printer, job } = a;
  return {
    kind: 'finished',
    printerId: printer.id,
    printerName: printer.name,
    userIds: job.user ? [job.user.id] : [],
    actorId: null,
    title: `Print finished on ${printer.name}`,
    body: job.fileName + (job.user ? ` · started by ${job.user.username}` : ''),
    link: link(a.publicUrl, `/printers/${printer.id}`),
    at: a.at,
  };
}

/** `job.status` is 'failed' (the print stopped) or 'start_failed' (it never began). */
export function failedEvent(a: { printer: PrinterRef; job: JobView; publicUrl: string | null; at: number }): NotifyEvent {
  const { printer, job } = a;
  const started = job.status !== 'start_failed';
  const fallback = started ? 'The print stopped before it finished' : null;
  const detail = job.error || fallback;
  return {
    kind: 'failed',
    printerId: printer.id,
    printerName: printer.name,
    userIds: job.user ? [job.user.id] : [],
    actorId: null,
    title: started ? `Print failed on ${printer.name}` : `Print didn't start on ${printer.name}`,
    body: detail ? `${job.fileName}: ${detail}` : job.fileName,
    link: link(a.publicUrl, `/printers/${printer.id}`),
    at: a.at,
  };
}

/** `actor` is the person who paused it from Printhub, or null when the printer paused itself. */
export function pausedEvent(a: {
  printer: PrinterRef;
  fileName: string | null;
  actor: UserRef | null;
  userIds: string[];
  publicUrl: string | null;
  at: number;
}): NotifyEvent {
  const { printer, fileName, actor } = a;
  let body: string;
  if (actor) body = fileName ? `${fileName} · paused by ${actor.username}` : `Paused by ${actor.username}`;
  else body = fileName ? `${fileName} is paused. Check the printer` : 'Check the printer';
  return {
    kind: 'attention',
    printerId: printer.id,
    printerName: printer.name,
    userIds: a.userIds,
    actorId: actor?.id ?? null,
    title: `${printer.name} paused`,
    body,
    link: link(a.publicUrl, `/printers/${printer.id}`),
    at: a.at,
  };
}

export function errorEvent(a: { printer: PrinterRef; message: string | null; userIds: string[]; publicUrl: string | null; at: number }): NotifyEvent {
  return {
    kind: 'attention',
    printerId: a.printer.id,
    printerName: a.printer.name,
    userIds: a.userIds,
    actorId: null,
    title: `${a.printer.name} needs attention`,
    body: a.message || 'The printer reported an error',
    link: link(a.publicUrl, `/printers/${a.printer.id}`),
    at: a.at,
  };
}

export function bedEvent(a: { printer: PrinterRef; count: number; userIds: string[]; publicUrl: string | null; at: number }): NotifyEvent {
  return {
    kind: 'bed',
    printerId: a.printer.id,
    printerName: a.printer.name,
    userIds: a.userIds,
    actorId: null,
    title: `${a.printer.name} is waiting for a clear bed`,
    body:
      a.count === 1
        ? '1 print is waiting. Confirm the bed is clear to start it'
        : `${a.count} prints are waiting. Confirm the bed is clear to start the next one`,
    link: link(a.publicUrl, `/printers/${a.printer.id}?confirm-bed=1`),
    at: a.at,
  };
}

/** The requester is both in `userIds` and the actor, so they never hear about their own request. */
export function approvalEvent(a: { printer: PrinterRef; requester: UserRef; fileName: string; publicUrl: string | null; at: number }): NotifyEvent {
  return {
    kind: 'approval',
    printerId: a.printer.id,
    printerName: a.printer.name,
    userIds: [a.requester.id],
    actorId: a.requester.id,
    title: 'Print waiting for approval',
    body: `${a.requester.username} wants to print ${a.fileName} on ${a.printer.name}`,
    link: link(a.publicUrl, '/queue'),
    at: a.at,
  };
}

const UNIT_LABELS: Record<MaintenanceUnit, string> = { hours: 'print hours', prints: 'prints', days: 'days' };

/** `used` is rounded as the maintenance view shows it: whole prints, one decimal for hours and days. */
export function maintenanceEvent(a: {
  printer: PrinterRef;
  task: { name: string; unit: MaintenanceUnit; every: number; used: number; state: 'due' | 'overdue' };
  publicUrl: string | null;
  at: number;
}): NotifyEvent {
  const { printer, task } = a;
  const used = task.unit === 'prints' ? Math.round(task.used) : Math.round(task.used * 10) / 10;
  return {
    kind: 'maintenance',
    printerId: printer.id,
    printerName: printer.name,
    userIds: [],
    actorId: null,
    title: `${printer.name}: ${task.name} is ${task.state}`,
    body: `${used} of ${task.every} ${UNIT_LABELS[task.unit]}`,
    link: link(a.publicUrl, `/printers/${printer.id}/maintenance`),
    at: a.at,
  };
}

export function testEvent(a: { at: number }): NotifyEvent {
  return {
    kind: 'test',
    printerId: null,
    printerName: '',
    userIds: [],
    actorId: null,
    title: 'Printhub test',
    body: 'Notifications from Printhub reach you here',
    link: null,
    at: a.at,
  };
}

const TAGS: Record<NotifyEvent['kind'], string> = {
  finished: 'white_check_mark',
  failed: 'x',
  attention: 'warning',
  bed: 'broom',
  approval: 'raised_hand',
  maintenance: 'wrench',
  test: 'wave',
};
const COLORS: Record<NotifyEvent['kind'], number> = {
  finished: 0x3fb950,
  failed: 0xe5534b,
  attention: 0xf2994a,
  bed: 0xf2994a,
  approval: 0x8b949e,
  maintenance: 0xf2994a,
  test: 0x8b949e,
};

const truncate = (s: string, max: number): string => {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  // Don't leave half of a surrogate pair at the end.
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
};

export function ntfyPayload(e: NotifyEvent, topic: string): Record<string, unknown> {
  const p: Record<string, unknown> = {
    topic,
    title: truncate(e.title, 256),
    message: truncate(e.body, 4096),
    tags: [TAGS[e.kind]],
    priority: e.kind === 'failed' || e.kind === 'attention' ? 4 : 3,
  };
  if (e.link) {
    p.click = e.link;
    if (e.kind === 'bed' || e.kind === 'approval' || e.kind === 'maintenance') p.actions = [{ action: 'view', label: 'Open Printhub', url: e.link }];
  }
  return p;
}

const SPECIAL = /[\\*_~`|[\]()<>#\-@]/g;

/** Puts a backslash before every character that Discord markdown could act on. */
export function escapeDiscord(s: string): string {
  return s.replace(SPECIAL, '\\$&');
}

/** Escapes and truncates together, so the cut never separates a backslash from its character. */
function escapeLimited(s: string, max: number): string {
  let out = '';
  for (const ch of s) {
    const piece = escapeDiscord(ch);
    if (out.length + piece.length > max) break;
    out += piece;
  }
  return out;
}

export function discordPayload(e: NotifyEvent): Record<string, unknown> {
  const embed: Record<string, unknown> = {
    title: truncate(e.title, 256),
    description: escapeLimited(e.body, 4096),
    timestamp: new Date(e.at).toISOString(),
    color: COLORS[e.kind],
  };
  if (e.link) embed.url = e.link;
  return { username: 'Printhub', allowed_mentions: { parse: [] }, embeds: [embed] };
}
