import type { PlannedFilament, SlicedPlate } from '@printhub/shared';

/** The plate's filaments with their prices fixed now; null when none has a weight. */
export function plannedFilament(
  plate: SlicedPlate,
  price: (material: string | null) => number | null,
): PlannedFilament[] | null {
  const plan = plate.filaments
    .flatMap((f) =>
      f.grams !== null && f.grams > 0
        ? [{ material: f.material, colorHex: f.colorHex, grams: f.grams, pricePerKg: price(f.material) }]
        : [],
    );
  return plan.length > 0 ? plan : null;
}

const round1 = (x: number): number => Math.round((x + Number.EPSILON) * 10) / 10;
const round2 = (x: number): number => Math.round((x + Number.EPSILON) * 100) / 100;

/** What a job used and cost when it ended. Pure: the caller supplies the plan, the last progress and the printer's report. */
export function settle(input: {
  status: 'finished' | 'failed' | 'cancelled' | 'start_failed';
  plan: PlannedFilament[] | null;
  progressPct: number | null;
  reportedG: number | null;
}): { usedG: number | null; cost: number | null; costPartial: boolean } {
  const { status, plan, progressPct, reportedG } = input;
  const plannedTotal = plan ? plan.reduce((sum, f) => sum + f.grams, 0) : 0;
  const reported = reportedG !== null && reportedG > 0 ? reportedG : null;

  let used: number | null;
  if (status === 'start_failed') used = 0;
  else if (reported !== null) used = reported;
  else if (!plan) used = null;
  else if (status === 'finished') used = plannedTotal;
  else used = progressPct === null ? null : (plannedTotal * Math.min(Math.max(progressPct, 0), 100)) / 100;

  if (used === null) return { usedG: null, cost: null, costPartial: false };
  const usedG = round1(used);
  if (!plan || plannedTotal <= 0) return { usedG, cost: null, costPartial: false };

  let sum = 0;
  let priced = 0;
  for (const f of plan) {
    if (f.pricePerKg === null || f.material === null) continue;
    priced++;
    sum += ((f.grams / plannedTotal) * used * f.pricePerKg) / 1000;
  }
  if (priced === 0) return { usedG, cost: null, costPartial: false };
  return { usedG, cost: round2(sum), costPartial: priced < plan.length };
}
