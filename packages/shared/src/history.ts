import { z } from 'zod';
import type { JobView } from './jobs.js';

export const ENDED_STATUSES = ['finished', 'failed', 'cancelled', 'start_failed'] as const;
export type EndedStatus = (typeof ENDED_STATUSES)[number];

/** One filament of a print's plan, as read from the sliced file. */
export interface PlannedFilament {
  material: string | null;
  colorHex: string | null;
  grams: number;
  pricePerKg: number | null;
}

export interface HistoryEntry extends JobView {
  printer: { id: string; name: string };
  durationS: number | null;
  /** From the plan, for swatches. */
  filaments: { material: string | null; colorHex: string | null }[];
  /** The caller owns the printer and the job is an unassigned or assigned outside print. */
  canAssign: boolean;
}

export interface HistoryPage {
  entries: HistoryEntry[];
  nextCursor: string | null;
}

export const HISTORY_PAGE_SIZE = 50;
export const HISTORY_MAX_LIMIT = 100;
export const HISTORY_MAX_SEARCH = 100;
const LONG_SEARCH = `Use at most ${HISTORY_MAX_SEARCH} characters in a search`;

const BAD_CURRENCY = 'Use a three-letter currency code, such as USD or EUR';
const BAD_MATERIAL = 'Material names use letters, numbers, spaces and + - . (up to 20)';
const BAD_PRICE = 'Prices are between 0 and 10000 per kg';
const BAD_RANGE = 'The start of the range must be before its end';
const TOO_MANY_MATERIALS = 'Use at most 50 materials';

const id = z.string().min(1).max(100);
const epochMs = z.coerce.number().int().min(0);

export const HistoryQuerySchema = z.object({
  printerId: id.optional(),
  /** 'none' means unassigned. */
  userId: id.optional(),
  outcome: z.enum(ENDED_STATUSES).optional(),
  from: epochMs.optional(),
  to: epochMs.optional(),
  /** Part of the file name, any case; blank means no filter. */
  q: z
    .string()
    .trim()
    .max(HISTORY_MAX_SEARCH, LONG_SEARCH)
    .transform((v) => v || undefined)
    .optional(),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(HISTORY_MAX_LIMIT).default(HISTORY_PAGE_SIZE),
});
export type HistoryQuery = z.infer<typeof HistoryQuerySchema>;

export const AssignBodySchema = z.object({ userId: id.nullable() });
export type AssignBody = z.infer<typeof AssignBodySchema>;

export interface StatsGroup {
  /** null for the totals and for unassigned outside prints. */
  id: string | null;
  name: string;
  prints: number;
  finished: number;
  failed: number;
  cancelled: number;
  successRate: number | null;
  printS: number;
  grams: number;
  cost: number | null;
}

export interface StatsView {
  from: number;
  to: number;
  /** The install currency now; every cost in this view is in it. */
  currency: string;
  /** In-range prints with a cost in another currency (set before the currency changed); left out of every cost sum. */
  otherCurrencyPrints: number;
  totals: StatsGroup;
  byUser: StatsGroup[];
  byPrinter: StatsGroup[];
  /** Every day in range as YYYY-MM-DD in the server's local time; ranges over 400 days bucket by month as YYYY-MM. */
  byDay: { day: string; prints: number; grams: number }[];
}

export const StatsQuerySchema = z
  .object({
    from: epochMs.optional(),
    to: epochMs.optional(),
    printerId: id.optional(),
  })
  .refine((q) => q.from === undefined || q.to === undefined || q.from < q.to, { message: BAD_RANGE, path: ['from'] });
export type StatsQuery = z.infer<typeof StatsQuerySchema>;

export const MATERIAL_RE = /^[A-Z0-9+\-. ]{1,20}$/;
export const MAX_PRICE_PER_KG = 10_000;
export const MAX_PRICED_MATERIALS = 50;

/** Trims and upper-cases a material name; null when it isn't a valid one. */
export function normalizeMaterial(raw: string): string | null {
  const m = raw.trim().toUpperCase();
  return MATERIAL_RE.test(m) ? m : null;
}

export const PriceListSchema = z
  .record(z.string(), z.number(BAD_PRICE).min(0, BAD_PRICE).max(MAX_PRICE_PER_KG, BAD_PRICE))
  .refine((r) => Object.keys(r).length <= MAX_PRICED_MATERIALS, { message: TOO_MANY_MATERIALS })
  .transform((r, ctx) => {
    const out: Record<string, number> = {};
    for (const [key, price] of Object.entries(r)) {
      const m = normalizeMaterial(key);
      if (m === null) {
        ctx.addIssue({ code: 'custom', message: BAD_MATERIAL, path: [key] });
        return z.NEVER;
      }
      out[m] = price;
    }
    return out;
  });
export type PriceList = z.infer<typeof PriceListSchema>;

const isCurrency = (v: string): boolean => /^[A-Z]{3}$/.test(v) && Intl.supportedValuesOf('currency').includes(v);

export const CostSettingsBodySchema = z.object({
  currency: z.string().refine(isCurrency, { message: BAD_CURRENCY }).optional(),
  prices: PriceListSchema.optional(),
});
export type CostSettingsBody = z.infer<typeof CostSettingsBodySchema>;

export interface CostSettingsView {
  currency: string;
  prices: Record<string, number>;
}

export interface PrinterPricesView {
  currency: string;
  /** The install-wide prices. */
  installPrices: Record<string, number>;
  /** This printer's own overrides. */
  prices: Record<string, number>;
}
