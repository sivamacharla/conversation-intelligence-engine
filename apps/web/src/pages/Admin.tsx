import { ROLES, type Role } from '@cie/contracts';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { ErrorState, Loading } from '../components/States';
import { formatDateTime } from '../format';
import { useOrgKey, useSession } from '../session';

/** Members, data policy and the audit trail. The API enforces every permission; this page only shows it. */
export function AdminPage() {
  const { me } = useSession();
  return (
    <div className="stack">
      <header className="page-head">
        <h1>Administration</h1>
        <p className="muted">Everything done here is recorded in the audit trail below.</p>
      </header>
      <Members />
      <DataPolicy />
      {me?.demoMode ? null : <Password />}
      <Audit />
    </div>
  );
}

function Members() {
  const { me } = useSession();
  const key = useOrgKey();
  const queryClient = useQueryClient();
  const members = useQuery({ queryKey: key('members'), queryFn: api.members });
  const update = (data: Awaited<ReturnType<typeof api.members>>) => {
    queryClient.setQueryData(key('members'), data);
    void queryClient.invalidateQueries({ queryKey: key('audit') });
  };
  const role = useMutation({ mutationFn: (v: { userId: string; role: Role }) => api.setRole(v.userId, v.role), onSuccess: update });
  const remove = useMutation({ mutationFn: api.removeMember, onSuccess: update });
  const [removing, setRemoving] = useState<string | null>(null);
  if (members.isPending) return <Loading />;
  if (members.error) return <ErrorState error={members.error} onRetry={() => void members.refetch()} />;
  const busy = role.isPending || remove.isPending;
  return (
    <section className="card stack" aria-labelledby="members-title">
      <h2 id="members-title">Members</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Role</th>
              <th scope="col">Access</th>
            </tr>
          </thead>
          <tbody>
            {members.data.members.map((m) => (
              <tr key={m.userId}>
                <td>
                  {m.displayName}
                  <div className="muted small">{m.email}</div>
                </td>
                <td>
                  <select aria-label={`Role of ${m.displayName}`} value={m.role} disabled={busy || m.userId === me?.user.id} onChange={(e) => role.mutate({ userId: m.userId, role: e.target.value as Role })}>
                    {ROLES.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  {m.userId === me?.user.id ? (
                    <span className="muted small">you</span>
                  ) : removing === m.userId ? (
                    <span className="row">
                      <button type="button" className="button danger small" disabled={busy} onClick={() => remove.mutate(m.userId, { onSettled: () => setRemoving(null) })}>
                        Remove {m.displayName}
                      </button>
                      <button type="button" className="button ghost small" onClick={() => setRemoving(null)}>
                        Keep
                      </button>
                    </span>
                  ) : (
                    <button type="button" className="button ghost small" onClick={() => setRemoving(m.userId)} aria-label={`Remove ${m.displayName}…`}>
                      Remove…
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {members.data.invitations.map((i) => (
              <tr key={i.id}>
                <td>
                  {i.displayName}
                  <div className="muted small">{i.email}</div>
                </td>
                <td>{i.role}</td>
                <td className="muted small">Invited, until {formatDateTime(i.expiresAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {role.error ? <ErrorState error={role.error} /> : null}
      {remove.error ? <ErrorState error={remove.error} /> : null}
      {me?.demoMode ? <p className="muted small">Invitations need password sign-in, which this demo has switched off.</p> : <Invite />}
    </section>
  );
}

function Invite() {
  const key = useOrgKey();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const invite = useMutation({
    mutationFn: () => api.invite({ email: email.trim(), displayName: displayName.trim(), role }),
    onSuccess: () => {
      setEmail('');
      setDisplayName('');
      void queryClient.invalidateQueries({ queryKey: key('members') });
      void queryClient.invalidateQueries({ queryKey: key('audit') });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    invite.mutate();
  };
  const link = invite.data ? `${window.location.origin}/invitation#${invite.data.token}` : null;
  return (
    <form className="stack form" onSubmit={submit}>
      <h3>Invite someone</h3>
      <div className="form-grid">
        <label>
          Email
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Name
          <input type="text" required maxLength={200} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </label>
        <label>
          Role
          <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
      </div>
      <button type="submit" className="button secondary" disabled={invite.isPending}>
        Create invitation
      </button>
      {invite.error ? <ErrorState error={invite.error} /> : null}
      {link ? (
        <div className="state" role="status">
          <strong>Pass this link on yourself. It is shown only once and no email is sent.</strong>
          <code className="break" data-testid="invitation-link">
            {link}
          </code>
        </div>
      ) : null}
    </form>
  );
}

function DataPolicy() {
  const { me } = useSession();
  const key = useOrgKey();
  const queryClient = useQueryClient();
  const retention = useQuery({ queryKey: key('retention'), queryFn: api.retention });
  const [days, setDays] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (value: number | null) => api.setRetention(value),
    onSuccess: (r) => {
      queryClient.setQueryData(key('retention'), r);
      setDays(null);
      void queryClient.invalidateQueries({ queryKey: key('audit') });
    },
  });
  const [confirm, setConfirm] = useState('');
  const remove = useMutation({ mutationFn: () => api.deleteOrganization(confirm), onSuccess: () => queryClient.setQueryData(['me'], null) });
  if (retention.isPending) return <Loading />;
  if (retention.error) return <ErrorState error={retention.error} onRetry={() => void retention.refetch()} />;
  const shown = days ?? (retention.data.days === null ? '' : String(retention.data.days));
  return (
    <section className="card stack" aria-labelledby="data-title">
      <h2 id="data-title">Data</h2>
      <form
        className="filters"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(shown === '' ? null : Number(shown));
        }}
      >
        <label>
          Delete conversations after (days, empty = keep)
          <input type="number" min={1} max={3650} step={1} value={shown} onChange={(e) => setDays(e.target.value)} />
        </label>
        <button type="submit" className="button secondary" disabled={save.isPending || days === null}>
          Save
        </button>
      </form>
      <p className="small muted" role="status">
        {save.isSuccess ? 'Saved. ' : ''}
        {retention.data.days === null ? 'Conversations are kept until someone deletes them.' : `Conversations are deleted for good ${retention.data.days} days after they took place, with every quote taken from them.`}
      </p>
      {save.error ? <ErrorState error={save.error} /> : null}
      <p>
        <a className="button secondary" href="/v1/organization/export" download>
          Export all data (NDJSON)
        </a>
      </p>
      {me?.demoMode ? null : (
        <details>
          <summary>Delete this organization</summary>
          <form
            className="stack form"
            onSubmit={(e) => {
              e.preventDefault();
              remove.mutate();
            }}
          >
            <p className="small">
              Deletes every conversation, analysis, action and member of {me?.organization.name} for good. Export first if you need a copy. Type <code>{me?.organization.slug}</code> to confirm.
            </p>
            <label>
              Short name
              <input type="text" autoComplete="off" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            </label>
            <button type="submit" className="button danger" disabled={remove.isPending || confirm !== me?.organization.slug}>
              Delete everything
            </button>
            {remove.error ? <ErrorState error={remove.error} /> : null}
          </form>
        </details>
      )}
    </section>
  );
}

export function Password() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const change = useMutation({
    mutationFn: () => api.changePassword(current, next),
    onSuccess: () => {
      setCurrent('');
      setNext('');
    },
  });
  return (
    <section className="card" aria-labelledby="password-title">
      <h2 id="password-title">Your password</h2>
      <form
        className="stack form"
        onSubmit={(e) => {
          e.preventDefault();
          change.mutate();
        }}
      >
        <div className="form-grid">
          <label>
            Current password
            <input type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />
          </label>
          <label>
            New password
            <input type="password" autoComplete="new-password" required minLength={12} value={next} onChange={(e) => setNext(e.target.value)} />
          </label>
        </div>
        <button type="submit" className="button secondary" disabled={change.isPending}>
          Change password
        </button>
        <p className="small muted" role="status">
          {change.isSuccess ? 'Password changed. Your other sessions were signed out.' : ''}
        </p>
        {change.error ? <ErrorState error={change.error} /> : null}
      </form>
    </section>
  );
}

function Audit() {
  const key = useOrgKey();
  const audit = useInfiniteQuery({ queryKey: key('audit'), queryFn: ({ pageParam }) => api.audit(pageParam), initialPageParam: undefined as string | undefined, getNextPageParam: (p) => p.nextCursor ?? undefined });
  const rows = audit.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <section className="card stack" aria-labelledby="trail-title">
      <h2 id="trail-title">Audit trail</h2>
      {audit.isPending ? <Loading /> : null}
      {audit.error ? <ErrorState error={audit.error} onRetry={() => void audit.refetch()} /> : null}
      {audit.data && !rows.length ? <p className="muted small">Nothing recorded yet.</p> : null}
      {rows.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Who</th>
                <th scope="col">What</th>
                <th scope="col">On</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="nowrap">{formatDateTime(r.createdAt)}</td>
                  <td>
                    {r.actorType} <span className="muted small mono">{r.actorId?.slice(0, 8)}</span>
                  </td>
                  <td>{r.action.replaceAll('_', ' ')}</td>
                  <td>
                    {r.entityType.replaceAll('_', ' ')} <span className="muted small mono">{r.entityId?.slice(0, 8)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {audit.hasNextPage ? (
        <button type="button" className="button secondary" disabled={audit.isFetchingNextPage} onClick={() => void audit.fetchNextPage()}>
          {audit.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      ) : null}
    </section>
  );
}
