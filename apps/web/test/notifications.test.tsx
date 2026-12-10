import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MyNotificationsView } from '@printhub/shared';
import { mockApi, renderApp, signedIn, type ApiMock } from './helpers';

afterEach(() => vi.unstubAllGlobals());

const defaults: MyNotificationsView = {
  prefs: { finished: 'mine', failed: 'mine', attention: 'mine', bed: 'mine', approval: 'owned', maintenance: 'owned' },
  ntfy: null,
  linksEnabled: true,
};
const configured: MyNotificationsView = {
  ...defaults,
  ntfy: { server: 'https://ntfy.example.org', topic: 'printhub-abc', hasToken: true, enabled: true },
};

function renderPage(view: MyNotificationsView, extra: ApiMock = {}) {
  const api = mockApi({
    ...signedIn(false),
    'GET /api/me/notifications': () => ({ status: 200, body: view }),
    ...extra,
  });
  return { ...api, ...renderApp('/notifications') };
}

describe('Notifications page', () => {
  it('renders the defaults', async () => {
    renderPage(defaults);
    await screen.findByRole('heading', { name: 'Notifications' });
    expect(screen.getByText('Choose what Printhub tells you about, and where.')).toBeInTheDocument();
    expect(await screen.findByLabelText('Server')).toHaveValue('https://ntfy.sh');
    expect(screen.getByLabelText('Topic')).toHaveValue('');
    expect(screen.getByLabelText('A print finishes')).toHaveValue('mine');
    expect(screen.getByLabelText('A print waits for my approval')).toHaveValue('owned');
    expect(screen.getByLabelText('Maintenance due')).toHaveValue('owned');
    expect(screen.getByText(/These apply once ntfy is set up/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send a test' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
  });

  it('saves a changed scope immediately', async () => {
    const { calls } = renderPage(defaults, { 'PUT /api/me/notifications/prefs': () => ({ status: 204 }) });
    const select = await screen.findByLabelText('A print finishes');
    await userEvent.selectOptions(select, 'Everything I can see');
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT' && c.path === '/api/me/notifications/prefs')?.body).toEqual({ finished: 'all' }));
  });

  it('reverts a row and shows the error when saving fails', async () => {
    renderPage(defaults, { 'PUT /api/me/notifications/prefs': () => ({ status: 400, body: { error: 'Nope' } }) });
    const select = await screen.findByLabelText('A print finishes');
    await userEvent.selectOptions(select, 'Off');
    expect(await screen.findByText('Nope')).toBeInTheDocument();
    expect(select).toHaveValue('mine');
  });

  it('offers only Off and On for approval and maintenance', async () => {
    renderPage(defaults);
    for (const label of ['A print waits for my approval', 'Maintenance due']) {
      const select = await screen.findByLabelText(label);
      expect(
        within(select)
          .getAllByRole('option')
          .map((o) => o.textContent),
      ).toEqual(['Off', 'On']);
    }
  });

  it('saves ntfy and omits the token when one is stored and the field is empty', async () => {
    const { calls } = renderPage(configured, { 'PUT /api/me/notifications/ntfy': () => ({ status: 204 }) });
    const topic = await screen.findByLabelText('Topic');
    expect(screen.getByLabelText('Access token')).toHaveAttribute('placeholder', 'Saved — leave empty to keep');
    await userEvent.clear(topic);
    await userEvent.type(topic, 'printhub-new');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.path === '/api/me/notifications/ntfy')).toBe(true));
    const body = calls.find((c) => c.path === '/api/me/notifications/ntfy')?.body;
    expect(body).toEqual({ server: 'https://ntfy.example.org', topic: 'printhub-new', enabled: true });
    expect(body).not.toHaveProperty('token');
  });

  it('says Saved. after the first save, once the stored values come back', async () => {
    let stored: MyNotificationsView = defaults;
    renderPage(defaults, {
      'GET /api/me/notifications': () => ({ status: 200, body: stored }),
      'PUT /api/me/notifications/ntfy': () => {
        stored = { ...defaults, ntfy: { server: 'https://ntfy.sh', topic: 'my-topic', hasToken: false, enabled: true } };
        return { status: 204 };
      },
    });
    await userEvent.type(await screen.findByLabelText('Topic'), 'my-topic');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
  });

  it('sends a typed token', async () => {
    const { calls } = renderPage(defaults, { 'PUT /api/me/notifications/ntfy': () => ({ status: 204 }) });
    await userEvent.type(await screen.findByLabelText('Topic'), 'mytopic');
    await userEvent.type(screen.getByLabelText('Access token'), 'tk_secret');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      server: 'https://ntfy.sh',
      topic: 'mytopic',
      token: 'tk_secret',
      enabled: true,
    });
  });

  it('"Make one up" fills a hard-to-guess topic', async () => {
    renderPage(defaults);
    await userEvent.click(await screen.findByRole('button', { name: 'Make one up' }));
    expect((screen.getByLabelText('Topic') as HTMLInputElement).value).toMatch(/^printhub-[a-z2-7]{16}$/);
  });

  it('the test button shows success and the server error', async () => {
    let answer: { status: number; body?: unknown } = { status: 204 };
    renderPage(configured, { 'POST /api/me/notifications/test': () => answer });
    const button = await screen.findByRole('button', { name: 'Send a test' });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    expect(await screen.findByText('Sent. Check your phone.')).toBeInTheDocument();
    answer = { status: 502, body: { error: "Couldn't deliver the test: the server answered 500" } };
    await userEvent.click(button);
    expect(await screen.findByText("Couldn't deliver the test: the server answered 500")).toBeInTheDocument();
    expect(screen.queryByText('Sent. Check your phone.')).not.toBeInTheDocument();
  });

  it('shows only the latest action’s error', async () => {
    renderPage(configured, {
      'PUT /api/me/notifications/ntfy': () => ({ status: 400, body: { error: 'Topics use letters' } }),
      'POST /api/me/notifications/test': () => ({ status: 409, body: { error: 'Set up ntfy first' } }),
    });
    const topic = await screen.findByLabelText('Topic');
    await userEvent.clear(topic);
    await userEvent.type(topic, 'bad topic');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Topics use letters')).toBeInTheDocument();
    await userEvent.clear(topic);
    await userEvent.type(topic, 'printhub-abc');
    await userEvent.click(screen.getByRole('button', { name: 'Send a test' }));
    expect(await screen.findByText('Set up ntfy first')).toBeInTheDocument();
    expect(screen.queryByText('Topics use letters')).not.toBeInTheDocument();
  });

  it('removes ntfy after confirming', async () => {
    const { calls } = renderPage(configured, { 'DELETE /api/me/notifications/ntfy': () => ({ status: 204 }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Remove ntfy' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
  });

  it('notes missing links, and shows an error with retry', async () => {
    renderPage({ ...defaults, linksEnabled: false });
    expect(await screen.findByText('Notifications won’t include links until your admin sets PRINTHUB_PUBLIC_URL.')).toBeInTheDocument();
  });

  it('shows a load error with retry', async () => {
    mockApi({ ...signedIn(false), 'GET /api/me/notifications': () => ({ status: 500, body: { error: 'Boom' } }) });
    renderApp('/notifications');
    expect(await screen.findByText('Boom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('is linked from every user’s account menu', async () => {
    mockApi({ ...signedIn(false), 'GET /api/me/notifications': () => ({ status: 200, body: defaults }) });
    renderApp('/printers');
    await userEvent.click(await screen.findByRole('button', { name: /account menu/i }));
    const menu = await screen.findByRole('group', { name: 'Account' });
    expect(within(menu).getByRole('link', { name: 'Notifications' })).toHaveAttribute('href', '/notifications');
  });
});
