import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api';
import { StatTile } from '../components/Charts';
import { ErrorState, Loading } from '../components/States';
import { formatBytes, formatDateTime, formatRate, formatUsd } from '../format';
import { useOrgKey } from '../session';

type Window = '1h' | '24h' | '7d';
const fmt = (n: number) => n.toLocaleString();

/**
 * Measured figures only: model calls, tokens, cost and latency from the call ledger, task throughput
 * and retries, queue depth, this API process's request latency, and feedback quality by version.
 */
export function OpsPage() {
  const key = useOrgKey();
  const [window, setWindow] = useState<Window>('24h');
  const metrics = useQuery({ queryKey: key('ops', window), queryFn: () => api.opsMetrics(window), placeholderData: keepPreviousData, refetchInterval: 15_000 });
  const quality = useQuery({ queryKey: key('feedback-summary'), queryFn: () => api.feedbackSummary() });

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
        <StatTile label="Queue" value={`${fmt(m.queue.outboxPending)} waiting`} detail={m.queue.outboxOldestAgeMs === null ? 'Outbox empty' : `Oldest ${Math.round(m.queue.outboxOldestAgeMs / 1000)} s`} />
      </div>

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
                    <td>
                      {r.p50.toFixed(1)} / {r.p95.toFixed(1)} / {r.p99.toFixed(1)} ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <section className="card" aria-labelledby="quality-title">
        <h2 id="quality-title">Quality by version (from people’s feedback)</h2>
        <p className="small muted">Share of feedback marking an output correct or helpful, per prompt and model version. Nothing is retrained automatically; this is for people deciding which version to keep.</p>
        {quality.isPending ? (
          <Loading />
        ) : quality.error ? (
          <ErrorState error={quality.error} />
        ) : quality.data.groups.length === 0 ? (
          <p className="muted small">No feedback yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Output</th>
                <th scope="col">Prompt version</th>
                <th scope="col">Provider / model</th>
                <th scope="col">Feedback</th>
                <th scope="col">Positive (95% interval)</th>
              </tr>
            </thead>
            <tbody>
              {quality.data.groups.map((g) => (
                <tr key={`${g.targetType}:${g.promptVersion}:${g.provider}:${g.model}`}>
                  <th scope="row">{g.targetType.replaceAll('_', ' ')}</th>
                  <td>{g.promptVersion ?? '—'}</td>
                  <td>{g.provider ? `${g.provider} / ${g.model}` : '—'}</td>
                  <td>
                    {g.total}
                    <span className="muted small"> ({Object.entries(g.byVerdict).map(([k, n]) => `${k} ${n}`).join(', ')})</span>
                  </td>
                  <td>{g.positive.sufficient ? formatRate(g.positive) : `${formatRate(g.positive)}, fewer than 10 ratings`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
