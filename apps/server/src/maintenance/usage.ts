import { and, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { jobs } from '../db/schema.js';

type Reader = Pick<Db, 'select'>;

/** Jobs that wore the printer: ended on their own or by a person, not ones that never started. */
const WORN = ['finished', 'failed', 'cancelled'] as const;

/** Print hours and print count on a printer for jobs that ended after `since`. */
export function usageFor(db: Reader, printerId: string, since: number, _now: number): { hours: number; prints: number } {
  const row = db
    .select({
      // A job recorded as ending before it started counts as no time, like in the history stats.
      ms: sql<number>`coalesce(sum(case when ${jobs.endedAt} >= ${jobs.startedAt} then ${jobs.endedAt} - ${jobs.startedAt} else 0 end), 0)`,
      prints: sql<number>`count(*)`,
    })
    .from(jobs)
    .where(
      and(
        eq(jobs.printerId, printerId),
        inArray(jobs.status, [...WORN]),
        isNotNull(jobs.startedAt),
        isNotNull(jobs.endedAt),
        gt(jobs.endedAt, since),
      ),
    )
    .get();
  return { hours: (row?.ms ?? 0) / 3_600_000, prints: row?.prints ?? 0 };
}
