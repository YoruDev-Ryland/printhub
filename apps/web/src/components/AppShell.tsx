import type { ReactNode } from 'react';
import { DropdownMenu, Tooltip } from 'radix-ui';
import { Link, NavLink, Outlet, useLocation, useMatch, useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import type { Me } from '@printhub/shared';
import { endpoints } from '../lib/api';
import { initials } from '../lib/people';
import { CurrentUserProvider, queryKeys } from '../lib/session';
import { StartPrintProvider } from '../lib/start-print';
import { UploadsProvider, useUploads } from '../lib/uploads';
import { useCanUpload } from '../lib/files';
import { maintenanceBadgeCount, useMaintenanceLive } from '../lib/maintenance';
import { queueBadgeCount, useQueueLive } from '../lib/queue';
import { useTheme, type Theme } from '../theme/theme';
import { Logo } from './Logo';
import { UploadButton } from './UploadButton';
import { UploadTray } from './Uploads';
import { BellIcon, CheckIcon, ChevronDownIcon, SettingsIcon, LogOutIcon, PeopleIcon, SearchIcon, UploadIcon } from './Icons';

export const TABS = [
  { to: '/printers', label: 'Printers' },
  { to: '/queue', label: 'Queue' },
  { to: '/files', label: 'Files' },
  { to: '/history', label: 'History' },
  { to: '/stats', label: 'Stats' },
  { to: '/maintenance', label: 'Maintenance' },
] as const;

/** A small hint for things that exist in the design but are not built yet. */
export function ComingSoonTip({ children, label = 'Coming soon' }: { children: ReactNode; label?: string }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="tooltip" side="bottom" sideOffset={6}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function CompactTabs() {
  const { pathname } = useLocation();
  const current = TABS.find((t) => pathname === t.to || pathname.startsWith(`${t.to}/`));
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger className="tabs-compact" aria-label="Sections">
        <span>{current?.label ?? 'Menu'}</span>
        <ChevronDownIcon size={14} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu" align="start" sideOffset={8}>
          {TABS.map((t) => (
            <DropdownMenu.Item key={t.to} asChild className="menu-item">
              <Link to={t.to} aria-current={current?.to === t.to ? 'page' : undefined}>
                {t.label}
                {current?.to === t.to && <CheckIcon className="menu-item-end" />}
              </Link>
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** Pick a sliced file, upload it, then start printing it. On a printer's page that printer is preselected. */
function UploadAndPrint() {
  const { start } = useUploads();
  const printerId = useMatch('/printers/:id/*')?.params.id;
  // Someone who can't print anywhere has nothing to upload for.
  if (!useCanUpload()) return null;
  return (
    <UploadButton
      label="Upload & print"
      ariaLabel="Upload & print"
      className="btn btn-primary upload-btn"
      onFiles={(files) => start(files.slice(0, 1), { printerId })}
    >
      <UploadIcon />
      <span className="upload-label">Upload &amp; print</span>
    </UploadButton>
  );
}

function AccountMenu({ me }: { me: Me }) {
  const { theme, setTheme } = useTheme();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  async function logOut() {
    try {
      await endpoints.logout();
    } finally {
      queryClient.setQueryData(queryKeys.me, null);
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' && q.queryKey[0] !== 'setup' });
      navigate('/login', { replace: true });
    }
  }

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger className="avatar-btn" aria-label={`Account menu for ${me.username}`}>
        <span className="avatar" aria-hidden="true">
          {initials(me.username)}
        </span>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu menu-account" align="end" sideOffset={8}>
          <div className="menu-head">
            <span className="avatar avatar-lg" aria-hidden="true">
              {initials(me.username)}
            </span>
            <div>
              <div className="menu-head-name">{me.username}</div>
              <div className="menu-head-role">{me.isAdmin ? 'Site admin' : 'Member'}</div>
            </div>
          </div>
          <DropdownMenu.Separator className="menu-sep" />
          <DropdownMenu.Item asChild className="menu-item">
            <Link to="/notifications">
              <BellIcon />
              Notifications
            </Link>
          </DropdownMenu.Item>
          {me.isAdmin && (
            <DropdownMenu.Item asChild className="menu-item">
              <Link to="/people">
                <PeopleIcon />
                People &amp; access
              </Link>
            </DropdownMenu.Item>
          )}
          {me.isAdmin && (
            <DropdownMenu.Item asChild className="menu-item">
              <Link to="/settings/printers">
                <SettingsIcon />
                Settings
              </Link>
            </DropdownMenu.Item>
          )}
          <DropdownMenu.Label className="menu-label">Theme</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={theme} onValueChange={(v) => setTheme(v as Theme)}>
            {(['dark', 'light'] as const).map((t) => (
              <DropdownMenu.RadioItem
                key={t}
                value={t}
                className="menu-item"
                onSelect={(e) => e.preventDefault()}
              >
                <span className={`theme-chip theme-chip-${t}`} aria-hidden="true" />
                {t === 'dark' ? 'Dark' : 'Light'}
                <DropdownMenu.ItemIndicator className="menu-item-end">
                  <CheckIcon />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="menu-sep" />
          <DropdownMenu.Item className="menu-item" onSelect={() => void logOut()}>
            <LogOutIcon />
            Log out
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function AppShell({ me }: { me: Me }) {
  const { queue } = useQueueLive();
  const maintenance = useMaintenanceLive();
  /** What a tab's badge counts and how a screen reader says it; no badge at 0. */
  const badges: Partial<Record<(typeof TABS)[number]['to'], { count: number; label: string }>> = {
    '/queue': { count: queue.data ? queueBadgeCount(queue.data, me.id) : 0, label: 'need you' },
    '/maintenance': { count: maintenance.data ? maintenanceBadgeCount(maintenance.data) : 0, label: 'due' },
  };
  return (
    <CurrentUserProvider value={me}>
      <StartPrintProvider>
        <UploadsProvider>
          <div className="shell">
            <a className="skip-link" href="#main">
              Skip to content
            </a>
            <header className="topbar">
              <Link to="/printers" className="topbar-brand" aria-label="Printhub home">
                <Logo />
              </Link>
              <nav className="tabs" aria-label="Main">
                {TABS.map((t) => {
                  const badge = badges[t.to];
                  const count = badge?.count ?? 0;
                  return (
                    <NavLink key={t.to} to={t.to} className="tab" aria-label={count > 0 ? `${t.label}, ${count} ${badge!.label}` : undefined}>
                      {t.label}
                      {count > 0 && (
                        <span className="tab-badge num" aria-hidden="true">
                          {count}
                        </span>
                      )}
                    </NavLink>
                  );
                })}
              </nav>
              <CompactTabs />
              <div className="topbar-end">
                <ComingSoonTip label="Search is coming soon">
                  <button type="button" className="search" aria-disabled="true" aria-label="Search (coming soon)">
                    <SearchIcon className="search-icon" />
                    <span className="search-text">Search files, jobs, printers…</span>
                    <kbd>⌘K</kbd>
                  </button>
                </ComingSoonTip>
                <UploadAndPrint />
                <AccountMenu me={me} />
              </div>
            </header>
            <main id="main" className="page" tabIndex={-1}>
              <Outlet />
            </main>
            <UploadTray />
          </div>
        </UploadsProvider>
      </StartPrintProvider>
    </CurrentUserProvider>
  );
}
