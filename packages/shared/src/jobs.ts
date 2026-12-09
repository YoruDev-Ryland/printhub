import type { TimelapseView } from './timelapse.js';

export const JOB_ACTIVE = ['sending', 'starting', 'printing', 'paused'] as const;
export const JOB_STATUSES = [...JOB_ACTIVE, 'finished', 'failed', 'cancelled', 'start_failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export interface JobView {
  id: string;
  printerId: string;
  status: JobStatus;
  fileName: string;
  plate: number;
  /** null: the user was deleted. */
  user: { id: string; username: string } | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  error: string | null;
  hasThumbnail: boolean;
  /** A camera photo taken as the print ended. */
  hasPhoto: boolean;
  /** 'outside': the printer was seen running a print that Printhub didn't start. */
  source: 'printhub' | 'outside';
  /** Last seen while running. */
  progressPct: number | null;
  /** Filament used in grams; set when the job ended. */
  usedG: number | null;
  cost: number | null;
  /** Some filament had no price, so `cost` leaves it out. */
  costPartial: boolean;
  /** Set with `cost`. */
  currency: string | null;
  /** null = no timelapse for this job. */
  timelapse: TimelapseView | null;
}
