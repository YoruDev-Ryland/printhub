import { describe, expect, it } from 'vitest';
import { printerFileName } from '../src/print-name.js';

const JOB = 'a1b2c3d4-0000-4000-8000-000000000000';

describe('printerFileName', () => {
  it('sanitises punctuation and keeps the double extension', () => {
    expect(printerFileName('Benchy (final) v2.gcode.3mf', JOB, 'gcode.3mf')).toBe('Benchy_final_v2-a1b2c3d4.gcode.3mf');
  });
  it('transliterates accents and replaces other characters', () => {
    expect(printerFileName('Ünïcødé 🙂 part.gcode', JOB, 'gcode')).toBe('Unicode_part-a1b2c3d4.gcode');
  });
  it('caps the total length at 100 and keeps the suffix', () => {
    const name = printerFileName('x'.repeat(300) + '.gcode.3mf', JOB, 'gcode.3mf');
    expect(name).toHaveLength(100);
    expect(name.endsWith('-a1b2c3d4.gcode.3mf')).toBe(true);
  });
  it('uses "print" for an empty base', () => {
    expect(printerFileName('.gcode', JOB, 'gcode')).toBe('print-a1b2c3d4.gcode');
  });
});

describe('printerFileName never yields a hidden, traversing or unsafe name', () => {
  it.each([
    ['.', 'print-a1b2c3d4.gcode'],
    ['..', 'print-a1b2c3d4.gcode'],
    ['.gcode', 'print-a1b2c3d4.gcode'],
    ['../x', 'x-a1b2c3d4.gcode'],
    ['../.x', 'x-a1b2c3d4.gcode'],
    ['/.hidden.gcode', 'hidden-a1b2c3d4.gcode'],
    ['a..b.gcode', 'a.b-a1b2c3d4.gcode'],
  ])('%s → %s', (input, expected) => {
    expect(printerFileName(input, JOB, 'gcode')).toBe(expected);
  });

  it('keeps a long Unicode name safe ASCII and within 100 characters', () => {
    const name = printerFileName(`${'Ünïcødé ✓ 日本語 '.repeat(20)}.gcode.3mf`, JOB, 'gcode.3mf');
    expect(name.length).toBeLessThanOrEqual(100);
    expect(name.startsWith('Unicode_')).toBe(true);
    expect(name.endsWith('-a1b2c3d4.gcode.3mf')).toBe(true);
  });

  it.each(['.', '..', '.gcode', '../x', '../.x', '/.hidden.gcode', 'a..b.gcode', '._.x', '_.._.y', '日本語.gcode', `${'é'.repeat(200)}.gcode`])(
    '%s: no leading dot, no "..", safe ASCII',
    (input) => {
      const name = printerFileName(input, JOB, 'gcode');
      expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
      expect(name).not.toContain('..');
      expect(name.length).toBeLessThanOrEqual(100);
    },
  );
});
