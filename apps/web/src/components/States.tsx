import type { ReactNode } from 'react';
import { ApiError } from '../api';
import { splitBySpans, splitRedactions, type MaskSpan } from '../format';

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="state" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      {label}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="state empty">
      <strong>{title}</strong>
      {children ? <div>{children}</div> : null}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const apiError = error instanceof ApiError ? error : null;
  return (
    <div className="state error" role="alert">
      <strong>{apiError?.message ?? 'Something went wrong.'}</strong>
      {apiError?.requestId ? <div className="muted small">Request ID: <code>{apiError.requestId}</code></div> : null}
      {onRetry ? (
        <button type="button" className="button secondary" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  received: 'Received',
  processing: 'Processing',
  completed: 'Completed',
  completed_with_errors: 'Completed with rejections',
  failed: 'Failed',
};

export function StatusBadge({ status }: { status: string }) {
  return <span className={`badge status-${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

/**
 * Marks masks in `text`. With `spans` (recorded by the server) only those are marked; with
 * `spans === null` (segments stored before positions were recorded) placeholders are matched by
 * pattern and labelled as such. Without the prop the text is shown as is.
 */
export function RedactedText({ text, spans }: { text: string; spans?: readonly MaskSpan[] | null }) {
  if (spans === undefined) return <span>{text}</span>;
  const parts = spans === null ? splitRedactions(text) : splitBySpans(text, spans);
  return (
    <>
      {parts.map((part, i) =>
        part.kind === 'text' ? (
          <span key={i}>{part.value}</span>
        ) : (
          <mark
            key={i}
            className="redaction"
            title={spans === null ? `${part.type} placeholder (stored before mask positions were recorded)` : `${part.type} removed before storage`}
          >
            {part.value}
          </mark>
        ),
      )}
    </>
  );
}

export function Counts({ items }: { items: Array<[string, number | string]> }) {
  return (
    <dl className="counts">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
