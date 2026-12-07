import { describe, expect, it } from 'vitest';
import { ApproveBodySchema, EnqueueBodySchema, isStateBlock } from '../src/index.js';

describe('isStateBlock', () => {
  it('treats not_ready and bed_not_clear as state blocks', () => {
    expect(isStateBlock('not_ready')).toBe(true);
    expect(isStateBlock('bed_not_clear')).toBe(true);
    expect(isStateBlock('format')).toBe(false);
  });
});

describe('EnqueueBodySchema', () => {
  const base = { fileId: 'f1', plate: 1, printerId: null };
  it('accepts a null printer and applies defaults', () => {
    const r = EnqueueBodySchema.parse(base);
    expect(r.printerId).toBeNull();
    expect(r.bedLeveling).toBe(true);
    expect(r.acceptWarnings).toBe(false);
  });
  it('rejects a missing printerId', () => {
    expect(EnqueueBodySchema.safeParse({ fileId: 'f1', plate: 1 }).success).toBe(false);
  });
  it('rejects unknown keys', () => {
    expect(EnqueueBodySchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
  });
});

describe('ApproveBodySchema', () => {
  it('accepts an empty body', () => {
    expect(ApproveBodySchema.parse({})).toEqual({ acceptWarnings: [] });
  });

  it('takes the warning texts the approver saw, within limits', () => {
    expect(ApproveBodySchema.parse({ acceptWarnings: ['a', 'b'] })).toEqual({ acceptWarnings: ['a', 'b'] });
    expect(ApproveBodySchema.safeParse({ acceptWarnings: true }).success).toBe(false);
    expect(ApproveBodySchema.safeParse({ acceptWarnings: Array.from({ length: 65 }, () => 'w') }).success).toBe(false);
    expect(ApproveBodySchema.safeParse({ acceptWarnings: ['x'.repeat(501)] }).success).toBe(false);
    expect(ApproveBodySchema.safeParse({ acceptWarnings: ['x'.repeat(500)] }).success).toBe(true);
  });
});
