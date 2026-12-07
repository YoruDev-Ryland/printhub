import type { ReactNode } from 'react';

/**
 * A quiet, designed placeholder: a row of unfilled layer ticks (the app's progress motif)
 * above a title, one sentence and an optional action.
 */
export function EmptyState({
  eyebrow,
  title,
  children,
  action,
}: {
  eyebrow?: string;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className="empty">
      <div className="empty-ticks" aria-hidden="true" />
      {eyebrow && <p className="empty-eyebrow">{eyebrow}</p>}
      <h2 className="empty-title">{title}</h2>
      {children && <p className="empty-body">{children}</p>}
      {action && <div className="empty-action">{action}</div>}
    </section>
  );
}

/**
 * The page's heading and lede. `navTitle` marks a title the top bar's active tab already shows: it stays for screen
 * readers but is not drawn again.
 */
export function PageHead({ title, navTitle = false, children }: { title: ReactNode; navTitle?: boolean; children?: ReactNode }) {
  if (navTitle && !children) return <h1 className="sr-only">{title}</h1>;
  return (
    <div className="page-head">
      <div>
        <h1 className={navTitle ? 'sr-only' : 'page-title'}>{title}</h1>
        {children && <p className="page-lede">{children}</p>}
      </div>
    </div>
  );
}
