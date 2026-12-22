import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api } from '../api';
import { Counts, Empty, ErrorState, Loading, StatusBadge } from '../components/States';
import { formatBytes, formatDateTime } from '../format';
import { RejectionTable } from './Ingest';
import { useOrgKey } from '../session';

export function BatchDetailPage() {
  const { id = '' } = useParams();
  const key = useOrgKey();
  const batch = useQuery({ queryKey: key('batch', id), queryFn: () => api.batch(id) });
  const rejections = useInfiniteQuery({
    queryKey: key('rejections', id),
    queryFn: ({ pageParam }) => api.rejections(id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: batch.isSuccess,
  });

  if (batch.isPending) return <Loading />;
  if (batch.error) return <ErrorState error={batch.error} onRetry={() => void batch.refetch()} />;
  const b = batch.data;
  const rows = rejections.data?.pages.flatMap((p) => p.items) ?? [];
  const redactions = Object.entries(b.redactions).filter(([, n]) => n > 0);

  return (
    <div className="stack">
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to="/ingest">Ingestion</Link> / <span>{b.fileName ?? b.id}</span>
      </nav>
      <div className="row">
        <h1>{b.fileName ?? 'Batch'}</h1>
        <StatusBadge status={b.status} />
      </div>
      {b.error ? (
        <div className="state error" role="alert">
          <strong>{b.error.message}</strong>
          <code className="small">{b.error.code}</code>
        </div>
      ) : null}
      <section className="card">
        <Counts
          items={[
            ['Rows', b.counts.totalRows],
            ['Accepted', b.counts.accepted],
            ['Duplicates', b.counts.duplicates],
            ['Rejected', b.counts.rejected],
            ['Segments', b.counts.segments],
          ]}
        />
        <dl className="meta">
          <dt>Format</dt>
          <dd>{b.format?.toUpperCase() ?? '—'}</dd>
          <dt>Size</dt>
          <dd>{formatBytes(b.byteSize)}</dd>
          <dt>SHA-256</dt>
          <dd>
            <code className="small">{b.fileSha256 ?? '—'}</code>
          </dd>
          <dt>Uploaded by</dt>
          <dd>{b.createdBy?.email ?? 'system'}</dd>
          <dt>Created</dt>
          <dd>{formatDateTime(b.createdAt)}</dd>
          <dt>Completed</dt>
          <dd>{formatDateTime(b.completedAt)}</dd>
          <dt>Versions</dt>
          <dd>
            <code className="small">
              {b.versions.schema} · {b.versions.parser} · {b.versions.redaction}
            </code>
          </dd>
          <dt>Masked values</dt>
          <dd>{redactions.length ? redactions.map(([k, n]) => `${k} ×${n}`).join(', ') : 'none'}</dd>
        </dl>
        {b.counts.accepted > 0 ? <Link to={`/conversations?batchId=${b.id}`}>View {b.counts.accepted} conversations</Link> : null}
      </section>
      <section className="card" aria-labelledby="rej-title">
        <h2 id="rej-title">Rejected rows</h2>
        <p className="muted small">Reasons describe the rule a row broke. Row content is never echoed back.</p>
        {rejections.isPending ? <Loading /> : null}
        {rejections.error ? <ErrorState error={rejections.error} onRetry={() => void rejections.refetch()} /> : null}
        {rejections.data && !rows.length ? <Empty title="No rejected rows" /> : null}
        {rows.length ? <RejectionTable rows={rows} /> : null}
        {rejections.hasNextPage ? (
          <button type="button" className="button secondary" onClick={() => void rejections.fetchNextPage()} disabled={rejections.isFetchingNextPage}>
            Load more
          </button>
        ) : null}
      </section>
    </div>
  );
}
