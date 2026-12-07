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

export function PageHead({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1 className="page-title">{title}</h1>
        {children && <p className="page-lede">{children}</p>}
      </div>
    </div>
  );
}
