import { ACTION_STATUSES, type ActionDetailDto, type ActionStatus, type InsightDto } from '@cie/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, ApiError, type DecisionKind } from '../api';
import { FeedbackButtons } from '../components/Feedback';
import { ErrorState, Loading } from '../components/States';
import { formatDateTime, formatPoints, formatRate } from '../format';
import { useOrgKey, useSession } from '../session';

export const ACTION_LABELS: Record<string, string> = { support_ticket: 'Support ticket (mock)', internal_task: 'Internal task (mock)', sales_coaching: 'Sales coaching note (mock)' };
export const STATUS_LABELS: Record<ActionStatus, string> = {
  proposed: 'Proposed',
  validated: 'Validated',
  rejected_by_validator: 'Stopped by validator',
  pending_approval: 'Waiting for approval',
  approved: 'Approved, waiting to run',
  rejected: 'Rejected',
  expired: 'Expired',
  cancelled: 'Cancelled',
  executing: 'Running',
  executed: 'Done',
  failed: 'Failed',
};
const PROBLEM_LABELS: Record<string, string> = {
  action_type_not_allowed: 'Action type is not allowed',
  invalid_payload: 'Fields do not match the allowed format',
  instruction_like_text: 'Contains instruction-like text (possible prompt injection)',
  financial_instruction: 'Promises or moves money; never allowed',
  evidence_only_from_suspected_injection: 'Rests only on quotes flagged as possible injection',
  focus_topic_mismatch: 'Coaching topic does not match the insight',
};
const tone = (s: ActionStatus) => (s === 'executed' ? 'ok' : s === 'failed' || s === 'rejected_by_validator' ? 'bad' : s === 'pending_approval' || s === 'approved' ? 'warn' : 'muted');
const DAY = 86_400_000;
const titleOf = (payload: Record<string, unknown>, fallback: string) => (typeof payload.title === 'string' ? payload.title : fallback);

export function ActionsPage() {
  const key = useOrgKey();
  const { can } = useSession();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [status, setStatus] = useState<ActionStatus | ''>('pending_approval');
  const insights = useQuery({ queryKey: key('insights'), queryFn: () => api.insights() });
  const actions = useQuery({ queryKey: key('actions', status), queryFn: () => api.actions(status || undefined) });
  const facets = useQuery({ queryKey: key('facets', 'insights'), queryFn: () => api.facets() });
  const generate = useMutation({
    mutationFn: () => {
      const latest = Date.parse(facets.data!.dateRange.max!);
      return api.generateInsights({ from: new Date(latest + 1 - 90 * DAY).toISOString(), to: new Date(latest + 1).toISOString() });
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: key('insights') }),
  });
  const propose = useMutation({
    mutationFn: (insightId: string) => api.propose(insightId),
    onSuccess: (a) => {
      void queryClient.invalidateQueries({ queryKey: key('actions') });
      void navigate(`/actions/${a.id}`);
    },
  });

  return (
    <div className="stack">
      <header className="page-head">
        <h1>Actions</h1>
        <p className="muted">An agent proposes follow-ups from confirmed insights. A validator checks each proposal, a person with approval rights decides, and only then does the worker run it, once, against mock systems. Nothing here contacts customers or moves money.</p>
      </header>

      <section className="card stack" aria-labelledby="insights-title">
        <div className="row spread">
          <h2 id="insights-title">Insights</h2>
          {can('actions:propose') ? (
            <button type="button" className="button secondary" disabled={generate.isPending || !facets.data?.dateRange.max} onClick={() => generate.mutate()}>
              {generate.isPending ? 'Looking…' : 'Find insights (last 90 days of data)'}
            </button>
          ) : null}
        </div>
        {generate.error ? <ErrorState error={generate.error} /> : null}
        {propose.error ? <ErrorState error={propose.error} /> : null}
        {insights.isPending ? (
          <Loading />
        ) : insights.error ? (
          <ErrorState error={insights.error} onRetry={() => void insights.refetch()} />
        ) : insights.data.items.length === 0 ? (
          <p className="muted small">No insights yet.{can('actions:propose') ? ' Find insights to look for significant changes and low resolution rates.' : ''}</p>
        ) : (
          <ul className="insight-list">
            {insights.data.items.map((i) => (
              <InsightItem key={i.id} insight={i} onPropose={can('actions:propose') ? () => propose.mutate(i.id) : undefined} proposing={propose.isPending && propose.variables === i.id} />
            ))}
          </ul>
        )}
      </section>

      <section className="card stack" aria-labelledby="queue-title">
        <div className="row spread">
          <h2 id="queue-title">Approval queue</h2>
          <label className="small">
            Status
            <select value={status} onChange={(e) => setStatus(e.target.value as ActionStatus | '')}>
              <option value="">All</option>
              {ACTION_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </label>
        </div>
        {actions.isPending ? (
          <Loading />
        ) : actions.error ? (
          <ErrorState error={actions.error} onRetry={() => void actions.refetch()} />
        ) : actions.data.items.length === 0 ? (
          <p className="muted small">Nothing with this status.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Proposal</th>
                <th scope="col">Type</th>
                <th scope="col">Status</th>
                <th scope="col">Validation</th>
                <th scope="col">Expires</th>
              </tr>
            </thead>
            <tbody>
              {actions.data.items.map((a) => (
                <tr key={a.id}>
                  <th scope="row">
                    <Link to={`/actions/${a.id}`}>{titleOf(a.payload, 'Untitled')}</Link>
                  </th>
                  <td>{ACTION_LABELS[a.actionType]}</td>
                  <td>
                    <span className={`badge ${tone(a.status)}`}>{STATUS_LABELS[a.status]}</span>
                  </td>
                  <td>{a.validation.passed ? 'Passed' : `${a.validation.problems.length} problem(s)`}</td>
                  <td>{a.status === 'pending_approval' ? formatDateTime(a.expiresAt) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function InsightItem({ insight: i, onPropose, proposing }: { insight: InsightDto; onPropose?: () => void; proposing: boolean }) {
  return (
    <li className="insight">
      <div className="row">
        <strong>{i.title}</strong>
        <span className={`badge ${i.status === 'confirmed' ? 'basis-verified' : 'basis-all'}`}>{i.status === 'confirmed' ? 'Confirmed (significant)' : 'Hypothesis'}</span>
      </div>
      <p className="small">{i.description}</p>
      <p className="small muted">
        {formatDateTime(i.basis.from)} to {formatDateTime(i.basis.to)} · minimum support {i.basis.minSupport}
        {i.basis.rate ? ` · ${i.kind === 'high_unresolved_rate' ? 'resolution rate' : 'share now'} ${formatRate(i.basis.rate)}` : ''}
        {i.basis.change ? ` · ${i.kind === 'high_unresolved_rate' ? 'vs the rest' : 'change'} ${formatPoints(i.basis.change.difference)}${i.basis.change.pValue !== null ? ` (p = ${i.basis.change.pValue.toFixed(3)})` : ''}` : ''}
      </p>
      {i.evidence.length ? (
        <ul className="evidence">
          {i.evidence.map((e) => (
            <li key={e.segmentId}>
              <Link className="quote" to={`/conversations/${encodeURIComponent(e.conversationId)}`}>
                “{e.quote}”
              </Link>
              <span className="muted small"> {e.externalId}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="row">
        {onPropose ? (
          <button type="button" className="button secondary small" onClick={onPropose} disabled={proposing}>
            {proposing ? 'Proposing…' : 'Propose an action'}
          </button>
        ) : null}
        <FeedbackButtons target={{ targetType: 'insight', targetId: i.id }} verdicts={['correct', 'incorrect']} />
      </div>
    </li>
  );
}

export function ActionDetailPage() {
  const { id = '' } = useParams();
  const key = useOrgKey();
  const action = useQuery({ queryKey: key('action', id), queryFn: () => api.action(id), refetchInterval: (q) => (q.state.data && ['approved', 'executing'].includes(q.state.data.status) ? 2_000 : false) });
  if (action.isPending) return <Loading label="Loading proposal…" />;
  if (action.error) return <ErrorState error={action.error} onRetry={() => void action.refetch()} />;
  return <ActionDetail a={action.data} />;
}

function ActionDetail({ a }: { a: ActionDetailDto }) {
  const key = useOrgKey();
  const { can } = useSession();
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const decide = useMutation({
    mutationFn: ({ decision }: { decision: DecisionKind }) => api.decide(a.id, decision, note.trim() || undefined),
    onSuccess: (r) => {
      queryClient.setQueryData(key('action', a.id), r.action);
      void queryClient.invalidateQueries({ queryKey: key('actions') });
      setNote('');
    },
  });
  const canDecide = can('actions:approve');
  const choices: Array<[DecisionKind, string, string]> =
    a.status === 'pending_approval'
      ? [['approve', 'Approve', 'button'], ['reject', 'Reject', 'button danger']]
      : a.status === 'approved'
        ? [['cancel', 'Cancel before it runs', 'button secondary']]
        : a.status === 'failed'
          ? [['retry', 'Retry', 'button'], ['cancel', 'Cancel', 'button secondary']]
          : [];
  function submit(event: FormEvent, decision: DecisionKind) {
    event.preventDefault();
    decide.mutate({ decision });
  }
  const ticket = (a.execution?.result as { mockTicketId?: string } | null) ?? null;

  return (
    <div className="stack">
      <p>
        <Link to="/actions">← Actions</Link>
      </p>
      <header className="page-head">
        <h1>{titleOf(a.payload, 'Proposal')}</h1>
        <div className="row">
          <span className={`badge ${tone(a.status)}`}>{STATUS_LABELS[a.status]}</span>
          <span className="muted small">
            {ACTION_LABELS[a.actionType]} · proposed by {a.proposedBy.agent} ({a.proposedBy.provider} / {a.proposedBy.model}) · {formatDateTime(a.createdAt)}
          </span>
        </div>
      </header>

      <div className="grid-2">
        <section className="card stack" aria-labelledby="payload-title">
          <h2 id="payload-title">What would be created</h2>
          <dl className="fields">
            {Object.entries(a.payload).map(([k, v]) => (
              <div key={k} className="field">
                <dt>{k}</dt>
                <dd>{typeof v === 'string' || typeof v === 'number' ? String(v) : JSON.stringify(v)}</dd>
              </div>
            ))}
          </dl>
          <p className="small">
            <strong>Rationale:</strong> {a.rationale}
          </p>
          {a.validation.passed ? (
            <p className="small">
              <span className="badge ok">✓ Validator passed</span>
            </p>
          ) : (
            <div className="small" role="alert">
              <span className="badge bad">× Stopped by the validator</span>
              <ul>
                {a.validation.problems.map((p) => (
                  <li key={p}>{PROBLEM_LABELS[p] ?? p}</li>
                ))}
              </ul>
            </div>
          )}
          {a.execution ? (
            <p className="small">
              Execution: {a.execution.status}, attempt {a.execution.attempt}
              {ticket?.mockTicketId ? ` · mock ticket ${ticket.mockTicketId}` : ''}
              {a.execution.errorCode ? ` · error ${a.execution.errorCode}` : ''}
            </p>
          ) : null}
          <Recovery a={a} />
          {a.status === 'pending_approval' ? <p className="small muted">The approval window closes {formatDateTime(a.expiresAt)}; after that the proposal expires and cannot run.</p> : null}
          {choices.length && canDecide ? (
            <form className="stack" onSubmit={(e) => e.preventDefault()}>
              <label className="small">
                Note {a.status === 'pending_approval' ? '(required to reject)' : '(optional)'}
                <textarea value={note} maxLength={500} rows={2} onChange={(e) => setNote(e.target.value)} />
              </label>
              <div className="row">
                {choices.map(([d, label, cls]) => (
                  <button key={d} type="submit" className={cls} disabled={decide.isPending || (d === 'reject' && !note.trim())} onClick={(e) => submit(e, d)}>
                    {label}
                  </button>
                ))}
              </div>
            </form>
          ) : choices.length ? (
            <p className="small muted">Only approvers and admins can decide on proposals.</p>
          ) : null}
          {decide.error ? <ErrorState error={decide.error} /> : null}
          {decide.data?.replayed ? <p className="small muted">This decision had already been recorded.</p> : null}
        </section>

        <section className="card stack" aria-labelledby="insight-title">
          <h2 id="insight-title">Based on</h2>
          <ul className="insight-list">
            <InsightItem insight={a.insight} proposing={false} />
          </ul>
        </section>
      </div>

      <section className="card" aria-labelledby="audit-title">
        <h2 id="audit-title">Activity (append-only audit trail)</h2>
        <ol className="timeline">
          {a.audit.map((e) => (
            <li key={e.id}>
              <span className={`badge actor-${e.actorType}`}>{e.actorType === 'user' ? 'Person' : e.actorType === 'agent' ? 'Agent' : 'System'}</span> <strong>{e.action.replaceAll('_', ' ')}</strong>
              {e.fromStatus || e.toStatus ? (
                <span className="muted small">
                  {' '}
                  {e.fromStatus ?? '—'} → {e.toStatus ?? '—'}
                </span>
              ) : null}
              <span className="muted small"> · {formatDateTime(e.createdAt)}</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

const EXECUTION_ERRORS: Record<string, string> = {
  worker_lost: 'the worker stopped before it finished',
  attempts_exhausted: 'the allowed attempts were used up',
  timeout: 'it took too long',
};
/** What is happening to an approved action, and what happens if a worker dies. */
export function recoveryText(a: Pick<ActionDetailDto, 'status' | 'execution'>): string | null {
  const attempt = a.execution?.attempt ?? 0;
  const code = a.execution?.errorCode;
  const why = code ? (Object.hasOwn(EXECUTION_ERRORS, code) ? EXECUTION_ERRORS[code]! : code.replaceAll('_', ' ')) : null;
  if (a.status === 'approved') return 'Approved and saved. A worker picks it up within seconds; if the queue loses the message, it is sent again.';
  if (a.status === 'executing') return attempt > 1 ? `Attempt ${attempt} is running${why ? `: earlier, ${why}` : ' after an earlier one was interrupted'}. It is still carried out only once.` : 'Running. If the worker stops, another one takes over and the action is still carried out only once.';
  if (a.status === 'failed') return `Stopped after ${attempt} attempt${attempt === 1 ? '' : 's'}${why ? `: ${why}` : ''}. Nothing was created. An approver can retry or cancel it.`;
  if (a.status === 'executed' && attempt > 1) return `Done on attempt ${attempt}. The interrupted attempts created nothing.`;
  return null;
}
function Recovery({ a }: { a: ActionDetailDto }) {
  const text = recoveryText(a);
  return text ? (
    <p className="small" role="status">
      {text}
    </p>
  ) : null;
}

export function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}
