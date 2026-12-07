import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockApi, renderApp } from './helpers';

afterEach(() => vi.unstubAllGlobals());

const anonymous = {
  'GET /api/setup': () => ({ status: 200, body: { needed: false } }),
  'GET /api/me': () => ({ status: 401, body: { error: 'Not signed in' } }),
};

describe('router guards', () => {
  it('/setup redirects to /login when setup is not needed', async () => {
    mockApi(anonymous);
    const { router } = renderApp('/setup');
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(await screen.findByRole('heading', { name: /sign in/i })).toBeInTheDocument();
  });

  it('sends everyone to /setup while no admin exists', async () => {
    mockApi({
      'GET /api/setup': () => ({ status: 200, body: { needed: true } }),
      'GET /api/me': () => ({ status: 401, body: { error: 'Not signed in' } }),
    });
    const { router } = renderApp('/printers');
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/setup'));
    expect(await screen.findByRole('heading', { name: /set up printhub/i })).toBeInTheDocument();
  });

  it('unauthenticated users go to /login and come back to the page they wanted', async () => {
    let signedIn = false;
    mockApi({
      'GET /api/setup': () => ({ status: 200, body: { needed: false } }),
      'GET /api/me': () =>
        signedIn
          ? { status: 200, body: { id: 'u1', username: 'robin', isAdmin: false } }
          : { status: 401, body: { error: 'Not signed in' } },
      'POST /api/auth/login': () => {
        signedIn = true;
        return { status: 200, body: { id: 'u1', username: 'robin', isAdmin: false } };
      },
    });
    const { router } = renderApp('/history');
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Username'), 'robin');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/history'));
  });

  it('login shows the server error message', async () => {
    mockApi({
      ...anonymous,
      'POST /api/auth/login': () => ({ status: 401, body: { error: 'Invalid username or password' } }),
    });
    renderApp('/login');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Username'), 'robin');
    await user.type(screen.getByLabelText('Password'), 'wrong password');
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid username or password');
  });

  it('login shows the too-many-attempts message', async () => {
    const message = 'Too many failed sign-ins. Try again in 12 minutes';
    mockApi({
      ...anonymous,
      'POST /api/auth/login': () => ({ status: 429, body: { error: message } }),
    });
    const { router } = renderApp('/login');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Username'), 'robin');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(router.state.location.pathname).toBe('/login');
    expect(screen.getByRole('button', { name: /sign in/i })).toBeEnabled();
  });

  it('invite page explains an expired invite in plain words', async () => {
    mockApi({
      ...anonymous,
      'GET /api/invites/abc': () => ({ status: 410, body: { error: 'Invite is expired', reason: 'expired' } }),
    });
    renderApp('/invite/abc');
    expect(await screen.findByText(/this invite has expired/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Username')).not.toBeInTheDocument();
  });
});
