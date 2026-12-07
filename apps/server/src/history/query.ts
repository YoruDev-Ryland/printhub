import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import {
  ENDED_STATUSES,
  can,
  type HistoryEntry,
  type HistoryPage,
  type HistoryQuery,
  type PlannedFilament,
  type PrinterGrant,
  type StatsGroup,
  type StatsView,
} from '@printhub/shared';
import { getCurrency } from '../costs/prices.js';
import type { Db } from '../db/client.js';
import { jobs, printerGrants, printers, users } from '../db/schema.js';
import { toJobView, type JobRow } from '../jobs/registry.js';

type Reader = Pick<Db, 'select'>;

export const BAD_CURSOR = 'Bad cursor';
/** Ranges longer than this are bucketed by month. */
const MAX_DAILY_DAYS = 400;
/** Bounds the buckets built for an absurdly long range. */
const MAX_BUCKETS = 1200;

/** Printers the user holds `view` on: any grant at all. */
function viewable(userId: string): SQL {
  return sql`${jobs.printerId} in (select ${printerGrants.printerId} from ${printerGrants} where ${printerGrants.userId} = ${userId})`;
}

/** `text` as a LIKE pattern that matches it literally anywhere, with `\` as the escape character. */
const containsPattern = (text: string): string => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

export const encodeCursor = (endedAt: number, id: string): string => Buffer.from(`${endedAt}:${id}`).toString('base64url');

export function decodeCursor(cursor: string): { endedAt: number; id: string } | null {
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const at = text.indexOf(':');
  if (at < 1 || encodeCursor(Number(text.slice(0, at)), text.slice(at + 1)) !== cursor) return null;
  const endedAt = Number(text.slice(0, at));
  const id = text.slice(at + 1);
  return Number.isSafeInteger(endedAt) && id.length > 0 ? { endedAt, id } : null;
}

function filamentsOf(json: string | null): HistoryEntry['filaments'] {
  if (!json) return [];
  try {
    return (JSON.parse(json) as PlannedFilament[]).map((f) => ({ material: f.material, colorHex: f.colorHex }));
  } catch {
    return [];
  }
}

export function toHistoryEntry(db: Reader, row: JobRow, printerName: string, isOwner: boolean, viewer: { userId: string; grant: PrinterGrant }): HistoryEntry {
  return {
    ...toJobView(db, row, viewer),
    printer: { id: row.printerId, name: printerName },
    durationS: row.startedAt !== null && row.endedAt !== null ? Math.max(0, Math.round((row.endedAt - row.startedAt) / 1000)) : null,
    filaments: filamentsOf(row.filamentJson),
    canAssign: isOwner && row.source === 'outside',
  };
}

/** The user's grants by printer. */
function grantsOf(db: Reader, userId: string): Map<string, PrinterGrant> {
  return new Map(
    db
      .select({ printerId: printerGrants.printerId, role: printerGrants.role, estop: printerGrants.estop })
      .from(printerGrants)
      .where(eq(printerGrants.userId, userId))
      .all()
      .map((g) => [g.printerId, { role: g.role, estop: g.estop }]),
  );
}

/** One page of ended jobs on printers the user can view. Returns null for a bad cursor. */
export function historyPage(db: Reader, userId: string, q: HistoryQuery): HistoryPage | null {
  const where: (SQL | undefined)[] = [inArray(jobs.status, [...ENDED_STATUSES]), isNotNull(jobs.endedAt), viewable(userId)];
  if (q.printerId !== undefined) where.push(eq(jobs.printerId, q.printerId));
  if (q.userId !== undefined) where.push(q.userId === 'none' ? isNull(jobs.userId) : eq(jobs.userId, q.userId));
  if (q.outcome !== undefined) where.push(eq(jobs.status, q.outcome));
  if (q.from !== undefined) where.push(gte(jobs.endedAt, q.from));
  if (q.to !== undefined) where.push(lt(jobs.endedAt, q.to));
  // SQLite's LIKE ignores ASCII case.
  if (q.q !== undefined) where.push(sql`${jobs.fileName} like ${containsPattern(q.q)} escape '\\'`);
  if (q.cursor !== undefined) {
    const c = decodeCursor(q.cursor);
    if (!c) return null;
    where.push(or(lt(jobs.endedAt, c.endedAt), and(eq(jobs.endedAt, c.endedAt), lt(jobs.id, c.id))));
  }
  const rows = db
    .select({ job: jobs, printerName: printers.name })
    .from(jobs)
    .innerJoin(printers, eq(printers.id, jobs.printerId))
    .where(and(...where))
    .orderBy(desc(jobs.endedAt), desc(jobs.id))
    .limit(q.limit + 1)
    .all();
  const grants = grantsOf(db, userId);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    entries: page.map((r) => {
      const grant = grants.get(r.job.printerId) ?? { role: null, estop: false };
      return toHistoryEntry(db, r.job, r.printerName, can(grant, 'manage'), { userId, grant });
    }),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.job.endedAt!, last.job.id) : null,
  };
}

/** The calendar month containing `now`, in the server's local time: [start, start of the next month). */
export function currentMonth(now: number): { from: number; to: number } {
  const d = new Date(now);
  return { from: new Date(d.getFullYear(), d.getMonth(), 1).getTime(), to: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() };
}

/** Per-group aggregates; costs count only jobs priced in `currency`, so groups never mix currencies. */
const aggregatesIn = (currency: string) => ({
  prints: sql<number>`count(*)`,
  finished: sql<number>`coalesce(sum(${jobs.status} = 'finished'), 0)`,
  failed: sql<number>`coalesce(sum(${jobs.status} = 'failed'), 0)`,
  cancelled: sql<number>`coalesce(sum(${jobs.status} = 'cancelled'), 0)`,
  printMs: sql<number>`coalesce(sum(case when ${jobs.startedAt} is not null and ${jobs.endedAt} >= ${jobs.startedAt} then ${jobs.endedAt} - ${jobs.startedAt} else 0 end), 0)`,
  grams: sql<number>`coalesce(sum(${jobs.usedG}), 0)`,
  cost: sql<number | null>`sum(case when ${jobs.currency} = ${currency} then ${jobs.cost} end)`,
});

type AggRow = { prints: number; finished: number; failed: number; cancelled: number; printMs: number; grams: number; cost: number | null };

const round = (n: number, places: number): number => {
  const f = 10 ** places;
  return Math.round((n + Number.EPSILON) * f) / f;
};

function toGroup(id: string | null, name: string, r: AggRow): StatsGroup {
  return {
    id,
    name,
    prints: r.prints,
    finished: r.finished,
    failed: r.failed,
    cancelled: r.cancelled,
    successRate: r.prints > 0 ? r.finished / r.prints : null,
    printS: Math.round(r.printMs / 1000),
    grams: round(r.grams, 1),
    cost: r.cost === null ? null : round(r.cost, 2),
  };
}

const byCount = (a: StatsGroup, b: StatsGroup): number => b.prints - a.prints || a.name.localeCompare(b.name);

const pad = (n: number): string => String(n).padStart(2, '0');

/** Every bucket key from `from` up to (not including) `to`, by day or by month. */
function bucketKeys(from: number, to: number, monthly: boolean): string[] {
  const keys: string[] = [];
  const start = new Date(from);
  const d = monthly ? new Date(start.getFullYear(), start.getMonth(), 1) : new Date(start.getFullYear(), start.getMonth(), start.getDate());
  while (d.getTime() < to && keys.length < MAX_BUCKETS) {
    keys.push(monthly ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}` : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
    if (monthly) d.setMonth(d.getMonth() + 1);
    else d.setDate(d.getDate() + 1);
  }
  return keys;
}

/**
 * The range a stats query covers. A missing `from` is the start of `to`'s month (or of this month when both are
 * missing); a missing `to` is the end of this month, or of `from`'s month when that is later. Local time.
 */
export function resolveRange(q: { from?: number; to?: number }, now = Date.now()): { from: number; to: number } {
  const month = currentMonth(now);
  const from = q.from ?? (q.to !== undefined ? currentMonth(q.to - 1).from : month.from);
  const to = q.to ?? Math.max(month.to, currentMonth(from).to);
  return { from, to };
}

/** Totals and breakdowns of ended prints (not start failures) in [from, to) on printers the user can view. */
export function statsFor(db: Reader, userId: string, q: { from: number; to: number; printerId?: string }): StatsView {
  const { from, to } = q;
  const currency = getCurrency(db);
  const aggregates = aggregatesIn(currency);
  const where = and(
    inArray(jobs.status, ENDED_STATUSES.filter((s) => s !== 'start_failed')),
    isNotNull(jobs.endedAt),
    gte(jobs.endedAt, from),
    lt(jobs.endedAt, to),
    viewable(userId),
    q.printerId === undefined ? undefined : eq(jobs.printerId, q.printerId),
  );

  const otherCurrencyPrints =
    db
      .select({ n: sql<number>`count(*)` })
      .from(jobs)
      .where(and(where, isNotNull(jobs.cost), sql`${jobs.currency} is not ${currency}`))
      .get()?.n ?? 0;
  const totals = db.select(aggregates).from(jobs).where(where).get() as AggRow;
  const userRows = db
    .select({ id: jobs.userId, name: users.username, ...aggregates })
    .from(jobs)
    .leftJoin(users, eq(users.id, jobs.userId))
    .where(where)
    .groupBy(jobs.userId)
    .all();
  const printerRows = db
    .select({ id: jobs.printerId, name: printers.name, ...aggregates })
    .from(jobs)
    .innerJoin(printers, eq(printers.id, jobs.printerId))
    .where(where)
    .groupBy(jobs.printerId)
    .all();

  const monthly = (to - from) / 86_400_000 > MAX_DAILY_DAYS;
  const fmt = monthly ? '%Y-%m' : '%Y-%m-%d';
  const dayExpr = sql<string>`strftime(${fmt}, ${jobs.endedAt} / 1000, 'unixepoch', 'localtime')`;
  const dayRows = db
    .select({ day: dayExpr, prints: aggregates.prints, grams: aggregates.grams })
    .from(jobs)
    .where(where)
    .groupBy(dayExpr)
    .all();
  const found = new Map(dayRows.map((r) => [r.day, r]));
  // Monthly buckets start at the first print in range, so "all time" doesn't walk from 1970; daily ones keep the
  // whole range. Keep the walk bounded: an enormous range only shows its first buckets.
  const first = monthly ? (db.select({ at: sql<number | null>`min(${jobs.endedAt})` }).from(jobs).where(where).get()?.at ?? null) : null;
  const keys = bucketKeys(Math.max(from, first ?? from), Math.min(to, 8.64e15), monthly);
  const byDay = keys.map((day) => ({ day, prints: found.get(day)?.prints ?? 0, grams: round(found.get(day)?.grams ?? 0, 1) }));

  return {
    from,
    to,
    currency,
    otherCurrencyPrints,
    totals: toGroup(null, '', totals),
    byUser: userRows.map((r) => toGroup(r.id, r.name ?? '', r)).sort(byCount),
    byPrinter: printerRows.map((r) => toGroup(r.id, r.name, r)).sort(byCount),
    byDay,
  };
}
