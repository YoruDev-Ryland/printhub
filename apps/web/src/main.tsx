import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter } from 'react-router';
import { initTheme } from './theme/theme';
import { AppProviders, createQueryClient, routes } from './router';
import './theme/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/auth.css';
import './styles/printers.css';
import './styles/admin.css';
import './styles/printer-detail.css';
import './styles/settings.css';
import './styles/notifications.css';
import './styles/files.css';
import './styles/queue.css';
import './styles/history.css';
import './styles/stats.css';
import './styles/start-print.css';
import './styles/timelapses.css';
import './styles/maintenance.css';
import './styles/wall.css';

initTheme();

const router = createBrowserRouter(routes);
const queryClient = createQueryClient();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppProviders router={router} queryClient={queryClient} />
  </StrictMode>,
);
