import type { GroupRateDto, RateDto, TopicTrendDto } from '@cie/contracts';
import { useId, useState, type ReactNode } from 'react';
import { formatPoints, formatRate, TREND_LABELS, WARNING_LABELS } from '../format';

/*
 * Charts follow one set of rules: a single validated hue for magnitude (--viz-series), gray for
 * context, intervals drawn as thin whiskers, text in text colours (never the series colour),
 * every value reachable without hovering (printed, or in the table view), and a tooltip on both
 * hover and keyboard focus.
 */

interface Tip {
  x: number;
  y: number;
  lines: string[];
}

function useTooltip() {
  const [tip, setTip] = useState<Tip | null>(null);
  const bind = (lines: string[]) => ({
    tabIndex: 0,
    onPointerMove: (e: React.PointerEvent<HTMLElement | SVGElement>) => {
      const host = (e.currentTarget as Element).closest('.viz')!.getBoundingClientRect();
      setTip({ x: e.clientX - host.left, y: e.clientY - host.top, lines });
    },
    onFocus: (e: React.FocusEvent<HTMLElement | SVGElement>) => {
      const host = (e.currentTarget as Element).closest('.viz')!.getBoundingClientRect();
      const r = (e.currentTarget as Element).getBoundingClientRect();
      setTip({ x: r.left - host.left + r.width / 2, y: r.top - host.top, lines });
    },
    onPointerLeave: () => setTip(null),
    onBlur: () => setTip(null),
  });
  const node = tip ? (
    <div className="viz-tip" role="tooltip" style={{ left: tip.x, top: tip.y }}>
      {/* The value leads; the label follows. Rendered as text, never as HTML. */}
      <strong>{tip.lines[0]}</strong>
      {tip.lines.slice(1).map((l, i) => (
        <span key={i}>{l}</span>
      ))}
    </div>
  ) : null;
  return { bind, node };
}

/** A card with a title, a one-line description of what is counted, and a chart/table switch. */
export function ChartCard({ title, subtitle, table, children }: { title: string; subtitle: ReactNode; table?: ReactNode; children: ReactNode }) {
  const [asTable, setAsTable] = useState(false);
  const id = useId();
  return (
    <section className="card viz-card" aria-labelledby={id}>
      <div className="viz-head">
        <div>
          <h3 id={id}>{title}</h3>
          <p className="muted small">{subtitle}</p>
        </div>
        {table ? (
          <button type="button" className="button ghost small" aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
            {asTable ? 'Show chart' : 'Show table'}
          </button>
        ) : null}
      </div>
      {asTable && table ? table : children}
    </section>
  );
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * One rate per named group, each with its interval, on a shared 0–100% scale, with the overall rate
 * as a dashed reference line. Groups below the minimum support are drawn in gray and not compared.
 */
export function RateList({ rows, overall, noun }: { rows: Array<{ label: string; rate: RateDto; versusRest?: GroupRateDto['versusRest']; warnings?: string[] }>; overall?: RateDto; noun: string }) {
  const { bind, node } = useTooltip();
  if (rows.length === 0) return <p className="muted small">No groups in this window.</p>;
  return (
    <div className="viz rate-list">
      {overall && overall.rate !== null ? (
        <p className="small muted rate-ref-key">
          <span className="ref-key" aria-hidden="true" /> Overall: {formatRate(overall)}, {overall.numerator} of {overall.denominator} {noun}
        </p>
      ) : null}
      <ul>
        {rows.map((r) => {
          const lines = [
            r.rate.rate === null ? 'No data' : formatRate(r.rate),
            `${r.label}: ${r.rate.numerator} of ${r.rate.denominator} ${noun}`,
            ...(r.versusRest && r.versusRest.difference !== null ? [`vs all other groups ${formatPoints(r.versusRest.difference)}${r.versusRest.pValue !== null ? `, p = ${r.versusRest.pValue.toFixed(3)}` : ''}${r.versusRest.significant ? ' (significant)' : ''}`] : []),
            ...(r.warnings ?? []).map((w) => WARNING_LABELS[w] ?? w),
          ];
          const muted = !r.rate.sufficient;
          return (
            <li key={r.label} className={muted ? 'insufficient' : ''} {...bind(lines)} aria-label={lines.join('. ')}>
              <span className="rate-name">
                {r.label}
                <span className="muted small"> n = {r.rate.denominator}</span>
              </span>
              <span className="rate-track" aria-hidden="true">
                {r.rate.rate !== null ? <span className="rate-bar" style={{ width: `${r.rate.rate * 100}%` }} /> : null}
                {r.rate.low !== null && r.rate.high !== null ? <span className="rate-ci" style={{ left: `${r.rate.low * 100}%`, width: `${(r.rate.high - r.rate.low) * 100}%` }} /> : null}
                {overall && overall.rate !== null ? <span className="rate-ref" style={{ left: `${overall.rate * 100}%` }} /> : null}
              </span>
              <span className="rate-value">{r.rate.rate === null ? '—' : pct(r.rate.rate)}</span>
              {r.warnings?.length || muted ? (
                <span className="rate-warnings">
                  {muted ? <span className="badge warn">Below minimum support</span> : null}
                  {(r.warnings ?? [])
                    .filter((w) => w !== 'below_minimum_support')
                    .map((w) => (
                      <span key={w} className={`badge ${w === 'reverses_within_strata' ? 'bad' : 'warn'}`}>
                        {WARNING_LABELS[w] ?? w}
                      </span>
                    ))}
                  {r.versusRest?.significant ? <span className="badge ok">Differs significantly from the rest</span> : null}
                </span>
              ) : r.versusRest?.significant ? (
                <span className="rate-warnings">
                  <span className="badge ok">Differs significantly from the rest</span>
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {node}
    </div>
  );
}

export function RateTable({ rows, noun }: { rows: Array<{ label: string; rate: RateDto; versusRest?: GroupRateDto['versusRest']; warnings?: string[] }>; noun: string }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Group</th>
            <th scope="col">Rate (95% interval)</th>
            <th scope="col">Count</th>
            <th scope="col">vs rest</th>
            <th scope="col">Warnings</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}>
              <th scope="row">{r.label}</th>
              <td>{formatRate(r.rate)}</td>
              <td>
                {r.rate.numerator} of {r.rate.denominator} {noun}
              </td>
              <td>{r.versusRest ? `${formatPoints(r.versusRest.difference)}${r.versusRest.pValue !== null ? ` (p = ${r.versusRest.pValue.toFixed(3)})` : ''}` : '—'}</td>
              <td>{(r.warnings ?? []).map((w) => WARNING_LABELS[w] ?? w).join('; ') || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TREND_ICON: Record<string, string> = { rising: '▲', falling: '▼', stable: '■', insufficient_data: '○' };

/**
 * Topic share in this window against the previous window of the same length: a gray dot for the
 * previous share, a blue dot and interval for this window. Whether it is called a trend comes from
 * the server's significance test, shown as a word and an icon, never as colour alone.
 */
export function TopicShift({ topics, drill }: { topics: TopicTrendDto[]; drill: (t: TopicTrendDto) => string | null }) {
  const { bind, node } = useTooltip();
  if (topics.length === 0) return <p className="muted small">No analysed conversations in this window.</p>;
  const max = Math.min(1, Math.max(0.05, ...topics.flatMap((t) => [t.current.share.high ?? 0, t.previous.share.rate ?? 0])) * 1.1);
  const x = (v: number) => `${(v / max) * 100}%`;
  return (
    <div className="viz topic-shift">
      <ul>
        {topics.map((t) => {
          const href = drill(t);
          const lines = [
            `${formatRate(t.current.share)} now, ${t.previous.share.rate === null ? '—' : pct(t.previous.share.rate)} before`,
            `${t.label}: ${t.current.count} conversations now (${t.current.verified} verified), ${t.previous.count} before`,
            `Change ${formatPoints(t.change.difference)}${t.change.pValue !== null ? `, p = ${t.change.pValue.toFixed(3)}` : ''}`,
            TREND_LABELS[t.trend] ?? t.trend,
          ];
          return (
            <li key={t.key} {...bind(lines)} aria-label={lines.join('. ')}>
              <span className="rate-name">
                {href ? <a href={href}>{t.label}</a> : t.label}
                <span className="muted small"> {t.current.count} now</span>
              </span>
              <span className="rate-track shift" aria-hidden="true">
                {t.previous.share.rate !== null && t.current.share.rate !== null ? (
                  <span className="shift-link" style={{ left: x(Math.min(t.previous.share.rate, t.current.share.rate)), width: `calc(${x(Math.abs(t.current.share.rate - t.previous.share.rate))})` }} />
                ) : null}
                {t.current.share.low !== null && t.current.share.high !== null ? <span className="rate-ci" style={{ left: x(t.current.share.low), width: `calc(${x(t.current.share.high - t.current.share.low)})` }} /> : null}
                {t.previous.share.rate !== null ? <span className="dot previous" style={{ left: x(t.previous.share.rate) }} /> : null}
                {t.current.share.rate !== null ? <span className="dot current" style={{ left: x(t.current.share.rate) }} /> : null}
              </span>
              <span className="rate-value">{t.current.share.rate === null ? '—' : pct(t.current.share.rate)}</span>
              <span className={`trend trend-${t.trend}`}>
                <span aria-hidden="true">{TREND_ICON[t.trend]}</span> {TREND_LABELS[t.trend]}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="viz-legend small muted">
        <span className="dot previous inline" aria-hidden="true" /> previous window <span className="dot current inline" aria-hidden="true" /> this window, with its 95% interval
      </p>
      {node}
    </div>
  );
}

export function TopicTable({ topics }: { topics: TopicTrendDto[] }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Topic</th>
            <th scope="col">This window</th>
            <th scope="col">Previous window</th>
            <th scope="col">Change</th>
            <th scope="col">Verified</th>
            <th scope="col">Trend</th>
          </tr>
        </thead>
        <tbody>
          {topics.map((t) => (
            <tr key={t.key}>
              <th scope="row">{t.label}</th>
              <td>
                {formatRate(t.current.share)} · {t.current.count}
              </td>
              <td>
                {formatRate(t.previous.share)} · {t.previous.count}
              </td>
              <td>
                {formatPoints(t.change.difference)}
                {t.change.pValue !== null ? ` (p = ${t.change.pValue.toFixed(3)})` : ''}
              </td>
              <td>{t.current.verified}</td>
              <td>{TREND_LABELS[t.trend]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Weekly conversation counts, one small chart per topic, all on the same scale so heights compare
 * across topics. Columns hover and focus for their week and count.
 */
export function WeeklyMultiples({ weekly, labels }: { weekly: Array<{ week: string; topic: string; count: number }>; labels: Map<string, string> }) {
  const { bind, node } = useTooltip();
  const weeks = [...new Set(weekly.map((w) => w.week))].sort();
  const topics = [...new Set(weekly.map((w) => w.topic))];
  if (weeks.length === 0) return <p className="muted small">No weekly data in this window.</p>;
  const max = Math.max(1, ...weekly.map((w) => w.count));
  const W = 240;
  const H = 72;
  const band = W / weeks.length;
  const bar = Math.min(24, Math.max(2, band - 2));
  const count = (topic: string, week: string) => weekly.find((w) => w.topic === topic && w.week === week)?.count ?? 0;
  const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return (
    <div className="viz multiples">
      {topics.map((topic) => {
        const label = labels.get(topic) ?? topic;
        const total = weeks.reduce((s, w) => s + count(topic, w), 0);
        return (
          <figure key={topic} className="multiple">
            <figcaption>
              <strong>{label}</strong> <span className="muted small">{total} in window</span>
            </figcaption>
            <svg viewBox={`0 0 ${W} ${H + 14}`} role="img" aria-label={`${label}: weekly conversations, ${weeks.map((w) => `${day(w)} ${count(topic, w)}`).join(', ')}`}>
              <line x1="0" x2={W} y1={H} y2={H} className="viz-axis" />
              {weeks.map((w, i) => {
                const c = count(topic, w);
                const h = (c / max) * (H - 4);
                const x0 = i * band + (band - bar) / 2;
                const r = Math.min(4, bar / 2, h);
                return (
                  <g key={w} {...bind([`${c} conversations`, `${label}, week of ${day(w)}`])} className="col">
                    {/* The hit target is the whole band, bigger than the column. */}
                    <rect x={i * band} y={0} width={band} height={H} className="viz-hit" />
                    {h > 0 ? <path className="viz-mark" d={`M${x0},${H} V${H - h + r} Q${x0},${H - h} ${x0 + r},${H - h} H${x0 + bar - r} Q${x0 + bar},${H - h} ${x0 + bar},${H - h + r} V${H} Z`} /> : null}
                  </g>
                );
              })}
              <text x="0" y={H + 12} className="viz-tick">
                {day(weeks[0]!)}
              </text>
              <text x={W} y={H + 12} className="viz-tick" textAnchor="end">
                {day(weeks.at(-1)!)}
              </text>
            </svg>
          </figure>
        );
      })}
      <p className="small muted multiples-scale">Same scale in every chart: tallest column = {max} conversations in a week.</p>
      {node}
    </div>
  );
}

export function WeeklyTable({ weekly, labels }: { weekly: Array<{ week: string; topic: string; count: number }>; labels: Map<string, string> }) {
  const weeks = [...new Set(weekly.map((w) => w.week))].sort();
  const topics = [...new Set(weekly.map((w) => w.topic))];
  return (
    <div className="table-scroll">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Week (UTC)</th>
            {topics.map((t) => (
              <th key={t} scope="col">
                {labels.get(t) ?? t}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((w) => (
            <tr key={w}>
              <th scope="row">{w.slice(0, 10)}</th>
              {topics.map((t) => (
                <td key={t}>{weekly.find((x) => x.topic === t && x.week === w)?.count ?? 0}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A headline number with what it counts and its denominator. */
export function StatTile({ label, value, detail }: { label: string; value: string; detail: ReactNode }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      <span className="muted small">{detail}</span>
    </div>
  );
}
