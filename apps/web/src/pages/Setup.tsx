import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AuthLayout } from '../components/AuthLayout';
import { Field, FormError } from '../components/Field';
import { PASSWORD_MIN, endpoints, type Credentials } from '../lib/api';
import { queryKeys } from '../lib/session';

export function Setup() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const setup = useMutation({
    // Setup creates the admin but no session, so sign straight in with the same credentials.
    mutationFn: async (c: Credentials) => {
      await endpoints.setup(c);
      return endpoints.login(c);
    },
    onSuccess: (me) => {
      queryClient.setQueryData(queryKeys.setup, { needed: false });
      queryClient.setQueryData(queryKeys.me, me);
      navigate('/printers', { replace: true });
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    if (setup.isPending) return;
    if (!username.trim()) return setLocalError('Choose a username.');
    if (password.length < PASSWORD_MIN) return setLocalError(`Use at least ${PASSWORD_MIN} characters for the password.`);
    if (password !== confirm) return setLocalError('The two passwords don’t match.');
    setLocalError(null);
    setup.mutate({ username: username.trim(), password });
  }

  const error = localError ?? setup.error?.message;

  return (
    <AuthLayout
      title="Set up Printhub"
      lede="Create the first site admin. You can invite everyone else once you’re in."
    >
      <form className="form" onSubmit={submit} noValidate>
        <Field
          label="Username"
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          autoFocus
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={PASSWORD_MIN}
          hint={`At least ${PASSWORD_MIN} characters.`}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Field
          label="Confirm password"
          name="confirm"
          type="password"
          autoComplete="new-password"
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
        {error && <FormError>{error}</FormError>}
        <button
          type="submit"
          className="btn btn-primary btn-block"
          disabled={setup.isPending}
          aria-busy={setup.isPending}
        >
          {setup.isPending ? 'Creating account…' : 'Create admin account'}
        </button>
      </form>
    </AuthLayout>
  );
}
