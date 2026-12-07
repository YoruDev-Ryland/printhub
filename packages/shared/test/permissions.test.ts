import { describe, expect, it } from 'vitest';
import { can, type Role } from '../src/index.js';

const m = (role: Role | null, estop = false) => ({ role, estop });

describe('permission matrix', () => {
  it.each([
    ['view', [false, true, true, true]],
    ['print', [false, false, true, true]],
    ['confirmBedClear', [false, false, true, true]],
    ['cancelOwnJob', [false, false, true, true]],
    ['cancelAnyJob', [false, false, false, true]],
    ['control', [false, false, false, true]],
    ['approveJobs', [false, false, false, true]],
    ['manage', [false, false, false, true]],
  ] as const)('%s', (perm, [none, viewer, operator, owner]) => {
    expect(can(m(null), perm)).toBe(none);
    expect(can(m('viewer'), perm)).toBe(viewer);
    expect(can(m('operator'), perm)).toBe(operator);
    expect(can(m('owner'), perm)).toBe(owner);
  });

  it('estop: owner always; others only with grant; no role never', () => {
    expect(can(m('owner'), 'estop')).toBe(true);
    expect(can(m('viewer'), 'estop')).toBe(false);
    expect(can(m('viewer', true), 'estop')).toBe(true);
    expect(can(m(null, true), 'estop')).toBe(false);
  });
});
