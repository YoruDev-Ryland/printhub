import {
  can,
  isStateBlock,
  type PrinterGrant,
  type PrinterSnapshot,
  type QueueWait,
  type QueueWaitCode,
  type SlicedFileMeta,
} from '@printhub/shared';
import type { queueEntries } from '../db/schema.js';
import { checkPrint } from '../files/compat.js';
import { bedReady } from '../printers/bed.js';

export type EntryRow = typeof queueEntries.$inferSelect;

export interface Candidate {
  printer: {
    id: string;
    name: string;
    driver: string;
    model: string | null;
    requireApproval: boolean;
    bedConfirmedAt: number | null;
    bedUsedAt: number | null;
  };
  snapshot: PrinterSnapshot;
  hasActiveJob: boolean;
  /** null when this printer can start prints from Printhub; else why not (read-only reason, agent too old). */
  cannotStart: string | null;
  requester: PrinterGrant;
  /** A valid approval for this entry on this printer (approver still holds approveJobs), or null. */
  approval: { acceptedWarnings: string[] } | null;
}

export type Verdict =
  | { kind: 'start'; mapping: (string | null)[] }
  | { kind: 'wait'; wait: QueueWait }
  | { kind: 'hold'; reason: string };

/** A stored JSON list; anything unreadable or not an array gives `fallback`. */
export const parseList = <T extends unknown[] | null>(json: string | null, fallback: T): T => {
  if (json === null) return fallback;
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * Decides what a queued entry does on one candidate printer. Pure: the dispatcher gathers the inputs.
 * A specific-printer entry that can never proceed as it stands is held for a person; an any-printer
 * entry just waits, since another printer may suit it.
 */
export function evaluate(entry: EntryRow, meta: SlicedFileMeta, c: Candidate): Verdict {
  const p = c.printer.name;
  const any = entry.printerId === null;
  const wait = (code: QueueWaitCode, message: string): Verdict => ({
    kind: 'wait',
    wait: { code, printerId: c.printer.id, message },
  });
  // A specific entry holds with `reason`. An any-printer entry waits for another printer instead: nothing about this
  // one is going to change by itself, so it names no printer.
  const stuck = (reason: string): Verdict =>
    any
      ? { kind: 'wait', wait: { code: 'any', printerId: null, message: 'Waiting for a compatible printer to be free' } }
      : { kind: 'hold', reason };

  if (!can(c.requester, 'print')) return stuck(`You no longer have print access to ${p}`);

  const isOwner = c.requester.role === 'owner';
  if (c.printer.requireApproval && !isOwner && c.approval === null) {
    return wait('approval', any ? 'Waiting for a printer owner to approve' : `Waiting for ${p}'s owner to approve`);
  }

  const state = c.snapshot.state;
  if (state === 'offline') return wait('offline', `${p} is offline`);
  if (c.hasActiveJob || state === 'printing' || state === 'paused') return wait('busy', `Waiting for ${p} to finish`);
  if (c.cannotStart !== null) return stuck(c.cannotStart);
  if (state !== 'idle' && state !== 'finished') return wait('printer', `Waiting for ${p} to be ready`);

  if (!bedReady(c.printer, c.snapshot)) return wait('bed', `Waiting for someone to confirm ${p}'s bed is clear`);

  const mapping = any ? undefined : parseList<(string | null)[] | null>(entry.mappingJson, null) ?? undefined;
  const result = checkPrint({
    meta,
    plate: entry.plate,
    printer: { driver: c.printer.driver, model: c.printer.model, snapshot: c.snapshot },
    mapping,
    isOwner,
    // The bed was settled above.
    canConfirmBedClear: true,
  });

  const block = result.blocks.find((b) => !isStateBlock(b.code));
  if (block) return stuck(block.message);

  // Only an owner's own acceptance counts for the entry; an approval carries its approver's acceptance.
  const accepted = new Set<string>([
    ...(isOwner ? parseList<string[]>(entry.acceptedWarningsJson, []) : []),
    ...(c.approval?.acceptedWarnings ?? []),
  ]);
  const unaccepted = result.warnings.find((w) => !accepted.has(w.message));
  if (unaccepted) return stuck(unaccepted.message);

  return { kind: 'start', mapping: result.mapping };
}

const WAIT_PRIORITY: QueueWaitCode[] = ['bed', 'approval', 'busy', 'printer', 'offline'];

/** An any-printer entry's wait across its candidates: bed > approval > busy > printer > offline; none → 'any'. */
export function summarizeWaits(verdicts: Verdict[]): QueueWait {
  const waits = verdicts.flatMap((v) => (v.kind === 'wait' ? [v.wait] : []));
  for (const code of WAIT_PRIORITY) {
    const hit = waits.find((w) => w.code === code);
    if (hit) return hit;
  }
  return { code: 'any', printerId: null, message: 'Waiting for a compatible printer to be free' };
}
