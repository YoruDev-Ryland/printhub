import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useLocation, useMatch, useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Me } from '@printhub/shared';
import { endpoints } from '../lib/api';
import { sortPrinters, stateOf, wholePct } from '../lib/fleet';
import { useLiveSnapshots } from '../lib/live';
import { initials } from '../lib/people';
import { CurrentUserProvider, queryKeys } from '../lib/session';
import { StartPrintProvider } from '../lib/start-print';
import { UploadsProvider, useUploads } from '../lib/uploads';
import { useCanUpload } from '../lib/files';
import { maintenanceBadgeCount, useMaintenanceLive } from '../lib/maintenance';
import { needsMyApproval, queueBadgeCount, useQueueLive } from '../lib/queue';
import { useTheme } from '../theme/theme';
import { Logo } from './Logo';
import { Search } from './Search';
import { UploadButton } from './UploadButton';
import { UploadTray } from './Uploads';
import { UploadIcon } from './Icons';

/** The sections in the bar. The queue is not one of them: each printer's page has its own. */
export const TABS = [
  { to: '/printers', label: 'Printers', blurb: 'Every printer, live.' },
  { to: '/files', label: 'Files', blurb: 'Everything uploaded, ready to print.' },
  { to: '/history', label: 'History', blurb: 'What was printed, by whom.' },
  { to: '/stats', label: 'Stats', blurb: 'Hours, filament and cost.' },
  { to: '/maintenance', label: 'Maintenance', blurb: 'What your printers need.' },
] as const;

type PanelKey = 'printers' | 'account' | 'all';
/** How long the pointer may be off the bar before an open menu closes, so a diagonal move does not lose it. */
const CLOSE_DELAY_MS = 140;
/** Printers listed in the bar's menu; the rest are a click away on the Printers page. */
const MENU_PRINTERS = 6;
const two = (n: number) => String(n).padStart(2, '0');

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

/** The Printers menu: each printer with what it is doing, what is waiting on you, and the fleet at a glance. */
function PrintersPanel({ me, needYou }: { me: Me; needYou: number }) {
  const summaries = useQuery({ queryKey: queryKeys.printers, queryFn: endpoints.printers });
  const { snapshots } = useLiveSnapshots();
  const { queue } = useQueueLive();
  const rows = sortPrinters((summaries.data ?? []).map((p) => ({ ...p, snapshot: snapshots.get(p.id) ?? null })));
  const count = (state: string) => rows.filter((r) => r.snapshot?.state === state).length;
  const fleet = [
    [count('printing'), 'printing'],
    [count('paused') + count('error'), 'stopped'],
    [count('idle') + count('finished'), 'ready'],
    [count('offline'), 'offline'],
  ].filter(([n]) => (n as number) > 0);
  const approvals = (queue.data ?? []).filter(needsMyApproval).length;
  const waiting = (queue.data ?? []).filter((e) => e.status === 'queued').length;
  const beds = rows.filter((r) => r.snapshot && r.snapshot.state !== 'offline' && !r.snapshot.bedClear && r.snapshot.state !== 'printing' && r.snapshot.state !== 'paused');

  return (
    <>
      <div className="nc-big">
        <h4>Printers</h4>
        {rows.length === 0 && <p className="nc-note">{summaries.isPending ? 'Loading…' : 'No printers yet.'}</p>}
        {rows.slice(0, MENU_PRINTERS).map((r, i) => {
          const state = stateOf(r.snapshot);
          const job = r.snapshot?.job;
          return (
            <Link key={r.id} to={`/printers/${r.id}`}>
              <i className="num">{two(i + 1)}</i>
              <b>{r.name}</b>
              <span>
                <em className={`nc-dot nc-dot-${state.tone}`} aria-hidden="true" />
                {state.label}
                {job && r.snapshot?.state === 'printing' ? ` · ${wholePct(job.progressPct)}% · ${job.fileName}` : ''}
              </span>
            </Link>
          );
        })}
        {rows.length > MENU_PRINTERS && (
          <Link to="/printers" className="nc-more">
            All {rows.length} printers
          </Link>
        )}
      </div>
      <div className="nc-small">
        <h4>Needs you</h4>
        {needYou === 0 && beds.length === 0 && <p>Nothing is waiting on you.</p>}
        {approvals > 0 && (
          <Link to="/queue">
            {approvals} {approvals === 1 ? 'print' : 'prints'} to approve
          </Link>
        )}
        {needYou > approvals && <Link to="/queue">{needYou - approvals} of your prints got stuck</Link>}
        {beds.slice(0, 3).map((r) => (
          <Link key={r.id} to={`/printers/${r.id}`}>
            Clear the bed on {r.name}
          </Link>
        ))}
        <h4 className="nc-h4-gap">Queue</h4>
        <Link to="/queue">{waiting === 0 ? 'Nothing waiting' : `${waiting} waiting across all printers`}</Link>
      </div>
      <div className="nc-small">
        <h4>Fleet</h4>
        <p className="num">{fleet.length > 0 ? fleet.map(([n, word]) => `${n} ${word}`).join(' · ') : 'No printers connected.'}</p>
        <Link to="/printers">All printers</Link>
        {me.isAdmin && <Link to="/settings/printers">Add or set up a printer</Link>}
      </div>
    </>
  );
}

/** The account menu: who is signed in, where their settings live, the theme, and the way out. */
function AccountPanel({ me, onLogOut }: { me: Me; onLogOut: () => void }) {
  const { theme, setTheme } = useTheme();
  return (
    <>
      <div className="nc-big">
        <h4>Signed in</h4>
        <p className="nc-who">{me.username}</p>
        <p className="nc-note">{me.isAdmin ? 'Site admin' : 'Member'}</p>
      </div>
      <div className="nc-small">
        <h4>Account</h4>
        <Link to="/notifications">Notifications</Link>
        {me.isAdmin && <Link to="/people">People &amp; access</Link>}
        {me.isAdmin && <Link to="/settings/printers">Settings</Link>}
      </div>
      <div className="nc-small">
        <h4>Theme</h4>
        <div className="nc-theme" role="group" aria-label="Theme">
          {(['dark', 'light'] as const).map((t) => (
            <button key={t} type="button" aria-pressed={theme === t} onClick={() => setTheme(t)}>
              {t === 'dark' ? 'Dark' : 'Light'}
            </button>
          ))}
        </div>
        <button type="button" className="nc-out" onClick={onLogOut}>
          Log out
        </button>
      </div>
    </>
  );
}

export function AppShell({ me }: { me: Me }) {
  const { queue } = useQueueLive();
  const maintenance = useMaintenanceLive();
  /** What a tab's badge counts and how a screen reader says it; no badge at 0. */
  const badges: Partial<Record<(typeof TABS)[number]['to'], { count: number; label: string }>> = {
    '/maintenance': { count: maintenance.data ? maintenanceBadgeCount(maintenance.data) : 0, label: 'due' },
  };
  const needYou = queue.data ? queueBadgeCount(queue.data, me.id) : 0;
  badges['/printers'] = { count: needYou, label: 'need you' };

  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState<PanelKey | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const canHover = () => typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  const show = useCallback((key: PanelKey) => {
    clearTimeout(timer.current);
    setOpen(key);
  }, []);
  const hide = useCallback((now = false) => {
    clearTimeout(timer.current);
    if (now) setOpen(null);
    else timer.current = setTimeout(() => setOpen(null), CLOSE_DELAY_MS);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  // Going anywhere closes the menu.
  useEffect(() => hide(true), [location.pathname, hide]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const trigger = nav.current?.querySelector<HTMLElement>(`[data-panel="${open}"]`);
      hide(true);
      trigger?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, hide]);

  // The card grows to the open menu's height, and follows it when its content changes (printers arriving, a resize).
  useLayoutEffect(() => {
    const box = panel.current;
    const content = inner.current;
    if (!box) return;
    const fit = () => (box.style.height = open && content ? `${content.scrollHeight}px` : '0');
    fit();
    if (!open || !content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(fit);
    ro.observe(content);
    return () => ro.disconnect();
  }, [open]);

  async function logOut() {
    try {
      await endpoints.logout();
    } finally {
      queryClient.setQueryData(queryKeys.me, null);
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' && q.queryKey[0] !== 'setup' });
      navigate('/login', { replace: true });
    }
  }

  const tabLabel = (t: (typeof TABS)[number]): { name: string | undefined; badge: ReactNode } => {
    const badge = badges[t.to];
    const count = badge?.count ?? 0;
    return {
      name: count > 0 ? `${t.label}, ${count} ${badge!.label}` : undefined,
      badge: count > 0 && (
        <span className="tab-badge num" aria-hidden="true">
          {count}
        </span>
      ),
    };
  };

  return (
    <CurrentUserProvider value={me}>
      <StartPrintProvider>
        <UploadsProvider>
          <div className="shell">
            <a className="skip-link" href="#main">
              Skip to content
            </a>
            <header
              ref={nav}
              className={`nc${open ? ' is-open' : ''}${scrolled ? ' is-scrolled' : ''}`}
              data-open={open ?? undefined}
              onMouseEnter={() => clearTimeout(timer.current)}
              onMouseLeave={() => canHover() && open !== 'all' && hide()}
            >
              <div className="nc-card">
                <div className="nc-bar">
                  <Link to="/printers" className="nc-logo" aria-label="Printhub home" onMouseEnter={() => open && canHover() && hide()}>
                    <Logo />
                  </Link>
                  <nav className="nc-links" aria-label="Main">
                    {TABS.map((t) => {
                      const { name, badge } = tabLabel(t);
                      const menu = t.to === '/printers';
                      return (
                        <NavLink
                          key={t.to}
                          to={t.to}
                          className="nc-link"
                          aria-label={name}
                          data-panel={menu ? 'printers' : undefined}
                          onMouseEnter={() => canHover() && (menu ? show('printers') : open && hide())}
                        >
                          {t.label}
                          {badge}
                        </NavLink>
                      );
                    })}
                  </nav>
                  <div className="nc-right">
                    <Search />
                    <UploadAndPrint />
                    <button
                      type="button"
                      className="nc-user"
                      data-panel="account"
                      aria-label={`Account menu for ${me.username}`}
                      aria-expanded={open === 'account'}
                      aria-controls="nc-panel"
                      onMouseEnter={() => canHover() && show('account')}
                      onClick={() => (open === 'account' && !canHover() ? hide(true) : show('account'))}
                    >
                      <span className="avatar" aria-hidden="true">
                        {initials(me.username)}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="nc-burger"
                      data-panel="all"
                      aria-expanded={open === 'all'}
                      aria-controls="nc-panel"
                      onClick={() => (open === 'all' ? hide(true) : show('all'))}
                    >
                      {open === 'all' ? 'Close' : 'Menu'}
                    </button>
                  </div>
                </div>
                <div className="nc-panel" id="nc-panel" ref={panel}>
                  {open && (
                    <div className="nc-panel-in" ref={inner} role="group" aria-label={open === 'printers' ? 'Printers menu' : open === 'account' ? 'Account' : 'Menu'}>
                      {open === 'printers' && <PrintersPanel me={me} needYou={needYou} />}
                      {open === 'account' && <AccountPanel me={me} onLogOut={() => void logOut()} />}
                      {open === 'all' && (
                        <>
                          <nav className="nc-big" aria-label="Sections">
                            <h4>Printhub</h4>
                            {TABS.map((t, i) => {
                              const { name, badge } = tabLabel(t);
                              return (
                                <NavLink key={t.to} to={t.to} aria-label={name}>
                                  <i className="num">{two(i + 1)}</i>
                                  <b>
                                    {t.label}
                                    {badge}
                                  </b>
                                  <span>{t.blurb}</span>
                                </NavLink>
                              );
                            })}
                          </nav>
                          <AccountPanel me={me} onLogOut={() => void logOut()} />
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </header>
            <div className={`nc-veil${open ? ' is-on' : ''}`} aria-hidden="true" onClick={() => hide(true)} />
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
