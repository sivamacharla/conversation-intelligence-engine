import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { Empty, ErrorState, Loading } from '../components/States';

/** Demo users or a password form, whichever this deployment has switched on. */
export function LoginPage() {
  const mode = useQuery({ queryKey: ['auth-mode'], queryFn: api.authMode, staleTime: Infinity });
  return (
    <main className="login" id="main">
      <div className="card login-card">
        <h1>Conversation Intelligence Engine</h1>
        {mode.isPending ? <Loading /> : mode.error ? <ErrorState error={mode.error} onRetry={() => void mode.refetch()} /> : mode.data.mode === 'demo' ? <DemoLogin /> : <PasswordLogin />}
      </div>
    </main>
  );
}

function PasswordLogin() {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [organizations, setOrganizations] = useState<Array<{ slug: string; name: string }> | null>(null);
  const login = useMutation({
    mutationFn: (slug?: string) => api.passwordLogin(email.trim(), password, slug),
    onSuccess: (r) => {
      if ('me' in r) {
        setPassword('');
        queryClient.setQueryData(['me'], r.me);
      } else setOrganizations(r.organizations);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!login.isPending) login.mutate(undefined);
  };
  if (organizations)
    return (
      <div className="stack">
        <h2>Choose an organization</h2>
        <ul className="user-list">
          {organizations.map((o) => (
            <li key={o.slug}>
              <button type="button" className="user-button" disabled={login.isPending} onClick={() => login.mutate(o.slug)}>
                <strong>{o.name}</strong>
              </button>
            </li>
          ))}
        </ul>
        {login.error ? <ErrorState error={login.error} /> : null}
      </div>
    );
  return (
    <form className="stack form" onSubmit={submit}>
      <h2>Sign in</h2>
      <label>
        Email
        <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label>
        Password
        <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      <button type="submit" className="button" disabled={login.isPending}>
        {login.isPending ? 'Signing in…' : 'Sign in'}
      </button>
      {login.error ? <ErrorState error={login.error} /> : null}
      <p className="muted small">No account? An administrator of your organization can send you an invitation link.</p>
    </form>
  );
}

function DemoLogin() {
  const queryClient = useQueryClient();
  const users = useQuery({ queryKey: ['demo-users'], queryFn: api.demoUsers });
  const login = useMutation({
    mutationFn: (email: string) => api.login(email),
    onSuccess: ({ me }) => {
      queryClient.setQueryData(['me'], me);
    },
  });
  return (
    <>
      <p className="muted">
        An independent, open-source portfolio project. It runs on synthetic transcripts only: every person, number and
        company in this demo is fictional.
      </p>
      <h2>Sign in as a demo user</h2>
      {users.isPending ? <Loading label="Loading demo users…" /> : null}
      {users.error ? <ErrorState error={users.error} onRetry={() => void users.refetch()} /> : null}
      {users.data && users.data.items.length === 0 ? (
        <Empty title="No demo users yet">
          Run <code>pnpm db:seed</code> to create them.
        </Empty>
      ) : null}
      {users.data ? (
        <ul className="user-list">
          {users.data.items.map((u) => (
            <li key={u.email}>
              <button
                type="button"
                className="user-button"
                disabled={login.isPending}
                onClick={() => login.mutate(u.email)}
                aria-label={`Sign in as ${u.displayName}, ${u.role} at ${u.organizationName}`}
              >
                <span>
                  <strong>{u.displayName}</strong>
                  <span className="muted small">{u.email}</span>
                </span>
                <span className="right">
                  <span className="badge role">{u.role}</span>
                  <span className="muted small">{u.organizationName}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {login.error ? <ErrorState error={login.error} /> : null}
    </>
  );
}
