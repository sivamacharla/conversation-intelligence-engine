import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api } from '../api';
import { Counts, Empty, ErrorState, Loading } from '../components/States';
import { formatDateTime, formatShare } from '../format';
import { useOrgKey, useSession } from '../session';
import { RunStatusBadge } from './Analysis';

const ACTIVE = new Set(['queued', 'running']);

export function RunDetailPage() {
  const { id = '' } = useParams();
  const key = useOrgKey();
  const { can } = useSession();
  const queryClient = useQueryClient();
  const run = useQuery({
    queryKey: key('run', id),
    queryFn: () => api.analysisRun(id),
    refetchInterval: (q) => (q.state.data && ACTIVE.has(q.state.data.status) ? 1_500 : false),
  });
  const cancel = useMutation({
    mutationFn: () => api.cancelRun(id),
    onSuccess: (data) => {
      queryClient.setQueryData(key('run', id), data);
      void queryClient.invalidateQueries({ queryKey: key('runs') });
    },
  });

  if (run.isPending) return <Loading />;
  if (run.error) return <ErrorState error={run.error} onRetry={() => void run.refetch()} />;
  const r = run.data;
  const summary = r.summary;
  const tasks = r.tasks.reduce<Record<string, Record<string, number>>>((acc, t) => {
    (acc[t.stage] ??= {})[t.status] = t.count;
    return acc;
  }, {});

  return (
    <div className="stack">
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to="/analysis">Analysis</Link> / <span>Run</span>
      </nav>
      <div className="row">
        <h1>Analysis run</h1>
        <RunStatusBadge status={r.status} />
        {ACTIVE.has(r.status) && can('analysis:run') ? (
          <button type="button" className="button secondary" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
            {cancel.isPending ? 'Cancelling…' : 'Cancel run'}
          </button>
        ) : null}
      </div>
      {cancel.error ? <ErrorState error={cancel.error} /> : null}
      {r.errorMessage ? (
        <div className="state error" role="alert">
          <strong>{r.errorMessage}</strong>
          {r.errorCode ? <code className="small">{r.errorCode}</code> : null}
        </div>
      ) : null}
      <section className="card">
        <dl className="meta">
          <dt>Conversations</dt>
          <dd>{r.conversations}</dd>
          <dt>Provider</dt>
          <dd>
            {r.provider}
            {r.provider === 'mock' ? <div className="muted small">Deterministic rules, not a language model. Results show the workflow, not model quality.</div> : null}
          </dd>
          <dt>Requests</dt>
          <dd>
            {r.budget.usedRequests} of {r.budget.maxRequests}
          </dd>
          <dt>Tokens</dt>
          <dd>
            {(r.usage.inputTokens + r.usage.outputTokens).toLocaleString()} {r.usage.estimated ? <span className="muted small">(estimated)</span> : null}
          </dd>
          <dt>Created</dt>
          <dd>{formatDateTime(r.createdAt)}</dd>
          <dt>Finished</dt>
          <dd>{formatDateTime(r.finishedAt)}</dd>
          <dt>Taxonomy</dt>
          <dd>{r.taxonomyVersionId ? <Link to={`/analysis/taxonomies/${r.taxonomyVersionId}`}>Open topic explorer</Link> : 'not yet created'}</dd>
        </dl>
      </section>
      <section className="card" aria-labelledby="progress-title">
        <h2 id="progress-title">Progress</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Stage</th>
                <th scope="col">Tasks by status</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(tasks).map(([stage, byStatus]) => (
                <tr key={stage}>
                  <td>{stage === 'discover' ? 'Topic discovery' : stage === 'extract' ? 'Extraction and review' : stage}</td>
                  <td>
                    {Object.entries(byStatus)
                      .map(([status, n]) => `${status.replaceAll('_', ' ')} ${n}`)
                      .join(' · ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {r.usage.failedCalls > 0 ? <p className="muted small">{r.usage.failedCalls} provider calls failed and were retried or recorded.</p> : null}
      </section>
      <section className="card" aria-labelledby="summary-title">
        <h2 id="summary-title">Topics</h2>
        {!summary ? (
          <Empty title={ACTIVE.has(r.status) ? 'Results appear when the run finishes.' : 'No summary for this run.'} />
        ) : (
          <>
            <Counts
              items={[
                ['Analysed', summary.conversations],
                ['Accepted', summary.accepted],
                ['Needs review', summary.needsReview],
                ['Failed', summary.failed],
                ...(summary.deleted ? ([['Deleted since', summary.deleted]] as Array<[string, number]>) : []),
              ]}
            />
            <p className="muted small">
              Coverage {formatShare(summary.coverage)}: share of conversations given a topic other than “Unclassified”. Emerging means the count at least doubled between the two halves of
              {summary.window ? ` ${formatDateTime(summary.window.from)} – ${formatDateTime(summary.window.to)}` : ' the window'}, with at least five in the later half.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Topic</th>
                    <th scope="col">Conversations</th>
                    <th scope="col">Share</th>
                    <th scope="col">Conversations, 1st → 2nd half</th>
                    <th scope="col">Needs review</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.topics.map((t) => (
                    <tr key={t.key}>
                      <td>
                        {t.label} {t.emerging ? <span className="badge emerging" title="Its share of conversations rose between the two halves of this run, more than chance explains (corrected for the number of topics).">Rising share</span> : null}
                      </td>
                      <td>{t.conversations}</td>
                      <td>
                        <span className="bar" style={{ ['--share' as string]: t.share }} aria-hidden="true" /> {formatShare(t.share)}
                      </td>
                      <td>
                        {t.firstHalf} → {t.secondHalf}
                      </td>
                      <td>{t.needsReview}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
