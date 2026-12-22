import type { IntelligenceOverviewDto, TopicTrendDto } from '@cie/contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api, ApiError, type OverviewFilters } from '../api';
import { ChartCard, RateList, RateTable, StatTile, TopicShift, TopicTable, WeeklyMultiples, WeeklyTable } from '../components/Charts';
import { Empty, ErrorState, Loading } from '../components/States';
import { formatDateTime, formatRate } from '../format';
import { useOrgKey } from '../session';

const PRESETS = [
  { days: 30, label: 'Last 30 days of data' },
  { days: 90, label: 'Last 90 days of data' },
  { days: 180, label: 'Last 180 days of data' },
] as const;
const DAY = 86_400_000;

/** The window ends just after the newest conversation, so presets show data even for older uploads. */
function windowFor(latest: string, days: number): { from: string; to: string } {
  const to = new Date(Date.parse(latest) + 1);
  return { from: new Date(to.getTime() - days * DAY).toISOString(), to: to.toISOString() };
}
const toDay = (iso: string) => iso.slice(0, 10);

export function InsightsPage() {
  const key = useOrgKey();
  const [params, setParams] = useSearchParams();
  const facets = useQuery({ queryKey: key('facets', 'insights'), queryFn: () => api.facets() });
  const latest = facets.data?.dateRange.max ?? null;
  const preset = Number(params.get('days') ?? 90);
  const filters: OverviewFilters | null = useMemo(() => {
    if (!latest) return null;
    const custom = params.get('from') && params.get('to');
    const w = custom ? { from: new Date(params.get('from')!).toISOString(), to: new Date(Date.parse(params.get('to')!) + DAY).toISOString() } : windowFor(latest, preset);
    return {
      ...w,
      minSupport: Number(params.get('minSupport') ?? 10),
      ...(params.get('product') ? { product: params.get('product')! } : {}),
      ...(params.get('region') ? { region: params.get('region')! } : {}),
    };
  }, [latest, preset, params]);
  const overview = useQuery({ queryKey: key('overview', filters), queryFn: () => api.overview(filters!), enabled: filters !== null, placeholderData: keepPreviousData, retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2 });

  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) if (v === null || v === '') next.delete(k);
    else next.set(k, v);
    setParams(next, { replace: true });
  };

  if (facets.isPending) return <Loading label="Loading data range…" />;
  if (facets.error) return <ErrorState error={facets.error} onRetry={() => void facets.refetch()} />;
  if (!latest) return <Empty title="No conversations yet">Upload a file on the Ingestion page, then run an analysis.</Empty>;

  return (
    <div className="stack">
      <header className="page-head">
        <h1>Insights</h1>
        <p className="muted">Exact counts from the database. Every rate shows its numerator, denominator and 95% interval; comparisons below the minimum support are not made.</p>
      </header>

      <form className="filters" aria-label="Filters" onSubmit={(e) => e.preventDefault()}>
        <fieldset className="presets">
          <legend className="visually-hidden">Time window</legend>
          {PRESETS.map((p) => (
            <button key={p.days} type="button" className="button ghost small" aria-pressed={!params.get('from') && preset === p.days} onClick={() => set({ days: String(p.days), from: null, to: null })}>
              {p.label}
            </button>
          ))}
        </fieldset>
        <label className="small">
          From
          <input type="date" value={params.get('from') ?? toDay(filters!.from)} max={toDay(latest)} onChange={(e) => set({ from: e.target.value, to: params.get('to') ?? toDay(new Date(Date.parse(filters!.to) - DAY).toISOString()) })} />
        </label>
        <label className="small">
          To
          <input type="date" value={params.get('to') ?? toDay(new Date(Date.parse(filters!.to) - DAY).toISOString())} onChange={(e) => set({ to: e.target.value, from: params.get('from') ?? toDay(filters!.from) })} />
        </label>
        <label className="small">
          Product
          <select value={params.get('product') ?? ''} onChange={(e) => set({ product: e.target.value })}>
            <option value="">All products</option>
            {facets.data.products.flatMap((p) => (p.value === null ? [] : [p.value])).map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="small">
          Region
          <select value={params.get('region') ?? ''} onChange={(e) => set({ region: e.target.value })}>
            <option value="">All regions</option>
            {facets.data.regions.flatMap((r) => (r.value === null ? [] : [r.value])).map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="small">
          Minimum support
          <input type="number" min={1} max={10000} value={params.get('minSupport') ?? 10} onChange={(e) => set({ minSupport: e.target.value })} />
        </label>
      </form>

      {overview.isPending ? <Loading label="Counting…" /> : overview.error ? <ErrorState error={overview.error} onRetry={() => void overview.refetch()} /> : <Overview data={overview.data} refetching={overview.isPlaceholderData} />}
    </div>
  );
}

function Overview({ data, refetching }: { data: IntelligenceOverviewDto; refetching: boolean }) {
  const labels = new Map(data.topics.map((t) => [t.key, t.label]));
  const drill = (t: TopicTrendDto) => (t.topicId ? `/analysis/taxonomies/${encodeURIComponent(data.query.taxonomyVersionId)}?topic=${encodeURIComponent(t.topicId)}` : null);
  const [resolutionBy, setResolutionBy] = useState<'byProduct' | 'byRegion' | 'byTopic'>('byProduct');
  const [complaintsBy, setComplaintsBy] = useState<'byProduct' | 'byRegion'>('byProduct');
  const c = data.coverage;
  const topicRows = (rows: IntelligenceOverviewDto['resolution']['byTopic']) => rows.map((r) => ({ ...r, label: labels.get(r.group) ?? r.group }));
  const resolutionRows = resolutionBy === 'byTopic' ? topicRows(data.resolution.byTopic) : data.resolution[resolutionBy].map((r) => ({ ...r, label: r.group }));
  const complaintRows = data.complaints[complaintsBy].map((r) => ({ ...r, label: r.group }));
  const sentimentRows = data.sentiment.distribution.map((d) => ({ label: d.value, rate: d.share }));

  return (
    <div className={`stack ${refetching ? 'refetching' : ''}`} aria-busy={refetching}>
      <p className="small muted">
        {formatDateTime(data.query.from)} to {formatDateTime(data.query.to)}, compared with {formatDateTime(data.query.previousFrom)} to {formatDateTime(data.query.previousTo)}
        {data.query.product ? ` · product ${data.query.product}` : ''}
        {data.query.region ? ` · region ${data.query.region}` : ''} · minimum support {data.query.minSupport}
      </p>
      <div className="stats" role="list">
        <StatTile label="Conversations in window" value={String(c.population)} detail="From upload metadata (a fact)" />
        <StatTile label="Analysed" value={String(c.analysed)} detail={`${formatRate(c.analysedShare)} of ${c.population}`} />
        <StatTile label="Primary topic verified" value={formatRate(c.verifiedTopicShare)} detail={`${c.verifiedTopicShare.numerator} of ${c.analysed} analysed, critic-checked evidence`} />
        <StatTile label="Needs review" value={String(c.needsReview)} detail="Has at least one unverified claim" />
      </div>
      {c.population === 0 ? <Empty title="No conversations in this window">Choose a wider window.</Empty> : null}

      <aside className="card basis" aria-label="How to read these numbers">
        <strong>How to read these numbers</strong>
        <ul className="small">
          <li>
            <span className="badge basis-metadata">Fact</span> time, product and region come from the uploaded data.
          </li>
          <li>
            <span className="badge basis-verified">Verified</span> a model classification whose quoted evidence the critic checked.
          </li>
          <li>
            <span className="badge basis-all">Unverified included</span> topic counts include classifications nobody checked; treat them as estimates.
          </li>
          <li>A trend is called only when the change is statistically significant with enough conversations in both windows; anything else is a hypothesis.</li>
          {data.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </aside>

      <ChartCard title="Topics: this window against the previous one" subtitle={<>Share of {c.analysed} analysed conversations. <span className="badge basis-all">Unverified included</span></>} table={<TopicTable topics={data.topics} />}>
        <TopicShift topics={data.topics} drill={drill} />
      </ChartCard>

      <ChartCard title="Conversations per week, by topic" subtitle="Top topics in this window; weeks start Monday (UTC). The first and last weeks can be partial, so they can look lower than they are." table={<WeeklyTable weekly={data.weekly} labels={labels} />}>
        <WeeklyMultiples weekly={data.weekly} labels={labels} />
      </ChartCard>

      <ChartCard
        title="Resolution rate"
        subtitle={<>Resolved, of conversations with a verified resolution outcome. <span className="badge basis-verified">Verified</span></>}
        table={<RateTable rows={resolutionRows} noun="with a verified outcome" />}
      >
        <Tabs value={resolutionBy} onChange={setResolutionBy} options={[['byProduct', 'By product'], ['byRegion', 'By region'], ['byTopic', 'By topic']]} label="Group resolution by" />
        <RateList rows={resolutionRows} overall={data.resolution.overall} noun="with a verified outcome" />
      </ChartCard>

      <ChartCard title="Product complaints" subtitle={<>{data.complaints.definition} <span className="badge basis-verified">Verified</span></>} table={<RateTable rows={complaintRows} noun="eligible conversations" />}>
        <Tabs value={complaintsBy} onChange={setComplaintsBy} options={[['byProduct', 'By product'], ['byRegion', 'By region']]} label="Group complaints by" />
        <RateList rows={complaintRows} overall={data.complaints.overall} noun="eligible conversations" />
      </ChartCard>

      <ChartCard
        title="Sentiment"
        subtitle={<>Of {data.sentiment.claims} verified sentiment claims ({data.sentiment.unverifiedClaims} unverified claims are left out). <span className="badge basis-verified">Verified</span></>}
        table={<RateTable rows={sentimentRows} noun="verified claims" />}
      >
        <RateList rows={sentimentRows} noun="verified claims" />
      </ChartCard>
    </div>
  );
}

function Tabs<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: Array<[T, string]>; label: string }) {
  return (
    <div className="tabs" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" className="button ghost small" aria-pressed={value === v} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}
