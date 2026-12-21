import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { Empty, ErrorState, Loading } from '../components/States';

export function LoginPage() {
  const queryClient = useQueryClient();
  const users = useQuery({ queryKey: ['demo-users'], queryFn: api.demoUsers });
  const login = useMutation({
    mutationFn: (email: string) => api.login(email),
    onSuccess: ({ me }) => {
      queryClient.setQueryData(['me'], me);
    },
  });

  return (
    <main className="login" id="main">
      <div className="card login-card">
        <h1>Conversation Intelligence Engine</h1>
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
      </div>
    </main>
  );
}
