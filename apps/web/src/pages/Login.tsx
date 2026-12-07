import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AuthLayout } from '../components/AuthLayout';
import { Field, FormError } from '../components/Field';
import { endpoints } from '../lib/api';
import { queryKeys, safeNext } from '../lib/session';

export function Login() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const login = useMutation({
    mutationFn: endpoints.login,
    onSuccess: (me) => {
      queryClient.setQueryData(queryKeys.me, me);
      navigate(safeNext(params.get('next')), { replace: true });
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    if (login.isPending) return;
    if (!username.trim() || !password) return setLocalError('Enter your username and password.');
    setLocalError(null);
    login.mutate({ username: username.trim(), password });
  }

  return (
    <AuthLayout
      title="Sign in"
      lede="Use the account your Printhub admin set up for you."
      footer="No account yet? Ask a site admin for an invite link."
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
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {(localError ?? login.error) && <FormError>{localError ?? login.error?.message}</FormError>}
        <button
          type="submit"
          className="btn btn-primary btn-block"
          disabled={login.isPending}
          aria-busy={login.isPending}
        >
          {login.isPending ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </AuthLayout>
  );
}
