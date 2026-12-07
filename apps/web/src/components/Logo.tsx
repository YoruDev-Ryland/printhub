/**
 * The Printhub wordmark: "Print" in the current text colour, "hub" in black on an orange
 * rounded box. Kept in this one component so the mark can be swapped in one place.
 * Colours are inline (not tokens): the mark is identical in both themes.
 */
export const LOGO_HUB_BG = '#ff9000';
export const LOGO_HUB_INK = '#000';

export function Logo({ size = 18, className }: { size?: number; className?: string }) {
  return (
    <span
      className={className ? `logo ${className}` : 'logo'}
      role="img"
      aria-label="Printhub"
      style={{ fontSize: size }}
    >
      Print
      <b style={{ background: LOGO_HUB_BG, color: LOGO_HUB_INK }}>hub</b>
    </span>
  );
}
