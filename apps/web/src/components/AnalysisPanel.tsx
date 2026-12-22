import type { ExtractionDto } from '@cie/contracts';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../api';
import { describeReason, FIELD_LABELS } from '../format';
import { FeedbackButtons } from './Feedback';
import { useOrgKey } from '../session';
import { ErrorState, Loading } from './States';

export interface EvidenceFocus {
  segmentId: string;
  start: number;
  end: number;
  quote: string;
}

const REVIEW_LABEL = { accepted: 'Accepted', needs_review: 'Needs review', rejected: 'Rejected' } as const;

/**
 * The newest extraction for a conversation. Every value is shown with its review state and the
 * exact quotes that support it; choosing a quote highlights it in the transcript.
 */
export function AnalysisPanel({ conversationId, onFocus }: { conversationId: string; onFocus: (focus: EvidenceFocus) => void }) {
  const key = useOrgKey();
  const query = useQuery({ queryKey: key('extraction', conversationId), queryFn: () => api.extraction(conversationId), retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2 });

  if (query.isPending) return <Loading label="Loading analysis…" />;
  if (query.error instanceof ApiError && query.error.status === 404) return <p className="muted">Not analysed yet. Start a run on the Analysis page.</p>;
  if (query.error) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const e: ExtractionDto = query.data;

  return (
    <div className="stack">
      <div className="row">
        <span className={`badge review-${e.status}`}>{e.status === 'accepted' ? 'All claims accepted' : 'Needs review'}</span>
        <span className="muted small">
          support {Math.round(e.support * 100)}% · model confidence {Math.round(e.confidence * 100)}% · critic rounds {e.rounds}
        </span>
      </div>
      {e.flags.length ? (
        <ul className="flags" aria-label="Flags">
          {e.flags.map((f) => (
            <li key={f} className={f === 'suspected_prompt_injection' ? 'warning' : ''}>
              {describeReason(f)}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="small">
        Topics:{' '}
        {e.topics.map((t, i) => (
          <span key={t.id}>
            {i ? ', ' : ''}
            {t.label}
            {t.rank === 0 ? ' (primary)' : ''}
          </span>
        ))}
      </p>
      <dl className="fields">
        {Object.entries(e.fields).map(([name, f]) => (
          <div key={name} className={`field review-${f.review}`}>
            <dt>
              {FIELD_LABELS[name] ?? name} <span className={`badge review-${f.review}`}>{REVIEW_LABEL[f.review]}</span>
            </dt>
            <dd>
              {f.status === 'not_mentioned' ? (
                <span className="muted">Not mentioned</span>
              ) : f.status === 'explicitly_none' ? (
                <span>Explicitly none</span>
              ) : (
                <strong>{f.value}</strong>
              )}
              {f.reasons.length ? (
                <ul className="reasons">
                  {f.reasons.map((r) => (
                    <li key={r}>{describeReason(r)}</li>
                  ))}
                </ul>
              ) : null}
              {f.evidence.length ? (
                <ul className="evidence" aria-label={`Evidence for ${FIELD_LABELS[name] ?? name}`}>
                  {f.evidence.map((q) => (
                    <li key={`${q.segmentId}:${q.start}`}>
                      <button type="button" className="quote" onClick={() => onFocus(q)} title={`Segment #${q.segmentIndex}, characters ${q.start}–${q.end}`}>
                        “{q.quote}”
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <FeedbackButtons target={{ targetType: 'extraction_field', targetId: e.id, field: name as 'intent' }} verdicts={['correct', 'incorrect']} allowCorrection />
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
