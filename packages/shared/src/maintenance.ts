import { z } from 'zod';

export const MAINTENANCE_UNITS = ['hours', 'prints', 'days'] as const;
export type MaintenanceUnit = (typeof MAINTENANCE_UNITS)[number];

export const MAINTENANCE_STATES = ['ok', 'soon', 'due', 'overdue'] as const;
export type MaintenanceState = (typeof MAINTENANCE_STATES)[number];

/** The largest interval a task may use, per unit. */
export const MAX_EVERY: Record<MaintenanceUnit, number> = { hours: 100000, prints: 100000, days: 3650 };

export const MAX_TASKS_PER_PRINTER = 50;
export const MAX_TASK_NAME = 60;

export const BAD_TASK_NAME = 'Use 1 to 60 characters for the task';
export const badInterval = (unit: MaintenanceUnit): string => `Use a whole number from 1 to ${MAX_EVERY[unit]}`;

/** `ok` below 0.9 of the interval, `soon` from 0.9, `due` from 1.0, `overdue` from 1.25. */
export function maintenanceState(ratio: number): MaintenanceState {
  if (ratio >= 1.25) return 'overdue';
  if (ratio >= 1) return 'due';
  if (ratio >= 0.9) return 'soon';
  return 'ok';
}

export interface MaintenanceTaskView {
  id: string;
  printerId: string;
  printerName: string;
  name: string;
  unit: MaintenanceUnit;
  every: number;
  /** Usage since the task was last done: one decimal for hours and days, whole for prints. */
  used: number;
  ratio: number;
  state: MaintenanceState;
  lastDoneAt: number;
  lastDoneBy: { id: string; username: string } | null;
  canManage: boolean;
}

export const MaintenanceTaskBodySchema = z
  .object({
    name: z.string(),
    unit: z.enum(MAINTENANCE_UNITS),
    every: z.number(),
  })
  .superRefine((body, ctx) => {
    const length = body.name.trim().length;
    if (length < 1 || length > MAX_TASK_NAME) ctx.addIssue({ code: 'custom', path: ['name'], message: BAD_TASK_NAME });
    if (!Number.isInteger(body.every) || body.every < 1 || body.every > MAX_EVERY[body.unit]) {
      ctx.addIssue({ code: 'custom', path: ['every'], message: badInterval(body.unit) });
    }
  });
export type MaintenanceTaskBody = z.infer<typeof MaintenanceTaskBodySchema>;
