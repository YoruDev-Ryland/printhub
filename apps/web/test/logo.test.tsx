import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LOGO_HUB_BG, Logo } from '../src/components/Logo';

describe('Logo', () => {
  it('renders "Print" plus a <b>hub</b> on the #ff9000 box', () => {
    const { container } = render(<Logo />);
    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveTextContent('Printhub');
    expect(root.textContent?.startsWith('Print')).toBe(true);
    const hub = root.querySelector('b');
    expect(hub).not.toBeNull();
    expect(hub).toHaveTextContent(/^hub$/);
    expect(LOGO_HUB_BG).toBe('#ff9000');
    // jsdom normalises colours to rgb()
    expect(getComputedStyle(hub!).backgroundColor).toBe('rgb(255, 144, 0)');
    expect(getComputedStyle(hub!).color).toBe('rgb(0, 0, 0)');
  });

  it('has an accessible name', () => {
    render(<Logo />);
    expect(screen.getByLabelText('Printhub')).toBeInTheDocument();
  });
});
