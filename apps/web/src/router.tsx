import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Tooltip } from 'radix-ui';
import { Navigate, Outlet, useLocation, useSearchParams, type RouteObject } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import type { DataRouter } from 'react-router';
import type { ReactNode } from 'react';
import { AppShell } from './components/AppShell';
import { Logo } from './components/Logo';
import { FormError } from './components/Field';
import { ApiError } from './lib/api';
import { CurrentUserProvider, safeNext, useMeQuery, useSetupStatus } from './lib/session';
import { Login } from './pages/Login';
import { Setup } from './pages/Setup';
import { AcceptInvite } from './pages/AcceptInvite';
import { NotFound } from './pages/NotFound';
import { Printers } from './pages/Printers';
import { Wall } from './pages/Wall';
import { Files } from './pages/Files';
import { Queue } from './pages/Queue';
import { History } from './pages/History';
import { Stats } from './pages/Stats';
import { Maintenance } from './pages/Maintenance';
import { PrinterAccess } from './pages/PrinterAccess';
import { PrinterDetail } from './pages/PrinterDetail';
import { SettingsTab } from './pages/printer/SettingsTab';
import { Overview } from './pages/printer/Overview';
import { HistoryTab } from './pages/printer/HistoryTab';
import { TimelapsesTab } from './pages/printer/TimelapsesTab';
import { MaintenanceTab } from './pages/printer/MaintenanceTab';
import { ConsoleTab } from './pages/printer/ConsoleTab';
import { QueueTab } from './pages/printer/QueueTab';
import { AdminCosts } from './pages/AdminCosts';
import { AdminNotifications } from './pages/AdminNotifications';
import { Notifications } from './pages/Notifications';
import { People } from './pages/People';
import { SettingsLayout } from './pages/SettingsLayout';
import { AdminPrinters } from './pages/AdminPrinters';
import { AdminAgents } from './pages/AdminAgents';

/** Full-screen state while we find out who you are. */
function Boot() {
  return (
    <div className="boot" aria-busy="true" aria-label="Loading Printhub">
      <Logo size={22} className="boot-logo" />
    </div>
  );
}

function BootError({ error, retry }: { error: Error; retry: () => void }) {
  const offline = error instanceof ApiError && error.status === 0;
  return (
    <div className="boot">
      <div className="boot-error">
        <Logo size={22} />
        <h1 className="auth-title">{offline ? 'Can’t reach Printhub' : 'Something went wrong'}</h1>
        <FormError>{error.message}</FormError>
        <button type="button" className="btn btn-block" onClick={retry}>
          Try again
        </button>
      </div>
    </div>
  );
}

/** Wait for setup + session state; render `children(state)` once both are known. */
function WithSession({ children }: { children: (s: { setupNeeded: boolean; me: ReturnType<typeof useMeQuery>['data'] }) => ReactNode }) {
  const setup = useSetupStatus();
  const me = useMeQuery();
  if (setup.isError) return <BootError error={setup.error} retry={() => void setup.refetch()} />;
  if (me.isError) return <BootError error={me.error} retry={() => void me.refetch()} />;
  if (setup.isPending || me.isPending) return <Boot />;
  return <>{children({ setupNeeded: setup.data.needed, me: me.data })}</>;
}

/** `bare` leaves out the navigation and the page frame: the wall has the whole window. */
function RequireAuth({ bare = false }: { bare?: boolean }) {
  const location = useLocation();
  return (
    <WithSession>
      {({ setupNeeded, me }) => {
        if (setupNeeded) return <Navigate to="/setup" replace />;
        if (!me) {
          const next = location.pathname + location.search;
          const to = next === '/' || next === '/printers' ? '/login' : `/login?next=${encodeURIComponent(next)}`;
          return <Navigate to={to} replace />;
        }
        if (bare) {
          return (
            <CurrentUserProvider value={me}>
              <Outlet />
            </CurrentUserProvider>
          );
        }
        return <AppShell me={me} />;
      }}
    </WithSession>
  );
}

function SetupRoute() {
  return <WithSession>{({ setupNeeded }) => (setupNeeded ? <Setup /> : <Navigate to="/login" replace />)}</WithSession>;
}

function LoginRoute() {
  const [params] = useSearchParams();
  return (
    <WithSession>
      {({ setupNeeded, me }) => {
        if (setupNeeded) return <Navigate to="/setup" replace />;
        if (me) return <Navigate to={safeNext(params.get('next'))} replace />;
        return <Login />;
      }}
    </WithSession>
  );
}

export const routes: RouteObject[] = [
  { path: '/setup', element: <SetupRoute /> },
  { path: '/login', element: <LoginRoute /> },
  { path: '/invite/:token', element: <AcceptInvite /> },
  {
    path: '/wall',
    element: <RequireAuth bare />,
    children: [
      { index: true, element: <Wall /> },
      { path: ':boardId', element: <Wall /> },
      { path: ':boardId/edit', element: <Wall /> },
    ],
  },
  {
    path: '/',
    element: <RequireAuth />,
    children: [
      { index: true, element: <Navigate to="/printers" replace /> },
      { path: 'printers', element: <Printers /> },
      {
        path: 'printers/:id',
        element: <PrinterDetail />,
        children: [
          { index: true, element: <Overview /> },
          { path: 'queue', element: <QueueTab /> },
          { path: 'history', element: <HistoryTab /> },
          { path: 'timelapses', element: <TimelapsesTab /> },
          { path: 'maintenance', element: <MaintenanceTab /> },
          { path: 'console', element: <ConsoleTab /> },
          { path: 'access', element: <PrinterAccess /> },
          { path: 'settings', element: <SettingsTab /> },
        ],
      },
      { path: 'queue', element: <Queue /> },
      { path: 'files', element: <Files /> },
      { path: 'history', element: <History /> },
      { path: 'stats', element: <Stats /> },
      { path: 'maintenance', element: <Maintenance /> },
      { path: 'notifications', element: <Notifications /> },
      { path: 'people', element: <People /> },
      {
        path: 'settings',
        element: <SettingsLayout />,
        children: [
          { index: true, element: <Navigate to="/settings/printers" replace /> },
          { path: 'printers', element: <AdminPrinters /> },
          { path: 'agents', element: <AdminAgents /> },
          { path: 'notifications', element: <AdminNotifications /> },
          { path: 'costs', element: <AdminCosts /> },
          { path: '*', element: <NotFound /> },
        ],
      },
      { path: '*', element: <NotFound /> },
    ],
  },
];

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Retry flaky network/server errors, never 4xx: those are answers, not glitches.
        retry: (count, err) => count < 2 && (!(err instanceof ApiError) || err.status === 0 || err.status >= 500),
        staleTime: 30_000,
      },
    },
  });
}

export function AppProviders({ router, queryClient }: { router: DataRouter; queryClient: QueryClient }) {
  return (
    <QueryClientProvider client={queryClient}>
      <Tooltip.Provider delayDuration={300}>
        <RouterProvider router={router} />
      </Tooltip.Provider>
    </QueryClientProvider>
  );
}
