import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PrinterAccessEntry, UserSummary } from '@printhub/shared';
import { mockApi, renderApp, signedIn } from './helpers';
import { summary } from './fixtures';
import { Field } from '../src/components/Field';

afterEach(() => vi.unstubAllGlobals());

const user = (id: string, username: string, isAdmin: boolean, disabled = false): UserSummary => ({
  id,
  username,
  isAdmin,
  disabled,
  createdAt: '2026-12-01T09:00:00.000Z',
});

describe('People page', () => {
  it('hides the last admin’s "Remove admin" control', async () => {
    mockApi({
      ...signedIn(true),
      'GET /api/users': () => ({ status: 200, body: [user('u1', 'robin', true), user('u2', 'sam', false)] }),
    });
    renderApp('/people');
    const robin = await screen.findByRole('row', { name: /robin/ });
    expect(within(robin).queryByRole('button', { name: /remove admin/i })).not.toBeInTheDocument();
    expect(within(robin).getByText('Site admin')).toBeInTheDocument();
    const sam = screen.getByRole('row', { name: /sam/ });
    expect(within(sam).getByRole('button', { name: /make admin/i })).toBeInTheDocument();
  });

  it('lets an admin remove another admin when more than one exists', async () => {
    const { calls } = mockApi({
      ...signedIn(true),
      'GET /api/users': () => ({ status: 200, body: [user('u1', 'robin', true), user('u2', 'sam', true)] }),
      'PATCH /api/users/u2': () => ({ status: 200, body: user('u2', 'sam', false) }),
    });
    renderApp('/people');
    const sam = await screen.findByRole('row', { name: /sam/ });
    await userEvent.setup().click(within(sam).getByRole('button', { name: /remove admin/i }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PATCH', path: '/api/users/u2', body: { isAdmin: false } }),
    );
  });

  it('creates an invite link and shows it ready to copy', async () => {
    const { calls } = mockApi({
      ...signedIn(true),
      'GET /api/users': () => ({ status: 200, body: [user('u1', 'robin', true)] }),
      'POST /api/invites': () => ({
        status: 201,
        body: { token: 'abc123', path: '/invite/abc123', expiresAt: '2026-12-11T09:00:00.000Z' },
      }),
    });
    renderApp('/people');
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: /create invite link/i }));
    expect(await screen.findByDisplayValue(`${window.location.origin}/invite/abc123`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy/i })).toBeInTheDocument();
    expect(calls).toContainEqual({ method: 'POST', path: '/api/invites', body: { makeAdmin: false } });
  });

  it('tells non-admins this page is for site admins', async () => {
    mockApi(signedIn(false));
    renderApp('/people');
    expect(await screen.findByText(/only site admins can manage people/i)).toBeInTheDocument();
  });
});

describe('Printer access page', () => {
  const grants: PrinterAccessEntry[] = [
    { userId: 'u1', username: 'robin', role: 'owner', estop: false },
    { userId: 'u2', username: 'sam', role: 'operator', estop: false },
  ];

  function mock(extra = {}) {
    return mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'Creator 5 Pro')] }),
      'GET /api/printers/p1/access': () => ({ status: 200, body: grants }),
      ...extra,
    });
  }

  it('lists who can use the printer with a role select and e-stop checkbox', async () => {
    mock();
    renderApp('/printers/p1/access');
    expect(await screen.findByRole('heading', { name: /Creator 5 Pro/ })).toBeInTheDocument();
    const sam = await screen.findByRole('row', { name: /sam/ });
    expect(within(sam).getByRole('combobox', { name: /role for sam/i })).toHaveValue('operator');
    expect(within(sam).getByRole('checkbox', { name: /e-stop for sam/i })).not.toBeChecked();
  });

  it('saves a role change', async () => {
    const { calls } = mock({ 'PUT /api/printers/p1/access/u2': () => ({ status: 204 }) });
    renderApp('/printers/p1/access');
    const sam = await screen.findByRole('row', { name: /sam/ });
    await userEvent.setup().selectOptions(within(sam).getByRole('combobox', { name: /role for sam/i }), 'viewer');
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        method: 'PUT',
        path: '/api/printers/p1/access/u2',
        body: { role: 'viewer', estop: false },
      }),
    );
  });

  it('shows the last-owner 409 inline', async () => {
    mock({
      'PUT /api/printers/p1/access/u2': () => ({ status: 409, body: { error: 'A printer needs at least one owner' } }),
    });
    renderApp('/printers/p1/access');
    const sam = await screen.findByRole('row', { name: /sam/ });
    await userEvent.setup().click(within(sam).getByRole('checkbox', { name: /e-stop for sam/i }));
    expect(await screen.findByText('A printer needs at least one owner')).toBeInTheDocument();
  });

  it('lets a non-admin owner add a person from the directory', async () => {
    const { calls } = mock({
      'GET /api/users/directory': () => ({
        status: 200,
        body: [
          { id: 'u1', username: 'robin' },
          { id: 'u2', username: 'sam' },
          { id: 'u3', username: 'kai' },
        ],
      }),
      'PUT /api/printers/p1/access/u3': () => ({ status: 204 }),
    });
    renderApp('/printers/p1/access');
    const user = userEvent.setup();
    const person = await screen.findByRole('combobox', { name: 'Add a person' });
    // already-granted people are not offered
    expect(within(person).queryByRole('option', { name: 'sam' })).not.toBeInTheDocument();
    await user.selectOptions(person, 'u3');
    expect(screen.getByRole('combobox', { name: 'Role for the new person' })).toHaveValue('viewer');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Role for the new person' }), 'operator');
    await user.click(screen.getByRole('checkbox', { name: 'E-stop for the new person' }));
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ method: 'PUT', path: '/api/printers/p1/access/u3', body: { role: 'operator', estop: true } }),
    );
  });

  it('asks before removing someone and only removes after confirming', async () => {
    const { calls } = mock({ 'PUT /api/printers/p1/access/u2': () => ({ status: 204 }) });
    renderApp('/printers/p1/access');
    const user = userEvent.setup();
    const puts = () => calls.filter((c) => c.method === 'PUT');
    const sam = await screen.findByRole('row', { name: /sam/ });
    await user.click(within(sam).getByRole('button', { name: 'Remove sam' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove sam’s access to Creator 5 Pro?' });
    expect(puts()).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Remove access' }));
    await vi.waitFor(() =>
      expect(puts()).toEqual([{ method: 'PUT', path: '/api/printers/p1/access/u2', body: { role: null, estop: false } }]),
    );
  });

  it('explains when you cannot manage the printer', async () => {
    mockApi({
      ...signedIn(false),
      'GET /api/printers': () => ({ status: 200, body: [summary('p1', 'Creator 5 Pro', 'viewer')] }),
      'GET /api/printers/p1/access': () => ({ status: 403, body: { error: 'Not allowed' } }),
    });
    renderApp('/printers/p1/access');
    expect(await screen.findByText(/only owners can change who uses this printer/i)).toBeInTheDocument();
  });
});

describe('Field', () => {
  it('links hint and error and marks the input invalid', () => {
    render(<Field label="Username" hint="Lowercase only." error="That name is taken." />);
    const input = screen.getByLabelText('Username');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('Lowercase only. That name is taken.');
  });

  it('keeps a caller-supplied aria-describedby', () => {
    render(
      <>
        <p id="extra">Extra.</p>
        <Field label="Name" hint="Hint." aria-describedby="extra" />
      </>,
    );
    const input = screen.getByLabelText('Name');
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).toHaveAccessibleDescription('Hint. Extra.');
  });
});
