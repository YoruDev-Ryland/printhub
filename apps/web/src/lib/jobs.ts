import { useState } from 'react';
import { can, type JobView, type PrinterSummary } from '@printhub/shared';

export const SENDING_LINE = 'Sending to the printer…';
export const STARTING_LINE = 'Waiting for the printer to start…';
export const OUTSIDE_LINE = 'Started outside Printhub';

/** "Started by sam"; a deleted user leaves the job without a name. */
export function startedBy(job: JobView): string | null {
  return job.user ? `Started by ${job.user.username}` : null;
}

/** The file is on its way or the printer hasn't begun yet: nothing to pause, only to cancel. */
export const isPreparing = (job: JobView | null): boolean => job?.status === 'sending' || job?.status === 'starting';

/**
 * May this person pause, resume or cancel the printer's job? Owners always; operators when the active job is theirs.
 * A print started outside Printhub has no job, so only owners can.
 */
export function canControlJob(printer: PrinterSummary, userId: string): boolean {
  if (can(printer.grant, 'cancelAnyJob')) return true;
  const job = printer.activeJob;
  return can(printer.grant, 'cancelOwnJob') && job !== null && job.status !== 'start_failed' && job.user?.id === userId;
}

const DISMISSED_KEY = 'printhub.dismissedJobs';
/** A failed start is shown for 15 minutes; a few dozen ids cover any realistic number of printers. */
const DISMISSED_MAX = 50;

function readDismissed(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Failed starts this browser has dismissed, by job id. Kept in localStorage so a reload doesn't bring them back. */
export function useDismissedJobs(): { isDismissed: (jobId: string) => boolean; dismiss: (jobId: string) => void } {
  const [ids, setIds] = useState<string[]>(readDismissed);
  return {
    isDismissed: (jobId) => ids.includes(jobId),
    dismiss: (jobId) => {
      const next = [...readDismissed().filter((x) => x !== jobId), jobId].slice(-DISMISSED_MAX);
      setIds(next);
      try {
        localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
      } catch {
        // private mode: dismissed for this page only
      }
    },
  };
}
