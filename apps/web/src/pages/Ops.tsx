import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, type UsageDto } from '../api';
import { StatTile } from '../components/Charts';
import { ErrorState, Loading } from '../components/States';
import { formatBytes, formatDateTime, formatUsd } from '../format';
import { useOrgKey } from '../session';

type Window = '1h' | '24h' | '7d';
const fmt = (n: number) => n.toLocaleString();

/**
 * Measured figures only: model calls, tokens, cost and latency from the call ledger, task throughput
 * and retries, queue depth, and this API process's request latency. Spending is shown against limits.
 */
export function OpsPage() {
  const key = useOrgKey();
  const [window, setWindow] = useState<Window>('24h');
  const metrics = useQuery({ queryKey: key('ops', window), queryFn: () => api.opsMetrics(window), placeholderData: keepPreviousData, refetchInterval: 15_000 });

  if (metrics.isPending) return <Loading label="Loading metrics…" />;
  if (metrics.error) return <ErrorState error={metrics.error} onRetry={() => void metrics.refetch()} />;
  const m = metrics.data;
  const calls = m.llm.reduce((s, r) => s + r.calls, 0);
  const failures = m.llm.reduce((s, r) => s + r.failures, 0);
  const cost = m.llm.reduce((s, r) => s + r.costUsd, 0);
  const unpriced = m.llm.reduce((s, r) => s + r.unpricedCalls, 0);
  const tokensIn = m.llm.reduce((s, r) => s + r.inputTokens, 0);
  const tokensOut = m.llm.reduce((s, r) => s + r.outputTokens, 0);
  const estimated = m.llm.reduce((s, r) => s + r.estimatedUsage, 0);

  return (
    <div className={`stack ${metrics.isPlaceholderData ? 'refetching' : ''}`}>
      <header className="page-head">
        <h1>Operations</h1>
        <p className="muted">
          {formatDateTime(m.window.from)} to {formatDateTime(m.window.to)}. Model and task figures are for this organization; request latency is for this API process since it started {Math.round(m.api.uptimeSec / 60)} minutes ago.
        </p>
      </header>
      <div className="filters" role="group" aria-label="Time window">
        {(['1h', '24h', '7d'] as const).map((w) => (
          <button key={w} type="button" className="button ghost small" aria-pressed={window === w} onClick={() => setWindow(w)}>
            Last {w}
          </button>
        ))}
      </div>
      <div className="stats" role="list">
        <StatTile label="Model calls" value={fmt(calls)} detail={`${fmt(failures)} failed`} />
        <StatTile label="Tokens" value={`${fmt(tokensIn)} in / ${fmt(tokensOut)} out`} detail={estimated ? `${fmt(estimated)} calls with estimated usage` : 'All reported by the provider'} />
        <StatTile label="Cost" value={formatUsd(cost)} detail={unpriced ? `${fmt(unpriced)} calls have no configured price (mock calls cost nothing)` : 'From configured prices'} />
        <StatTile label="Messages not sent yet" value={fmt(m.queue.outboxPending)} detail={m.queue.outboxOldestAgeMs === null ? 'All sent to the queue' : `Oldest ${Math.round(m.queue.outboxOldestAgeMs / 1000)} s`} />
      </div>

      <Spending />

      <section className="card" aria-labelledby="llm-title">
        <h2 id="llm-title">Model calls by purpose</h2>
        {m.llm.length === 0 ? (
          <p className="muted small">No model calls in this window.</p>
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Purpose</th>
                  <th scope="col">Provider / model</th>
                  <th scope="col">Calls</th>
                  <th scope="col">Failures</th>
                  <th scope="col">Tokens in / out</th>
                  <th scope="col">Cost</th>
                  <th scope="col">Latency p50 / p95</th>
                </tr>
              </thead>
              <tbody>
                {m.llm.map((r) => (
                  <tr key={`${r.purpose}:${r.provider}:${r.model}`}>
                    <th scope="row">{r.purpose}</th>
                    <td>
                      {r.provider} / {r.model}
                    </td>
                    <td>{fmt(r.calls)}</td>
                    <td>
                      {fmt(r.failures)}
                      {Object.keys(r.byErrorKind).length ? <span className="muted small"> ({Object.entries(r.byErrorKind).map(([k, n]) => `${k} ${n}`).join(', ')})</span> : null}
                    </td>
                    <td>
                      {fmt(r.inputTokens)} / {fmt(r.outputTokens)}
                    </td>
                    <td>{r.unpricedCalls === r.calls ? 'no price' : formatUsd(r.costUsd)}</td>
                    <td>
                      {r.p50Ms} / {r.p95Ms} ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid-2">
        <section className="card" aria-labelledby="tasks-title">
          <h2 id="tasks-title">Worker tasks</h2>
          {m.tasks.length === 0 ? (
            <p className="muted small">No tasks finished in this window.</p>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Stage</th>
                    <th scope="col">Finished</th>
                    <th scope="col">Failed</th>
                    <th scope="col">Retried</th>
                    <th scope="col">Per hour</th>
                    <th scope="col">p50 / p95</th>
                  </tr>
                </thead>
                <tbody>
                  {m.tasks.map((t) => (
                    <tr key={t.stage}>
                      <th scope="row">{t.stage}</th>
                      <td>{fmt(t.finished)}</td>
                      <td>{fmt(t.failed)}</td>
                      <td>{fmt(t.retried)}</td>
                      <td>{t.perHour}</td>
                      <td>{t.p50Ms === null ? '—' : `${t.p50Ms} / ${t.p95Ms} ms`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="small muted">
            Now: {m.queue.tasksQueued} queued, {m.queue.tasksRunning} running · ingestion jobs {m.queue.ingestionJobsQueued} queued, {m.queue.ingestionJobsRunning} running · actions {m.queue.actionsApproved} approved, {m.queue.actionsExecuting} running
          </p>
        </section>

        <section className="card" aria-labelledby="api-title">
          <h2 id="api-title">API requests (this process)</h2>
          <p className="small muted">
            Memory: {formatBytes(m.api.rssBytes)} resident, {formatBytes(m.api.heapUsedBytes)} heap
          </p>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Route</th>
                  <th scope="col">Requests</th>
                  <th scope="col">5xx</th>
                  <th scope="col">p50 / p95 / p99</th>
                </tr>
              </thead>
              <tbody>
                {m.api.requests.slice(0, 20).map((r) => (
                  <tr key={r.route}>
                    <th scope="row" className="mono small">
                      {r.route}
                    </th>
                    <td>{fmt(r.count)}</td>
                    <td>{fmt(r.errors)}</td>
                    <td className="nowrap">
                      {r.p50.toFixed(1)} / {r.p95.toFixed(1)} / {r.p99.toFixed(1)} ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}

/** Spending against the organization's limits. Without limits no paid model is called at all. */
function Spending() {
  const key = useOrgKey();
  const usage = useQuery({ queryKey: key('usage'), queryFn: api.usage, refetchInterval: 15_000 });
  return (
    <section className="card stack" aria-labelledby="spending-title">
      <h2 id="spending-title">Spending and limits</h2>
      {usage.isPending ? <Loading /> : usage.error ? <ErrorState error={usage.error} onRetry={() => void usage.refetch()} /> : <SpendingBody u={usage.data} />}
    </section>
  );
}

function Meter({ label, spent, limit, requests }: { label: string; spent: number; limit: number | null; requests: number }) {
  const share = limit ? spent / limit : 0;
  return (
    <div className="stat" role="listitem">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{formatUsd(spent)}</span>
      {limit === null ? null : <meter min={0} max={Math.max(limit, spent, 0.000001)} high={limit * 0.8} value={spent} aria-label={`${label}: ${formatUsd(spent)} of ${formatUsd(limit)}`} />}
      <span className="small muted">
        {limit === null ? 'No limit set' : `of ${formatUsd(limit)}${share >= 1 ? ' · limit reached, paid calls stopped' : share >= 0.8 ? ' · close to the limit' : ''}`} · {fmt(requests)} paid calls
      </span>
    </div>
  );
}

function SpendingBody({ u }: { u: UsageDto }) {
  const key = useOrgKey();
  const queryClient = useQueryClient();
  const [daily, setDaily] = useState(String(u.limits?.dailyCostUsd ?? ''));
  const [monthly, setMonthly] = useState(String(u.limits?.monthlyCostUsd ?? ''));
  const save = useMutation({
    mutationFn: () => api.setLimits({ dailyCostUsd: Number(daily), monthlyCostUsd: Number(monthly) }),
    onSuccess: (next) => queryClient.setQueryData(key('usage'), next),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (daily !== '' && monthly !== '') save.mutate();
  };
  return (
    <>
      <div className="stats" role="list">
        <Meter label="Today (UTC)" spent={u.day.costUsd} limit={u.limits?.dailyCostUsd ?? null} requests={u.day.requests} />
        <Meter label="This month (UTC)" spent={u.month.costUsd} limit={u.limits?.monthlyCostUsd ?? null} requests={u.month.requests} />
        <div className="stat" role="listitem">
          <span className="stat-label">Held for running calls</span>
          <span className="stat-value">{formatUsd(u.held.costUsd)}</span>
          <span className="small muted">{fmt(u.held.calls)} calls, at their highest possible cost</span>
        </div>
      </div>
      {u.limits ? null : <p className="small">No limits are set, so paid models are never called. The built-in mock model is free and needs none.</p>}
      <form className="filters" onSubmit={submit}>
        <label>
          Daily limit (USD)
          <input type="number" min={0} max={10_000} step="0.01" required value={daily} onChange={(e) => setDaily(e.target.value)} />
        </label>
        <label>
          Monthly limit (USD)
          <input type="number" min={0} max={100_000} step="0.01" required value={monthly} onChange={(e) => setMonthly(e.target.value)} />
        </label>
        <button type="submit" className="button secondary" disabled={save.isPending || daily === '' || monthly === ''}>
          Save limits
        </button>
      </form>
      <p className="small muted" role="status">
        {save.isSuccess ? 'Limits saved.' : 'Setting a limit above zero allows paid calls up to it, if a paid provider is configured. Changes are audited.'}
      </p>
      {save.error ? <ErrorState error={save.error} /> : null}
    </>
  );
}
