import { can, type Capabilities, type PrinterGrant, type TimelapseView } from '@printhub/shared';
import type { JobRow } from '../jobs/registry.js';
import type { printers } from '../db/schema.js';

/** Whether a print should be captured: the printer records timelapses, it has a camera and the print didn't opt out. */
export function wantsTimelapse(
  printer: Pick<typeof printers.$inferSelect, 'timelapse'>,
  caps: Pick<Capabilities, 'cameras'>,
  requested?: boolean,
): boolean {
  return printer.timelapse && caps.cameras.length > 0 && requested !== false;
}

/** A job's timelapse as the viewer sees it; null when the job has none. A null viewer can't delete. */
export function timelapseView(
  row: Pick<JobRow, 'timelapseStatus' | 'timelapseFrames' | 'timelapseBytes' | 'userId'>,
  viewerId: string | null,
  grant: PrinterGrant | null,
): TimelapseView | null {
  if (row.timelapseStatus === null) return null;
  return {
    status: row.timelapseStatus,
    frames: row.timelapseFrames,
    bytes: row.timelapseBytes,
    canDelete: (grant !== null && can(grant, 'manage')) || (viewerId !== null && row.userId === viewerId),
  };
}
