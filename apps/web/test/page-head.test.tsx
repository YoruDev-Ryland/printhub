import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PageHead } from '../src/components/EmptyState';

describe('PageHead', () => {
  it('draws the title when the top bar does not name the page', () => {
    render(<PageHead title="Settings">Connect printers.</PageHead>);
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toHaveClass('page-title');
  });

  it('keeps a title the active tab already shows for screen readers only, with its lede visible', () => {
    render(<PageHead title="History" navTitle>Every print on the printers you can see.</PageHead>);
    expect(screen.getByRole('heading', { level: 1, name: 'History' })).toHaveClass('sr-only');
    expect(screen.getByText('Every print on the printers you can see.')).toHaveClass('page-lede');
  });

  it('renders only the hidden heading when there is no lede', () => {
    const { container } = render(<PageHead title="Printers" navTitle />);
    expect(screen.getByRole('heading', { level: 1, name: 'Printers' })).toHaveClass('sr-only');
    expect(container.querySelector('.page-head')).toBeNull();
  });
});
