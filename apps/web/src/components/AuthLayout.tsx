import type { ReactNode } from 'react';
import { Logo } from './Logo';

export function AuthLayout({
  title,
  lede,
  children,
  footer,
}: {
  title: string;
  lede?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="auth">
      <main className="auth-col">
        <div className="auth-logo">
          <Logo size={22} />
        </div>
        <div className="auth-card">
          <h1 className="auth-title">{title}</h1>
          {lede && <p className="auth-lede">{lede}</p>}
          {children}
        </div>
        {footer && <div className="auth-foot">{footer}</div>}
      </main>
    </div>
  );
}
