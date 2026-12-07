export const TIMELAPSE_STATUSES = ['capturing', 'rendering', 'ready', 'failed', 'none'] as const;
export type TimelapseStatus = (typeof TIMELAPSE_STATUSES)[number];

export interface TimelapseView {
  status: TimelapseStatus;
  frames: number;
  /** Size of the video; null until it is ready. */
  bytes: number | null;
  /** The viewer may delete this timelapse. */
  canDelete: boolean;
}

/** One row of a printer's Timelapses tab. */
export interface TimelapseListEntry {
  jobId: string;
  fileName: string;
  endedAt: number | null;
  durationS: number | null;
  user: { id: string; username: string } | null;
  timelapse: TimelapseView;
}
