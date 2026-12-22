import type { FeedbackBody } from '@cie/contracts';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../api';

type Verdict = FeedbackBody['verdict'];
type Target = Pick<FeedbackBody, 'targetType' | 'targetId' | 'field'>;

const LABELS: Record<Verdict, string> = { correct: 'Correct', incorrect: 'Incorrect', unsupported: 'Not supported by the data', helpful: 'Helpful' };

/**
 * Feedback on one output. It is stored with the prompt and model version that produced the output,
 * for people comparing versions; nothing is retrained or changed automatically.
 */
export function FeedbackButtons({ target, verdicts, allowCorrection = false }: { target: Target; verdicts: Verdict[]; allowCorrection?: boolean }) {
  const [chosen, setChosen] = useState<Verdict | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const [value, setValue] = useState('');
  const send = useMutation({ mutationFn: (body: FeedbackBody) => api.feedback(body), onSuccess: (_d, body) => setChosen(body.verdict) });

  function pick(verdict: Verdict) {
    if (verdict === 'incorrect' && allowCorrection) {
      setCorrecting(true);
      return;
    }
    send.mutate({ ...target, verdict });
  }
  function submitCorrection(event: FormEvent) {
    event.preventDefault();
    setCorrecting(false);
    send.mutate({ ...target, verdict: 'incorrect', ...(value.trim() ? { correctedValue: value.trim() } : {}) });
  }

  return (
    <div className="feedback" role="group" aria-label="Feedback">
      {verdicts.map((v) => (
        <button key={v} type="button" className="button ghost small" aria-pressed={chosen === v} disabled={send.isPending} onClick={() => pick(v)}>
          {LABELS[v]}
        </button>
      ))}
      {correcting ? (
        <form className="row" onSubmit={submitCorrection}>
          <label className="small">
            Correct value (optional)
            <input value={value} maxLength={300} onChange={(e) => setValue(e.target.value)} />
          </label>
          <button type="submit" className="button secondary small">
            Send
          </button>
        </form>
      ) : null}
      <span className="small muted" role="status" aria-live="polite">
        {send.isError ? 'Could not record feedback. Try again.' : chosen ? 'Recorded. Thank you.' : ''}
      </span>
    </div>
  );
}
