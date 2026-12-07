import { NavLink, Outlet } from 'react-router';
import { PageHead } from '../components/EmptyState';
import { useCurrentUser } from '../lib/session';
import { NotFound } from './NotFound';

/** /settings/*: site admins only. Everyone else gets the same not-found page as any unknown address. */
export function SettingsLayout() {
  const me = useCurrentUser();
  if (!me.isAdmin) return <NotFound />;
  const cls = ({ isActive }: { isActive: boolean }) => `ptab${isActive ? ' ptab-cur' : ''}`;
  return (
    <>
      <PageHead title="Settings">Connect printers, the PCs that run them, Discord, and filament prices.</PageHead>
      <nav className="ptabs settings-tabs" aria-label="Settings sections">
        <NavLink to="/settings/printers" className={cls}>
          Printers
        </NavLink>
        <NavLink to="/settings/agents" className={cls}>
          Agents
        </NavLink>
        <NavLink to="/settings/notifications" className={cls}>
          Notifications
        </NavLink>
        <NavLink to="/settings/costs" className={cls}>
          Costs
        </NavLink>
      </nav>
      <Outlet />
    </>
  );
}
