import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api } from '../api';
import { ErrorState, Loading, RedactedText } from '../components/States';
import { formatClock, formatDateTime } from '../format';
import { useOrgKey } from '../session';

const SPEAKER_LABEL: Record<string, string> = { agent: 'Agent', customer: 'Customer', system: 'System', unknown: 'Unknown speaker' };

export function ConversationDetailPage() {
  const { id = '' } = useParams();
  const key = useOrgKey();
  const query = useQuery({ queryKey: key('conversation', id), queryFn: () => api.conversation(id) });

  if (query.isPending) return <Loading />;
  if (query.error) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const c = query.data;
  const masked = Object.entries(c.redactions).filter(([, n]) => n > 0);

  return (
    <div className="stack">
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to="/conversations">Conversations</Link> / <span className="mono">{c.externalId}</span>
      </nav>
      <h1 className="mono">{c.externalId}</h1>
      <div className="detail-grid">
        <section className="card transcript" aria-labelledby="transcript-title">
          <h2 id="transcript-title">Transcript</h2>
          <p className="muted small">
            Stored text has already been masked. <mark className="redaction">[TYPE]</mark> marks a value removed before storage.
          </p>
          <ol className="segments">
            {c.segments.map((s) => (
              <li key={s.id} className={`segment speaker-${s.speaker}`}>
                <div className="segment-head">
                  <span className="speaker">{SPEAKER_LABEL[s.speaker] ?? s.speaker}</span>
                  {s.speakerLabel && s.speaker === 'unknown' ? <span className="muted small">“{s.speakerLabel}”</span> : null}
                  {formatClock(s.startMs) ? <span className="muted small">{formatClock(s.startMs)}</span> : null}
                  <span className="muted small offsets" title="Character offsets into the stored transcript">
                    #{s.index} · {s.charStart}–{s.charEnd}
                  </span>
                </div>
                <p>
                  <RedactedText text={s.text} spans={s.redactions} />
                </p>
              </li>
            ))}
          </ol>
        </section>
        <aside className="card" aria-labelledby="prov-title">
          <h2 id="prov-title">Details and provenance</h2>
          <dl className="meta">
            <dt>Started</dt>
            <dd>
              {formatDateTime(c.startedAt, c.sourceTimezone)}
              <div className="muted small">source zone: {c.sourceTimezone ?? 'unknown'}</div>
            </dd>
            <dt>Product</dt>
            <dd>{c.product ?? '—'}</dd>
            <dt>Region</dt>
            <dd>{c.region ?? '—'}</dd>
            <dt>Team</dt>
            <dd>{c.team ?? '—'}</dd>
            <dt>Channel</dt>
            <dd>{c.channel ?? '—'}</dd>
            <dt>Segments</dt>
            <dd>
              {c.segmentCount} ({c.charCount.toLocaleString()} characters)
            </dd>
            <dt>Masked values</dt>
            <dd>{masked.length ? masked.map(([k, n]) => `${k} ×${n}`).join(', ') : 'none'}</dd>
            <dt>Batch</dt>
            <dd>
              <Link to={`/batches/${c.batchId}`}>Open batch</Link>
            </dd>
            <dt>Content hash</dt>
            <dd>
              <code className="small break">{c.contentHash}</code>
            </dd>
            <dt>Versions</dt>
            <dd>
              <code className="small">
                {c.versions.schema} · {c.versions.redaction}
              </code>
            </dd>
            <dt>Stored</dt>
            <dd>{formatDateTime(c.createdAt)}</dd>
          </dl>
        </aside>
      </div>
    </div>
  );
}
