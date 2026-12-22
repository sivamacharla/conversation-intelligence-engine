import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, ApiError, type StartRunInput } from '../api';
import { Empty, ErrorState, Loading } from '../components/States';
import { formatDateTime, formatShare } from '../format';
import { useOrgKey, useSession } from '../session';

const RUN_STATUS: Record<string, string> = { queued: 'Queued', running: 'Running', succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Cancelled' };

export function RunStatusBadge({ status }: { status: string }) {
  return <span className={`badge run-${status}`}>{RUN_STATUS[status] ?? status}</span>;
}

type ScopeKind = 'latest' | 'batch';

function StartRunForm() {
  const key = useOrgKey();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const batches = useQuery({ queryKey: key('batches', 'for-analysis'), queryFn: () => api.batches() });
  const taxonomies = useQuery({ queryKey: key('taxonomies'), queryFn: () => api.taxonomies() });
  const [scope, setScope] = useState<ScopeKind>('latest');
  const [latest, setLatest] = useState(100);
  const [batchId, setBatchId] = useState('');
  const [taxonomyId, setTaxonomyId] = useState('');
  const [sampleSize, setSampleSize] = useState(60);
  const [maxTopics, setMaxTopics] = useState(12);
  const [criticRounds, setCriticRounds] = useState(1);
  const [maxRequests, setMaxRequests] = useState(1500);
  // One key per distinct submission: a retry of the same form reuses it, so it cannot start a second run.
  const [submission, setSubmission] = useState<{ body: string; key: string } | null>(null);

  const start = useMutation({
    mutationFn: ({ body, idempotencyKey }: { body: StartRunInput; idempotencyKey: string }) => api.startRun(body, idempotencyKey),
    onSuccess: (result) => {
      setSubmission(null);
      void queryClient.invalidateQueries({ queryKey: key('runs') });
      void navigate(`/analysis/runs/${result.run.id}`);
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    const body: StartRunInput = {
      scope: scope === 'batch' ? { batchId } : { latest },
      ...(taxonomyId ? { taxonomyVersionId: taxonomyId } : {}),
      options: { sampleSize, maxTopics, criticRounds },
      budget: { maxRequests },
    };
    const serialized = JSON.stringify(body);
    const idempotencyKey = submission?.body === serialized ? submission.key : crypto.randomUUID();
    setSubmission({ body: serialized, key: idempotencyKey });
    start.mutate({ body, idempotencyKey });
  }

  const usable = (batches.data?.items ?? []).filter((b) => b.counts.accepted > 0);
  return (
    <form className="card stack" onSubmit={submit} aria-labelledby="start-title">
      <h2 id="start-title">Start an analysis run</h2>
      <p className="muted small">
        Runs discover topics from a stratified sample, then extract evidence-backed facts from every conversation in scope and have a critic check each one. Work runs in the background worker.
      </p>
      <fieldset className="inline">
        <legend>Conversations</legend>
        <label>
          <input type="radio" name="scope" checked={scope === 'latest'} onChange={() => setScope('latest')} /> Most recent
        </label>
        <input aria-label="Number of recent conversations" type="number" min={1} max={500} value={latest} disabled={scope !== 'latest'} onChange={(e) => setLatest(Number(e.target.value))} />
        <label>
          <input type="radio" name="scope" checked={scope === 'batch'} onChange={() => setScope('batch')} /> From a batch
        </label>
        <select aria-label="Batch" value={batchId} disabled={scope !== 'batch'} onChange={(e) => setBatchId(e.target.value)}>
          <option value="">Choose a batch…</option>
          {usable.map((b) => (
            <option key={b.id} value={b.id}>
              {b.fileName ?? b.id} ({b.counts.accepted})
            </option>
          ))}
        </select>
      </fieldset>
      <label>
        Taxonomy
        <select value={taxonomyId} onChange={(e) => setTaxonomyId(e.target.value)}>
          <option value="">Discover a new taxonomy</option>
          {(taxonomies.data?.items ?? []).filter((t) => t.status === 'active').map((t) => (
            <option key={t.id} value={t.id}>
              Reuse version {t.version} ({t.topicCount} topics)
            </option>
          ))}
        </select>
      </label>
      <div className="inline">
        <label>
          Sample size
          <input type="number" min={5} max={200} value={sampleSize} disabled={Boolean(taxonomyId)} onChange={(e) => setSampleSize(Number(e.target.value))} />
        </label>
        <label>
          Max topics
          <input type="number" min={2} max={20} value={maxTopics} disabled={Boolean(taxonomyId)} onChange={(e) => setMaxTopics(Number(e.target.value))} />
        </label>
        <label>
          Critic rounds
          <input type="number" min={0} max={3} value={criticRounds} onChange={(e) => setCriticRounds(Number(e.target.value))} />
        </label>
        <label>
          Request budget
          <input type="number" min={1} max={5000} value={maxRequests} onChange={(e) => setMaxRequests(Number(e.target.value))} />
        </label>
      </div>
      {start.error ? <ErrorState error={start.error} /> : null}
      <div>
        <button type="submit" className="button" disabled={start.isPending || (scope === 'batch' && !batchId)}>
          {start.isPending ? 'Starting…' : start.error instanceof ApiError && start.error.status >= 500 ? 'Retry' : 'Start run'}
        </button>
      </div>
    </form>
  );
}

export function AnalysisPage() {
  const key = useOrgKey();
  const { can } = useSession();
  const runs = useInfiniteQuery({
    queryKey: key('runs'),
    queryFn: ({ pageParam }) => api.analysisRuns(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: (q) => (q.state.data?.pages.some((p) => p.items.some((r) => r.status === 'queued' || r.status === 'running')) ? 2_000 : false),
  });
  const taxonomies = useQuery({ queryKey: key('taxonomies'), queryFn: () => api.taxonomies() });
  const rows = runs.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="stack">
      <h1>Analysis</h1>
      {can('analysis:run') ? <StartRunForm /> : <p className="muted">Your role can view analysis results but not start runs.</p>}
      <section className="card" aria-labelledby="runs-title">
        <h2 id="runs-title">Runs</h2>
        {runs.isPending ? <Loading /> : runs.error ? <ErrorState error={runs.error} onRetry={() => void runs.refetch()} /> : rows.length === 0 ? (
          <Empty title="No runs yet." />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Started</th>
                  <th scope="col">Status</th>
                  <th scope="col">Conversations</th>
                  <th scope="col">Provider</th>
                  <th scope="col">Requests</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link to={`/analysis/runs/${r.id}`}>{formatDateTime(r.createdAt)}</Link>
                    </td>
                    <td>
                      <RunStatusBadge status={r.status} />
                    </td>
                    <td>{r.conversations}</td>
                    <td>{r.provider}</td>
                    <td>
                      {r.budget.usedRequests} / {r.budget.maxRequests}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {runs.hasNextPage ? (
          <button type="button" className="button secondary" onClick={() => void runs.fetchNextPage()} disabled={runs.isFetchingNextPage}>
            Load more
          </button>
        ) : null}
      </section>
      <section className="card" aria-labelledby="tax-title">
        <h2 id="tax-title">Taxonomies</h2>
        {taxonomies.isPending ? <Loading /> : taxonomies.error ? <ErrorState error={taxonomies.error} /> : (taxonomies.data?.items.length ?? 0) === 0 ? (
          <Empty title="No taxonomy yet.">A run without a chosen taxonomy discovers one.</Empty>
        ) : (
          <ul className="plain">
            {taxonomies.data.items.map((t) => (
              <li key={t.id}>
                <Link to={`/analysis/taxonomies/${t.id}`}>Version {t.version}</Link> · {t.topicCount} topics · sample {t.sampleSize}
                {t.sampleCoverage !== null ? ` (${formatShare(t.sampleCoverage)} cited)` : ''} · {formatDateTime(t.createdAt)}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
