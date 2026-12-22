import { FACT_METRICS, type ChatEvidenceDto, type ChatMessageDto, type ChatToolResultDto, type Fact, type VerifiedStatement } from '@cie/contracts';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api } from '../api';
import { FeedbackButtons } from '../components/Feedback';
import { Empty, ErrorState, Loading } from '../components/States';
import { formatDateTime, formatPoints, formatRate, splitCitations, TREND_LABELS } from '../format';
import { useOrgKey } from '../session';

const STATUS: Record<string, { label: string; icon: string; tone: string }> = {
  answered: { label: 'Answered from the data', icon: '✓', tone: 'ok' },
  insufficient_evidence: { label: 'Not enough evidence', icon: '!', tone: 'warn' },
  declined: { label: 'Outside what this assistant can answer', icon: '–', tone: 'muted' },
  failed: { label: 'Answer failed verification', icon: '×', tone: 'bad' },
};
const TOOL_LABELS: Record<string, string> = {
  topic_overview: 'Topic counts',
  rate_by_group: 'Rates by group',
  compare_windows: 'Change between time windows',
  find_evidence: 'Evidence quotes',
  search_transcripts: 'Transcript search',
};
const FLAG_LABELS: Record<string, string> = {
  fallback_used: 'The sentences were chosen from the data by the server, because the model’s own choice did not pass the checks.',
  invalid_tool_arguments_dropped: 'Some requested lookups had invalid arguments and were not run.',
  verification_failed: 'The model claimed something the data does not support. That claim was removed.',
};
/** What a person can do next when there is no answer. */
const NEXT_STEP: Record<string, string> = {
  insufficient_evidence: 'Try a longer period or a broader group, or analyse more conversations first.',
  declined: 'You can ask about topics, rates, changes over time and quotes from your conversations.',
  failed: 'Nothing unverified is shown. Ask again, or put the question differently.',
};
const SUGGESTIONS = ['What are the most common topics?', 'Which products have the lowest resolution rate?', 'Which topics are rising in the last 30 days?', 'Show me evidence of billing complaints.'];

export function ChatPage() {
  const key = useOrgKey();
  const { id } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const threads = useQuery({ queryKey: key('threads'), queryFn: () => api.threads() });
  const create = useMutation({
    mutationFn: () => api.createThread(),
    onSuccess: (t) => {
      void queryClient.invalidateQueries({ queryKey: key('threads') });
      void navigate(`/chat/${t.id}`);
    },
  });

  return (
    <div className="chat-layout">
      <h1 className="visually-hidden">Ask about your conversations</h1>
      <aside className="card chat-threads" aria-labelledby="threads-title">
        <div className="row spread">
          <h2 id="threads-title">Conversations</h2>
          <button type="button" className="button secondary small" onClick={() => create.mutate()} disabled={create.isPending}>
            New
          </button>
        </div>
        {threads.isPending ? (
          <Loading />
        ) : threads.error ? (
          <ErrorState error={threads.error} onRetry={() => void threads.refetch()} />
        ) : threads.data.items.length === 0 ? (
          <p className="muted small">No conversations yet.</p>
        ) : (
          <ul className="thread-list">
            {threads.data.items.map((t) => (
              <li key={t.id}>
                <Link to={`/chat/${t.id}`} aria-current={t.id === id ? 'page' : undefined}>
                  {t.title}
                  <span className="muted small"> {formatDateTime(t.updatedAt)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </aside>
      <section className="chat-main" aria-label="Chat">
        {id ? (
          <Thread id={id} />
        ) : (
          <Empty title="Start with a question">
            <p>Answers use read-only database lookups. Every number comes from SQL and every quote links to the transcript it came from. The assistant says so when the data is not enough.</p>
            <button type="button" className="button" onClick={() => create.mutate()} disabled={create.isPending}>
              Start a conversation
            </button>
          </Empty>
        )}
      </section>
    </div>
  );
}

function Thread({ id }: { id: string }) {
  const key = useOrgKey();
  const queryClient = useQueryClient();
  // Newest page first; each further page is older.
  const thread = useInfiniteQuery({ queryKey: key('thread', id), queryFn: ({ pageParam }) => api.thread(id, pageParam), initialPageParam: undefined as string | undefined, getNextPageParam: (page) => page.previousCursor ?? undefined });
  const [question, setQuestion] = useState('');
  const ask = useMutation({
    mutationFn: (q: string) => api.ask(id, q),
    onSuccess: () => {
      setQuestion('');
      void queryClient.invalidateQueries({ queryKey: key('thread', id) });
      void queryClient.invalidateQueries({ queryKey: key('threads') });
    },
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    const q = question.trim();
    if (q && !ask.isPending) ask.mutate(q);
  }

  if (thread.isPending) return <Loading label="Loading conversation…" />;
  if (thread.error) return <ErrorState error={thread.error} onRetry={() => void thread.refetch()} />;
  const messages = [...thread.data.pages].reverse().flatMap((p) => p.messages);
  return (
    <div className="stack">
      {thread.hasNextPage ? (
        <button type="button" className="button ghost small" disabled={thread.isFetchingNextPage} onClick={() => void thread.fetchNextPage()}>
          {thread.isFetchingNextPage ? 'Loading…' : 'Show earlier messages'}
        </button>
      ) : null}
      <ol className="messages" aria-label="Messages" aria-live="polite">
        {messages.map((m) => (m.role === 'user' ? <li key={m.id} className="message user"><p>{m.content}</p></li> : <Answer key={m.id} message={m} />))}
        {ask.isPending ? (
          <li className="message assistant pending">
            <Loading label="Looking up the data…" />
          </li>
        ) : null}
      </ol>
      {messages.length === 0 && !ask.isPending ? (
        <div className="suggestions" role="group" aria-label="Suggested questions">
          {SUGGESTIONS.map((s) => (
            <button key={s} type="button" className="button ghost small" onClick={() => ask.mutate(s)}>
              {s}
            </button>
          ))}
        </div>
      ) : null}
      {ask.error ? <ErrorState error={ask.error} /> : null}
      <form className="composer" onSubmit={submit}>
        <label htmlFor="question" className="visually-hidden">
          Your question
        </label>
        <textarea id="question" value={question} maxLength={1000} rows={2} placeholder="Ask about topics, rates, trends or evidence…" onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) submit(e);
        }} />
        <button type="submit" className="button" disabled={!question.trim() || ask.isPending}>
          Ask
        </button>
      </form>
    </div>
  );
}

/** Opens the conversation with the quoted words marked. The quote travels in memory, never in the address. */
function QuoteLink({ evidence: e, label }: { evidence: ChatEvidenceDto; label?: string }) {
  return (
    <Link to={`/conversations/${encodeURIComponent(e.conversationId)}#segment-${encodeURIComponent(e.segmentId)}`} state={{ segmentId: e.segmentId, quote: e.quote }} className="quote">
      {label ?? `“${e.quote}”`}
    </Link>
  );
}

/** The answer one verified sentence at a time, each with the counts behind it. */
function Statements({ statements, evidence, anchor }: { statements: VerifiedStatement[]; evidence: ChatEvidenceDto[]; anchor: (cite: string) => string }) {
  return (
    <ul className="answer statements">
      {statements.map((s, i) => {
        const quoted = s.evidence ? evidence.find((e) => e.id === s.evidence) : undefined;
        return (
          <li key={i} className={`statement ${s.type}`}>
            <span>{s.text}</span>
            {s.citation ? (
              <a className="cite" href={`#${anchor(s.citation)}`} aria-label={`Source ${s.citation}`}>
                [{s.citation}]
              </a>
            ) : null}
            {quoted ? (
              <span className="small block">
                <QuoteLink evidence={quoted} label="Read it in the transcript" />
              </span>
            ) : null}
            {s.facts.length ? (
              <details className="small">
                <summary>How this was counted</summary>
                <ul>
                  {s.facts.map((f, n) => (
                    <li key={n}>
                      {f.subject.label}: {f.numerator} of {f.denominator} {FACT_METRICS[f.metric].population}, {formatRate({ rate: f.value, low: f.low, high: f.high })}, {formatDateTime(f.window.from)} to {formatDateTime(f.window.to)}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

const rate = (f: Fact) => (f.sufficient ? formatRate({ rate: f.value, low: f.low, high: f.high }) : 'too few to say');

function FactTable({ result: r }: { result: ChatToolResultDto }) {
  if (!r.facts.length && !r.trends.length) return null;
  return (
    <div className="table-wrap">
      <table className="small">
        <thead>
          <tr>
            <th scope="col">Group</th>
            {r.trends.length ? (
              <>
                <th scope="col">Now</th>
                <th scope="col">Before</th>
                <th scope="col">Change</th>
              </>
            ) : (
              <>
                <th scope="col">Measure</th>
                <th scope="col">Count</th>
                <th scope="col">Rate (95% interval)</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {r.trends.length
            ? r.trends.map((t) => (
                <tr key={t.id}>
                  <th scope="row">{t.current.subject.label}</th>
                  <td>
                    {t.current.numerator} of {t.current.denominator}
                  </td>
                  <td>
                    {t.previous.numerator} of {t.previous.denominator}
                  </td>
                  <td>
                    {formatPoints(t.difference)} · {TREND_LABELS[t.verdict]}
                  </td>
                </tr>
              ))
            : r.facts.map((f) => (
                <tr key={f.id}>
                  <th scope="row">{f.subject.label}</th>
                  <td>{FACT_METRICS[f.metric].label}</td>
                  <td>
                    {f.numerator} of {f.denominator}
                  </td>
                  <td>{rate(f)}</td>
                </tr>
              ))}
        </tbody>
      </table>
    </div>
  );
}

function Answer({ message }: { message: ChatMessageDto }) {
  const results: ChatToolResultDto[] = message.toolResults ?? [];
  const evidence = results.flatMap((r) => r.evidence);
  const known = new Set([...results.map((r) => r.id), ...evidence.map((e) => e.id)]);
  const status = STATUS[message.status ?? 'answered'] ?? STATUS.answered!;
  const anchor = (cite: string) => `src-${message.id}-${cite}`;
  return (
    <li className="message assistant">
      <span className={`badge ${status.tone}`}>
        <span aria-hidden="true">{status.icon}</span> {status.label}
      </span>
      {message.statements?.length ? <Statements statements={message.statements} evidence={evidence} anchor={anchor} /> : <p className="answer">
        {splitCitations(message.content, known).map((part, i) =>
          part.kind === 'text' ? (
            <span key={i}>{part.value}</span>
          ) : (
            <a key={i} className="cite" href={`#${anchor(part.id)}`} aria-label={`Source ${part.id}`}>
              [{part.id}]
            </a>
          ),
        )}
      </p>}
      {message.status && NEXT_STEP[message.status] ? <p className="small muted">{NEXT_STEP[message.status]}</p> : null}
      {message.flags.filter((f) => FLAG_LABELS[f]).length ? (
        <ul className="flags small">
          {message.flags
            .filter((f) => FLAG_LABELS[f])
            .map((f) => (
              <li key={f}>{FLAG_LABELS[f]}</li>
            ))}
        </ul>
      ) : null}
      {results.length ? (
        <details className="sources">
          <summary>Sources ({results.length} {results.length === 1 ? 'lookup' : 'lookups'}, {evidence.length} {evidence.length === 1 ? 'quote' : 'quotes'})</summary>
          <ol>
            {results.map((r) => (
              <li key={r.id} id={anchor(r.id)}>
                <strong>
                  [{r.id}] {TOOL_LABELS[r.tool] ?? r.tool}
                </strong>
                {r.insufficient ? <span className="badge warn">Not enough data</span> : null}
                {r.scope ? (
                  <p className="small muted">
                    {formatDateTime(r.scope.window.from)} to {formatDateTime(r.scope.window.to)} · {r.scope.analysed} of {r.scope.uploaded} conversations analysed
                  </p>
                ) : null}
                {r.summary ? <p className="small">{r.summary}</p> : null}
                <FactTable result={r} />
                {r.evidence.length ? (
                  <ul className="evidence">
                    {r.evidence.map((e) => (
                      <li key={e.id} id={anchor(e.id)}>
                        [{e.id}] <QuoteLink evidence={e} />
                        <span className="muted small"> {e.externalId}, segment #{e.segmentIndex}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
      <FeedbackButtons target={{ targetType: 'chat_message', targetId: message.id }} verdicts={['helpful', 'unsupported']} />
    </li>
  );
}
