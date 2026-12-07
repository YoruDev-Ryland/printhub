import { z } from 'zod';

export const QUEUE_STATUSES = ['queued', 'held', 'started', 'rejected'] as const;
export type QueueStatus = (typeof QUEUE_STATUSES)[number];

/** Check block codes that only say "not now"; an enqueue ignores them, the queue waits them out. */
export const STATE_BLOCK_CODES = ['not_ready', 'bed_not_clear'] as const;
export const isStateBlock = (code: string): boolean => (STATE_BLOCK_CODES as readonly string[]).includes(code);

export type QueueWaitCode = 'approval' | 'bed' | 'busy' | 'offline' | 'printer' | 'any';
export interface QueueWait {
  code: QueueWaitCode;
  printerId: string | null;
  message: string;
}

export interface QueueEntryView {
  id: string;
  fileName: string;
  plate: number;
  estimatedS: number | null;
  filaments: { colorHex: string | null; material: string | null }[];
  hasThumbnail: boolean;
  user: { id: string; username: string } | null;
  /** null = any compatible printer the requester can use. */
  printer: { id: string; name: string } | null;
  status: QueueStatus;
  /** Held or rejected: why. */
  reason: string | null;
  /** Queued: what it waits for; null when it is about to start. */
  waiting: QueueWait | null;
  createdAt: number;
  /** Whether a timelapse was asked for; it is only made if the printer records them. */
  timelapse: boolean;
  /** Warnings an approver would accept on the target printer (only for callers who can approve). */
  approvalWarnings: string[];
  can: { remove: boolean; approveOn: string[]; reject: boolean; retry: boolean; moveToFront: boolean };
}

export const EnqueueBodySchema = z
  .object({
    fileId: z.string().min(1).max(64),
    plate: z.number().int().min(1).max(64),
    printerId: z.string().min(1).max(64).nullable(),
    mapping: z.array(z.string().max(64).nullable()).max(64).optional(),
    bedLeveling: z.boolean().default(true),
    /** Omitted = on (when the printer records timelapses). */
    timelapse: z.boolean().optional(),
    acceptWarnings: z.boolean().default(false),
  })
  .strict();
export type EnqueueBody = z.infer<typeof EnqueueBodySchema>;

export const ApproveBodySchema = z
  .object({
    /** Required for an any-printer entry: the printer the approval is for. */
    printerId: z.string().min(1).max(64).optional(),
    /** The warnings the approver was shown and accepts; a warning that applies but isn't listed refuses the approval. */
    acceptWarnings: z.array(z.string().max(500)).max(64).default([]),
  })
  .strict();
export type ApproveBody = z.infer<typeof ApproveBodySchema>;
