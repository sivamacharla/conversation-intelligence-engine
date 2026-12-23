import { useQuery } from '@tanstack/react-query';
import results from '../../../../docs/evaluation/results.json';
import { api } from '../api';
import { ErrorState, Loading } from '../components/States';
import { formatRate } from '../format';
import { useOrgKey } from '../session';

const pct = (x: number | null) => (x === null ? '—' : `${(x * 100).toFixed(1)}%`);
const FIELDS = ['sentiment', 'resolution', 'urgency', 'product'] as const;

/**
 * How good the extraction is, measured two ways: against labelled test conversations (the report in
 * the repository, fixed at build time) and by what people said about real outputs in this
 * organization. Every figure says what it was measured with.
 */
export function QualityPage() {
  const { sets, claims } = results;
  return (
    <div className="stack">
      <header className="page-head">
        <h1>Quality</h1>
        <p className="muted">{sets[0]!.disclaimer}</p>
      </header>
      <section className="card stack" aria-labelledby="sets-title">
        <h2 id="sets-title">Against labelled conversations</h2>
        <p className="small">
          <span className="badge warn">Labels not reviewed by a person</span> The labels were drafted by an AI assistant. Rules and prompts were worked on with the development sets. The final set was written after they were finished, so its figures are the fair ones.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Measure</th>
                {sets.map((s) => (
                  <th scope="col" key={s.dataset.path}>
                    {s.dataset.path.split('/').at(-1)!.replace('.jsonl', '')}
                    <div className="small">
                      {s.dataset.purpose}, {s.dataset.cases} cases
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <Row name="All labels right" cell={(m) => formatRate(m.semanticCorrectness)} />
              <Row name="Topic right" cell={(m) => formatRate(m.topicAccuracy)} />
              {FIELDS.map((f) => (
                <Row key={f} name={`${f[0]!.toUpperCase()}${f.slice(1)}: precision / recall / F1`} cell={(m) => `${pct(m.fields[f].precision)} / ${pct(m.fields[f].recall)} / ${pct(m.fields[f].f1)}`} />
              ))}
              <Row name="Says nothing when the call does not say" cell={(m) => pct(m.micro.abstentionAccuracy)} />
              <Row name="Accepted but wrong" cell={(m) => `${pct(m.wrongRate.rate)} (${m.wrongRate.wrong} of ${m.wrongRate.accepted})`} />
              <Row name="Of those, not in the call at all" cell={(m) => String(m.hallucinationRate.hallucinated)} />
              <Row name="Held for a person" cell={(m) => `${m.review.held} of ${m.review.claims}`} />
              <Row name="Quotes found in the transcript" cell={(m) => `${m.grounding.grounded} of ${m.grounding.spans}`} />
            </tbody>
          </table>
        </div>
        <p className="small muted">Ranges are 95% intervals. With this few cases they are wide.</p>
      </section>
      <section className="card" aria-labelledby="claims-title">
        <h2 id="claims-title">Statements in chat answers</h2>
        <p>
          {claims.falseAccepts.length} of {claims.unsupported} unsupported statements were accepted, and {claims.written.total - claims.written.rejected} of {claims.written.total} sentences written from the data passed the same check.
        </p>
        <p className="small muted">
          The set covers wrong products and periods, invented numbers, unsupported causes, rankings, trends and citations. True statements in a model’s own words are refused too ({claims.truePara.rejected} of {claims.truePara.total}): the server writes every sentence itself.
        </p>
      </section>
      <PeopleSay />
    </div>
  );
}

function Row({ name, cell }: { name: string; cell: (m: (typeof results.sets)[number]['metrics']) => string }) {
  return (
    <tr>
      <th scope="row">{name}</th>
      {results.sets.map((s) => (
        <td key={s.dataset.path}>{cell(s.metrics)}</td>
      ))}
    </tr>
  );
}

function PeopleSay() {
  const key = useOrgKey();
  const quality = useQuery({ queryKey: key('feedback-summary'), queryFn: () => api.feedbackSummary() });
  return (
    <section className="card" aria-labelledby="quality-title">
      <h2 id="quality-title">Quality by version (from people’s feedback)</h2>
      <p className="small muted">Share of feedback marking an output correct or helpful, per prompt and model version. Nothing is retrained automatically; this is for people deciding which version to keep.</p>
      {quality.isPending ? (
        <Loading />
      ) : quality.error ? (
        <ErrorState error={quality.error} onRetry={() => void quality.refetch()} />
      ) : quality.data.groups.length === 0 ? (
        <p className="muted small">No feedback yet.</p>
      ) : (
        <div className="table-wrap">
          <table>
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
        </div>
      )}
    </section>
  );
}
