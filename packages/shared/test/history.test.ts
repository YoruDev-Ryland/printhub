import { describe, expect, it } from 'vitest';
import { CostSettingsBodySchema, HistoryQuerySchema, PriceListSchema, StatsQuerySchema } from '../src/index.js';

const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.error?.issues.map((i) => i.message) ?? [];

describe('PriceListSchema', () => {
  it('normalises material names', () => {
    const r = PriceListSchema.safeParse({ ' pla ': 20, 'PETG-CF': 35.5 });
    expect(r.success && r.data).toEqual({ PLA: 20, 'PETG-CF': 35.5 });
  });
  it('rejects odd material names', () => {
    const r = PriceListSchema.safeParse({ 'PLA<script>': 20 });
    expect(r.success).toBe(false);
    expect(messages(r)).toContain('Material names use letters, numbers, spaces and + - . (up to 20)');
  });
  it('rejects empty and too long names', () => {
    expect(PriceListSchema.safeParse({ '  ': 1 }).success).toBe(false);
    expect(PriceListSchema.safeParse({ [`${'A'.repeat(21)}`]: 1 }).success).toBe(false);
  });
  it('rejects prices outside 0..10000', () => {
    for (const p of [-1, 10001]) {
      const r = PriceListSchema.safeParse({ PLA: p });
      expect(r.success).toBe(false);
      expect(messages(r)).toContain('Prices are between 0 and 10000 per kg');
    }
    expect(PriceListSchema.safeParse({ PLA: 0 }).success).toBe(true);
    expect(PriceListSchema.safeParse({ PLA: 10000 }).success).toBe(true);
  });
  it('rejects more than 50 entries', () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`M${i}`, 1]));
    expect(PriceListSchema.safeParse(many(50)).success).toBe(true);
    expect(PriceListSchema.safeParse(many(51)).success).toBe(false);
  });
});

describe('CostSettingsBodySchema', () => {
  it('accepts a real currency and rejects others', () => {
    expect(CostSettingsBodySchema.safeParse({ currency: 'EUR' }).success).toBe(true);
    for (const c of ['usd', 'XYZ', 'US', 'EURO']) {
      const r = CostSettingsBodySchema.safeParse({ currency: c });
      expect(r.success).toBe(false);
      expect(messages(r)).toContain('Use a three-letter currency code, such as USD or EUR');
    }
  });
  it('allows prices alone', () => {
    const r = CostSettingsBodySchema.safeParse({ prices: { pla: 20 } });
    expect(r.success && r.data.prices).toEqual({ PLA: 20 });
  });
});

describe('HistoryQuerySchema', () => {
  it('coerces numbers from a query string', () => {
    const r = HistoryQuerySchema.safeParse({ limit: '50', from: '1000', to: '2000', userId: 'none', outcome: 'failed' });
    expect(r.success && r.data).toMatchObject({ limit: 50, from: 1000, to: 2000, userId: 'none', outcome: 'failed' });
  });
  it('defaults the limit to 50 and caps it at 100', () => {
    const r = HistoryQuerySchema.safeParse({});
    expect(r.success && r.data.limit).toBe(50);
    expect(HistoryQuerySchema.safeParse({ limit: '100' }).success).toBe(true);
    expect(HistoryQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(HistoryQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
  });
  it('rejects outcomes that are not an ended status', () => {
    expect(HistoryQuerySchema.safeParse({ outcome: 'printing' }).success).toBe(false);
  });
});

describe('StatsQuerySchema', () => {
  it('reports BAD_RANGE when from is not before to', () => {
    for (const q of [{ from: '2000', to: '1000' }, { from: '1000', to: '1000' }]) {
      const r = StatsQuerySchema.safeParse(q);
      expect(r.success).toBe(false);
      expect(messages(r)).toContain('The start of the range must be before its end');
    }
  });
  it('accepts a valid range and none at all', () => {
    const r = StatsQuerySchema.safeParse({ from: '1000', to: '2000', printerId: 'p1' });
    expect(r.success && r.data).toEqual({ from: 1000, to: 2000, printerId: 'p1' });
    expect(StatsQuerySchema.safeParse({}).success).toBe(true);
  });
});
