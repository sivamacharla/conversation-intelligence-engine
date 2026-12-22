import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../api';
import { ErrorState } from '../components/States';

export const MIN_PASSWORD = 12;

/**
 * Accepts an invitation. The token is in the part of the address after "#", which browsers never
 * send to a server, and it is removed from the address bar as soon as the page has read it.
 */
export function InvitationPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [token] = useState(() => window.location.hash.slice(1));
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  useEffect(() => window.history.replaceState(null, '', window.location.pathname), []);
  const accept = useMutation({
    mutationFn: () => api.acceptInvitation(token, password),
    onSuccess: ({ me }) => {
      queryClient.setQueryData(['me'], me);
      void navigate('/', { replace: true });
    },
  });
  const problem = password && password.length < MIN_PASSWORD ? `Use at least ${MIN_PASSWORD} characters.` : repeat && repeat !== password ? 'The passwords are not the same.' : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!problem && password && password === repeat && !accept.isPending) accept.mutate();
  };
  return (
    <main className="login" id="main">
      <div className="card login-card">
        <h1>Conversation Intelligence Engine</h1>
        {/^[A-Za-z0-9_-]{43}$/.test(token) ? (
          <form className="stack form" onSubmit={submit}>
            <h2>Choose a password</h2>
            <label>
              Password
              <input type="password" autoComplete="new-password" required value={password} onChange={(e) => setPassword(e.target.value)} aria-describedby="password-help" />
            </label>
            <label>
              Repeat the password
              <input type="password" autoComplete="new-password" required value={repeat} onChange={(e) => setRepeat(e.target.value)} />
            </label>
            <p id="password-help" className="small muted" aria-live="polite">
              {problem ?? `At least ${MIN_PASSWORD} characters. If you already have an account here, enter its current password.`}
            </p>
            <button type="submit" className="button" disabled={accept.isPending || Boolean(problem) || !password || repeat !== password}>
              {accept.isPending ? 'Joining…' : 'Join'}
            </button>
            {accept.error ? <ErrorState error={accept.error} /> : null}
          </form>
        ) : (
          <div className="state error" role="alert">
            <strong>This invitation link is incomplete.</strong>
            <span>Open the whole link you were given, or ask an administrator for a new one.</span>
          </div>
        )}
      </div>
    </main>
  );
}
