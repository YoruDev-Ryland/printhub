import { describe, expect, it } from 'vitest';
import { timelapseView, wantsTimelapse } from '../src/timelapse/policy.js';

const camera = { cameras: [{ id: 'main', label: 'Camera' }] };

describe('wantsTimelapse', () => {
  it('needs the printer setting and a camera', () => {
    expect(wantsTimelapse({ timelapse: true }, camera)).toBe(true);
    expect(wantsTimelapse({ timelapse: false }, camera)).toBe(false);
    expect(wantsTimelapse({ timelapse: true }, { cameras: [] })).toBe(false);
  });

  it('only an explicit false opts a print out', () => {
    expect(wantsTimelapse({ timelapse: true }, camera, true)).toBe(true);
    expect(wantsTimelapse({ timelapse: true }, camera, undefined)).toBe(true);
    expect(wantsTimelapse({ timelapse: true }, camera, false)).toBe(false);
    expect(wantsTimelapse({ timelapse: false }, camera, true)).toBe(false);
  });
});

describe('timelapseView', () => {
  const row = { timelapseStatus: 'ready' as const, timelapseFrames: 42, timelapseBytes: 1000, userId: 'u1' };
  const owner = { role: 'owner' as const, estop: false };
  const operator = { role: 'operator' as const, estop: false };

  it('is null when the job has no timelapse', () => {
    expect(timelapseView({ ...row, timelapseStatus: null }, 'u1', owner)).toBeNull();
  });

  it('lets the printer owner and the job\'s user delete, nobody else', () => {
    expect(timelapseView(row, 'u9', owner)).toEqual({ status: 'ready', frames: 42, bytes: 1000, canDelete: true });
    expect(timelapseView(row, 'u1', operator)!.canDelete).toBe(true);
    expect(timelapseView(row, 'u9', operator)!.canDelete).toBe(false);
    expect(timelapseView(row, null, null)!.canDelete).toBe(false);
  });
});
