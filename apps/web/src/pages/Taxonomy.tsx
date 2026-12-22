import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router';
import { api } from '../api';
import { Empty, ErrorState, Loading } from '../components/States';
import { formatDateTime, formatShare } from '../format';
import { useOrgKey } from '../session';

export function TaxonomyPage() {
  const { id = '' } = useParams();
  const key = useOrgKey();
  const [params, setParams] = useSearchParams();
  const taxonomy = useQuery({ queryKey: key('taxonomy', id), queryFn: () => api.taxonomy(id) });
  const selected = params.get('topic') ?? taxonomy.data?.topics[0]?.id ?? '';
  const conversations = useInfiniteQuery({
    queryKey: key('topic-conversations', selected),
    queryFn: ({ pageParam }) => api.topicConversations(selected, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: Boolean(selected),
  });

  if (taxonomy.isPending) return <Loading />;
  if (taxonomy.error) return <ErrorState error={taxonomy.error} onRetry={() => void taxonomy.refetch()} />;
  const t = taxonomy.data;
  const topic = t.topics.find((x) => x.id === selected);
  const rows = conversations.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="stack">
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to="/analysis">Analysis</Link> / <span>Taxonomy version {t.version}</span>
      </nav>
      <h1>Topic explorer</h1>
      <p className="muted small">
        Version {t.version} · discovered from a stratified sample of {t.sampleSize} conversations
        {t.sampleCoverage !== null ? `, ${formatShare(t.sampleCoverage)} of which are cited as evidence` : ''} · {formatDateTime(t.createdAt)}
      </p>
      <div className="detail-grid">
        <section className="card" aria-labelledby="topics-title">
          <h2 id="topics-title">Topics</h2>
          <ul className="topic-list">
            {t.topics.map((x) => (
              <li key={x.id}>
                <button type="button" className={`topic ${x.id === selected ? 'active' : ''}`} aria-pressed={x.id === selected} onClick={() => setParams({ topic: x.id })}>
                  <span>{x.label}</span>
                  <span className="muted small">{x.conversations}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section className="card" aria-labelledby="topic-title">
          <h2 id="topic-title">{topic?.label ?? 'Topic'}</h2>
          {topic ? <p className="muted">{topic.description}</p> : null}
          {conversations.isPending && selected ? <Loading /> : conversations.error ? <ErrorState error={conversations.error} /> : rows.length === 0 ? (
            <Empty title="No conversations have this topic yet." />
          ) : (
            <table>
              <thead>
                <tr>
                  <th scope="col">Conversation</th>
                  <th scope="col">Issue (as extracted)</th>
                  <th scope="col">Review</th>
                  <th scope="col">Started</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.extractionId}>
                    <td>
                      <Link className="mono" to={`/conversations/${c.conversationId}#analysis`}>
                        {c.externalId}
                      </Link>
                      {c.rank > 0 ? <span className="muted small"> (secondary)</span> : null}
                    </td>
                    <td>{c.issue ?? <span className="muted">—</span>}</td>
                    <td>
                      <span className={`badge review-${c.status}`}>{c.status === 'accepted' ? 'Accepted' : 'Needs review'}</span>
                    </td>
                    <td>{formatDateTime(c.startedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {conversations.hasNextPage ? (
            <button type="button" className="button secondary" onClick={() => void conversations.fetchNextPage()} disabled={conversations.isFetchingNextPage}>
              Load more
            </button>
          ) : null}
        </section>
      </div>
    </div>
  );
}
