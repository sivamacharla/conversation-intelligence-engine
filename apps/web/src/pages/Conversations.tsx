import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, type ConversationFilters } from '../api';
import { Empty, ErrorState, Loading, RedactedText } from '../components/States';
import { dayToIso, formatDateTime, totalRedactions } from '../format';
import { useOrgKey } from '../session';

const FILTER_KEYS = ['batchId', 'product', 'region', 'team', 'from', 'to', 'q'] as const;

function filtersFrom(params: URLSearchParams): ConversationFilters {
  const f: ConversationFilters = {};
  for (const key of FILTER_KEYS) {
    const value = params.get(key);
    if (value) f[key] = value;
  }
  return f;
}

function toApiFilters(f: ConversationFilters): ConversationFilters {
  return {
    ...f,
    from: f.from ? dayToIso(f.from) : undefined,
    to: f.to ? dayToIso(f.to, true) : undefined,
    q: f.q && f.q.trim().length >= 2 ? f.q.trim() : undefined,
  };
}

export function ConversationsPage() {
  const [params, setParams] = useSearchParams();
  const filters = filtersFrom(params);
  const [search, setSearch] = useState(filters.q ?? '');
  useEffect(() => setSearch(filters.q ?? ''), [filters.q]);

  const key = useOrgKey();
  const facets = useQuery({ queryKey: key('facets', filters.batchId), queryFn: () => api.facets(filters.batchId) });
  const apiFilters = toApiFilters(filters);
  const list = useInfiniteQuery({
    queryKey: key('conversations', apiFilters),
    queryFn: ({ pageParam }) => api.conversations(apiFilters, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  const set = (key: (typeof FILTER_KEYS)[number], value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    set('q', search.trim());
  };
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const active = FILTER_KEYS.some((k) => filters[k]);

  const facetSelect = (key: 'product' | 'region' | 'team', label: string, options?: Array<{ value: string | null; count: number }>) => (
    <label>
      <span>{label}</span>
      <select value={filters[key] ?? ''} onChange={(e) => set(key, e.target.value)}>
        <option value="">All</option>
        {options
          ?.filter((o) => o.value !== null)
          .map((o) => (
            <option key={o.value} value={o.value!}>
              {o.value} ({o.count})
            </option>
          ))}
      </select>
    </label>
  );

  return (
    <div className="stack">
      <div className="row">
        <h1>Conversations</h1>
        {facets.data ? <span className="muted">{facets.data.total.toLocaleString()} stored</span> : null}
      </div>
      {filters.batchId ? (
        <div className="state" role="note">
          Showing one batch only.{' '}
          <button type="button" className="link-button" onClick={() => set('batchId', '')}>
            Show all batches
          </button>
        </div>
      ) : null}
      <form className="filters card" onSubmit={onSearch} aria-label="Filter conversations">
        <label className="grow">
          <span>Search transcript text</span>
          <input type="search" value={search} minLength={2} maxLength={100} placeholder="for example: late fee" onChange={(e) => setSearch(e.target.value)} />
        </label>
        {facetSelect('product', 'Product', facets.data?.products)}
        {facetSelect('region', 'Region', facets.data?.regions)}
        {facetSelect('team', 'Team', facets.data?.teams)}
        <label>
          <span>From</span>
          <input type="date" value={filters.from ?? ''} onChange={(e) => set('from', e.target.value)} />
        </label>
        <label>
          <span>To</span>
          <input type="date" value={filters.to ?? ''} onChange={(e) => set('to', e.target.value)} />
        </label>
        <div className="filter-actions">
          <button type="submit" className="button">
            Search
          </button>
          {active ? (
            <button type="button" className="button ghost" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
              Clear
            </button>
          ) : null}
        </div>
      </form>

      {list.isPending ? <Loading /> : null}
      {list.error ? <ErrorState error={list.error} onRetry={() => void list.refetch()} /> : null}
      {list.data && !items.length ? (
        <Empty title={active ? 'No conversations match these filters' : 'No conversations yet'}>
          {active ? 'Try removing a filter.' : <Link to="/ingest">Upload a file to get started.</Link>}
        </Empty>
      ) : null}
      {items.length ? (
        <div className="table-wrap card flush">
          <table>
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Conversation</th>
                <th scope="col">Product</th>
                <th scope="col">Region</th>
                <th scope="col">Team</th>
                <th scope="col">Turns</th>
              </tr>
            </thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id}>
                  <td className="nowrap">{formatDateTime(c.startedAt, c.sourceTimezone)}</td>
                  <td>
                    <Link to={`/conversations/${c.id}`} className="mono">
                      {c.externalId}
                    </Link>
                    <div className="preview">
                      <RedactedText text={c.preview} />
                    </div>
                    {totalRedactions(c.redactions) ? <span className="muted small">{totalRedactions(c.redactions)} value(s) masked</span> : null}
                  </td>
                  <td>{c.product ?? <span className="muted">—</span>}</td>
                  <td>{c.region ?? <span className="muted">—</span>}</td>
                  <td>{c.team ?? <span className="muted">—</span>}</td>
                  <td>{c.segmentCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {list.hasNextPage ? (
        <button type="button" className="button secondary" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      ) : null}
    </div>
  );
}
