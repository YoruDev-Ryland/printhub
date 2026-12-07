import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LayerBar } from '../src/components/LayerBar';
import { FilamentSwatches } from '../src/components/FilamentSwatches';
import { formatFinishTime, formatRemaining } from '../src/lib/fleet';
import { snapshot } from './fixtures';

describe('LayerBar', () => {
  it('exposes the progress as a progressbar', () => {
    render(<LayerBar pct={62} />);
    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '62');
    expect(bar).toHaveAttribute('aria-valuemin', '0');
    expect(bar).toHaveAttribute('aria-valuemax', '100');
  });

  it('clamps to 0..100', () => {
    const { rerender } = render(<LayerBar pct={140} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
    rerender(<LayerBar pct={-5} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  });
});

describe('FilamentSwatches', () => {
  it('describes every slot and marks the active one', () => {
    render(<FilamentSwatches slots={snapshot('p').slots} />);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAccessibleName(/PLA.*AMS 1 slot 1.*in use/);
    expect(items[1]).toHaveAccessibleName(/PETG.*AMS 1 slot 2/);
    expect(items[1]).not.toHaveAccessibleName(/in use/);
  });
});

describe('time formatting', () => {
  it('formats time left', () => {
    expect(formatRemaining(6480)).toBe('1h 48m');
    expect(formatRemaining(720)).toBe('12m');
    expect(formatRemaining(3600)).toBe('1h 0m');
    expect(formatRemaining(20)).toBe('<1m');
    expect(formatRemaining(null)).toBe('—');
  });

  it('formats the local finish time with a tilde', () => {
    const now = new Date(2026, 11, 4, 12, 44);
    // locale-formatted (14:32 or 2:32 PM), always prefixed with ~
    expect(formatFinishTime(6480, now)).toMatch(/^~(14|0?2):32/);
    expect(formatFinishTime(null, now)).toBe('');
  });
});
