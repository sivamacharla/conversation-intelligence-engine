import type { ChatMessageDto, ChatToolResultDto } from '@cie/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api } from '../api';
import { FeedbackButtons } from '../components/Feedback';
import { Empty, ErrorState, Loading } from '../components/States';
import { formatDateTime, splitCitations } from '../format';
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
  fallback_used: 'The answer was written from the tool summaries because the model answer did not pass checks.',
  invalid_tool_arguments_dropped: 'Some requested lookups had invalid arguments and were not run.',
  verification_failed: 'The model answer contained numbers or citations that do not match the data.',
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
          <Empty title="Ask about your conversations">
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
  const thread = useQuery({ queryKey: key('thread', id), queryFn: () => api.thread(id) });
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
  const messages = thread.data.messages;
  return (
    <div className="stack">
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
      <p className="answer">
        {splitCitations(message.content, known).map((part, i) =>
          part.kind === 'text' ? (
            <span key={i}>{part.value}</span>
          ) : (
            <a key={i} className="cite" href={`#${anchor(part.id)}`} aria-label={`Source ${part.id}`}>
              [{part.id}]
            </a>
          ),
        )}
      </p>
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
          <summary>Sources ({results.length} lookups, {evidence.length} quotes)</summary>
          <ol>
            {results.map((r) => (
              <li key={r.id} id={anchor(r.id)}>
                <strong>
                  [{r.id}] {TOOL_LABELS[r.tool] ?? r.tool}
                </strong>
                {r.insufficient ? <span className="badge warn">Not enough data</span> : null}
                <p className="small">{r.summary}</p>
                {r.evidence.length ? (
                  <ul className="evidence">
                    {r.evidence.map((e) => (
                      <li key={e.id} id={anchor(e.id)}>
                        <Link to={`/conversations/${encodeURIComponent(e.conversationId)}`} className="quote">
                          [{e.id}] “{e.quote}”
                        </Link>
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
