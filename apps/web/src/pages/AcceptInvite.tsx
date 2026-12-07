import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AuthLayout } from '../components/AuthLayout';
import { Field, FormError } from '../components/Field';
import { ApiError, PASSWORD_MIN, endpoints, type InviteProblem } from '../lib/api';
import { queryKeys } from '../lib/session';

const PROBLEMS: Record<InviteProblem, { title: string; body: string }> = {
  expired: {
    title: 'This invite has expired',
    body: 'Invite links only work for a limited time. Ask whoever sent it for a new one.',
  },
  used: {
    title: 'This invite was already used',
    body: 'This invite has already been used to create an account. If that was you, sign in instead.',
  },
  unknown: {
    title: 'This invite link doesn’t work',
    body: 'We couldn’t find this invite. Check that you copied the whole link, or ask for a new one.',
  },
};

function problemOf(err: unknown): InviteProblem | null {
  if (!(err instanceof ApiError) || err.status !== 410) return null;
  const reason = (err.body as { reason?: string } | null)?.reason;
  return reason === 'expired' || reason === 'used' ? reason : 'unknown';
}

export function AcceptInvite() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const invite = useQuery({
    queryKey: ['invite', token],
    queryFn: () => endpoints.invite(token),
    retry: false,
    staleTime: Infinity,
  });

  const accept = useMutation({
    mutationFn: () => endpoints.acceptInvite(token, { username: username.trim(), password }),
    onSuccess: (me) => {
      queryClient.setQueryData(queryKeys.me, me);
      navigate('/printers', { replace: true });
    },
  });

  const problem = problemOf(invite.error) ?? problemOf(accept.error);
  if (problem) {
    const p = PROBLEMS[problem];
    return (
      <AuthLayout title={p.title}>
        <p className="auth-text">{p.body}</p>
        <Link to="/login" className="btn btn-block">
          Go to sign in
        </Link>
      </AuthLayout>
    );
  }

  if (invite.isPending) {
    return (
      <AuthLayout title="Checking your invite…">
        <div className="skeleton-stack" aria-busy="true" aria-live="polite">
          <span className="skeleton" />
          <span className="skeleton" />
          <span className="skeleton skeleton-short" />
        </div>
      </AuthLayout>
    );
  }

  if (invite.isError) {
    return (
      <AuthLayout title="Couldn’t check this invite">
        <FormError>{invite.error.message}</FormError>
        <button type="button" className="btn btn-block" onClick={() => void invite.refetch()}>
          Try again
        </button>
      </AuthLayout>
    );
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (accept.isPending) return;
    if (!username.trim()) return setLocalError('Choose a username.');
    if (password.length < PASSWORD_MIN) return setLocalError(`Use at least ${PASSWORD_MIN} characters for the password.`);
    if (password !== confirm) return setLocalError('The two passwords don’t match.');
    setLocalError(null);
    accept.mutate();
  }

  const error = localError ?? accept.error?.message;

  return (
    <AuthLayout title="Join Printhub" lede="You’ve been invited. Pick a username and password to create your account.">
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
          disabled={accept.isPending}
          aria-busy={accept.isPending}
        >
          {accept.isPending ? 'Creating account…' : 'Create account'}
        </button>
      </form>
    </AuthLayout>
  );
}
