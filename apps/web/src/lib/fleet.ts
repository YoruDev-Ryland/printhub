import { can, stateLabel, type PrinterSnapshot, type PrinterSummary, type Role } from '@printhub/shared';

/** Why a printer is waiting on a person, or null when it isn't. */
export type Attention = 'error' | 'paused' | 'bed';

export function attentionOf(s: PrinterSnapshot | null): Attention | null {
  if (!s) return null;
  if (s.state === 'error') return 'error';
  if (s.state === 'paused') return 'paused';
  if ((s.state === 'finished' || s.state === 'idle') && !s.bedClear) return 'bed';
  return null;
}

const ATTENTION_ORDER: Record<Attention, number> = { error: 0, paused: 1, bed: 2 };

/**
 * Attention printers first (errors, then paused, then bed-to-clear), then printing ones by time left
 * (soonest first), then everything else by name.
 */
export function sortPrinters<T extends { name: string; snapshot: PrinterSnapshot | null }>(rows: readonly T[]): T[] {
  const key = (r: T): [number, number] => {
    const a = attentionOf(r.snapshot);
    if (a) return [0, ATTENTION_ORDER[a]];
    if (r.snapshot?.state === 'printing') return [1, r.snapshot.job?.remainingS ?? Number.MAX_SAFE_INTEGER];
    return [2, 0];
  };
  return [...rows].sort((x, y) => {
    const [gx, kx] = key(x);
    const [gy, ky] = key(y);
    return gx - gy || kx - ky || x.name.localeCompare(y.name);
  });
}

/** "1h 48m", "12m", "<1m", or "—" when unknown. */
export function formatRemaining(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds < 60) return '<1m';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Local wall-clock finish time, e.g. "~14:32". Empty when unknown. */
export function formatFinishTime(seconds: number | null | undefined, now: Date = new Date()): string {
  if (seconds === null || seconds === undefined) return '';
  return `~${clockTime(new Date(now.getTime() + seconds * 1000))}`;
}

export function clockTime(d: Date): string {
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** Whole percent for display; never shows 100 before the job is actually done. */
export function wholePct(pct: number): number {
  return Math.max(0, Math.min(100, Math.floor(pct)));
}

const DRIVER_LABELS: Record<string, string> = {
  sim: 'Simulator',
  moonraker: 'Klipper',
  bambu: 'Bambu Lab',
};

export function driverLabel(driver: string): string {
  return DRIVER_LABELS[driver] ?? driver;
}

const RELATION: Record<Role, string> = { owner: 'yours', operator: 'you operate', viewer: 'view only' };

/** "Simulator · yours" */
export function printerSubtitle(p: PrinterSummary): string {
  return p.grant.role ? `${driverLabel(p.driver)} · ${RELATION[p.grant.role]}` : driverLabel(p.driver);
}

export type StateTone = 'hot' | 'fault' | 'ok' | 'mute';

const STATE_TONE: Record<PrinterSnapshot['state'], StateTone> = {
  printing: 'hot',
  paused: 'fault',
  error: 'fault',
  finished: 'ok',
  idle: 'mute',
  offline: 'mute',
};

export function stateOf(s: PrinterSnapshot | null): { label: string; tone: StateTone } {
  if (!s) return { label: 'Connecting', tone: 'mute' };
  const tone = s.state === 'idle' && s.bedClear ? 'ok' : STATE_TONE[s.state];
  return { label: stateLabel(s), tone };
}

/** End a phrase with a full stop unless it already ends a sentence. */
export const sentence = (t: string): string => (/[.!?…]$/.test(t) ? t : `${t}.`);

/** Plain-language headline and next step for an attention card. */
export function attentionCopy(s: PrinterSnapshot, a: Attention): { problem: string; next: string } {
  if (s.error) {
    return { problem: sentence(s.error.message), next: s.error.action ? sentence(s.error.action) : '' };
  }
  if (a === 'paused') return { problem: 'Paused.', next: 'Resume when you’re ready.' };
  if (s.state === 'finished') {
    return { problem: 'Print finished.', next: 'Take the part off, then confirm the bed is clear so the next job can start.' };
  }
  return { problem: 'The bed may not be clear.', next: 'Check the plate, then confirm it’s clear so the next job can start.' };
}

/** The error code of a printer whose remote agent is not connected to the hub. */
export const AGENT_OFFLINE = 'AGENT_OFFLINE';

/**
 * Why an offline printer is offline, in plain words, and the fix for people who can act on it.
 * - `agent`: the remote agent is gone; the fix is for operators and owners.
 * - `error`: the driver knows why (e.g. Bambu `AUTH` / `TLS`); the fix touches printer settings, so owners only.
 * - `unreachable`: nothing more to say; it reconnects on its own.
 */
export function offlineCopy(
  p: PrinterSummary,
  s: PrinterSnapshot,
): { kind: 'agent' | 'error' | 'unreachable'; reason: string; action: string | null } {
  if (s.error?.code === AGENT_OFFLINE) {
    const reason = p.agent ? `${p.agent.name} agent is not connected` : s.error.message;
    const action = s.error.action && can(p.grant, 'print') ? sentence(s.error.action) : null;
    return { kind: 'agent', reason, action };
  }
  if (s.error) {
    const action = s.error.action && can(p.grant, 'manage') ? sentence(s.error.action) : null;
    return { kind: 'error', reason: s.error.message, action };
  }
  return { kind: 'unreachable', reason: 'can’t reach the printer', action: null };
}
