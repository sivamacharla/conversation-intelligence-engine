import type { UploadResultDto } from '@cie/contracts';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type DragEvent } from 'react';
import { Link } from 'react-router';
import { api, ApiError, uploadFile, uploadInBackground, type UploadHandle } from '../api';
import { AudioPanel, IngestionJobs } from '../components/Jobs';
import { Counts, Empty, ErrorState, Loading, StatusBadge } from '../components/States';
import { formatBytes, formatDateTime, newIdempotencyKey, totalRedactions } from '../format';
import { useOrgKey, useSession } from '../session';

type UploadState =
  | { phase: 'idle' }
  | { phase: 'uploading'; file: File; progress: number }
  | { phase: 'done'; result: UploadResultDto; status: number }
  | { phase: 'queued'; fileName: string; replayed: boolean }
  | { phase: 'error'; error: ApiError; file: File };

function UploadPanel() {
  const queryClient = useQueryClient();
  const key = useOrgKey();
  const limits = useQuery({ queryKey: ['limits'], queryFn: api.limits });
  const [state, setState] = useState<UploadState>({ phase: 'idle' });
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [background, setBackground] = useState(false);
  const handleRef = useRef<UploadHandle<unknown> | null>(null);
  // One key per chosen file: retrying the same file after a dropped connection replays, never duplicates.
  // The two ways of uploading have separate keys: a key names one request to one endpoint.
  const keyRef = useRef<{ file: File; background: boolean; key: string } | null>(null);

  const start = (file: File) => {
    // One upload at a time (D10): a second drop while one runs would orphan the first request and
    // leave Cancel pointing at the wrong one.
    if (handleRef.current) return;
    const max = limits.data?.maxUploadBytes;
    if (max && file.size > max) {
      setState({ phase: 'error', file, error: new ApiError(413, 'payload_too_large', `This file is ${formatBytes(file.size)}; the limit is ${formatBytes(max)}.`, null) });
      return;
    }
    if (keyRef.current?.file !== file || keyRef.current.background !== background) keyRef.current = { file, background, key: newIdempotencyKey() };
    setState({ phase: 'uploading', file, progress: 0 });
    const onProgress = (progress: number) => setState((s) => (s.phase === 'uploading' ? { ...s, progress } : s));
    const failed = (error: unknown) => setState({ phase: 'error', file, error: error instanceof ApiError ? error : new ApiError(0, 'unknown', 'Upload failed.', null) });
    if (background) {
      const handle = uploadInBackground(file, keyRef.current.key, onProgress);
      handleRef.current = handle;
      handle.promise
        .then(({ body }) => setState({ phase: 'queued', fileName: file.name, replayed: body.replayed }))
        .catch(failed)
        .finally(() => {
          handleRef.current = null;
          void queryClient.invalidateQueries({ queryKey: key('ingestion-jobs') });
        });
      return;
    }
    const handle = uploadFile(file, keyRef.current.key, onProgress);
    handleRef.current = handle;
    handle.promise
      .then(({ body, status }) => {
        setState({ phase: 'done', result: body, status });
        void queryClient.invalidateQueries({ queryKey: key('batches') });
        void queryClient.invalidateQueries({ queryKey: key('conversations') });
        void queryClient.invalidateQueries({ queryKey: key('facets') });
      })
      .catch((error: unknown) => {
        failed(error);
        void queryClient.invalidateQueries({ queryKey: key('batches') });
      })
      .finally(() => {
        handleRef.current = null;
      });
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (state.phase === 'uploading') return;
    const file = e.dataTransfer.files[0];
    if (file) start(file);
  };

  const accept = limits.data?.acceptedExtensions.join(',') ?? '.csv,.jsonl,.ndjson';
  const busy = state.phase === 'uploading';

  return (
    <section className="card" aria-labelledby="upload-title">
      <h2 id="upload-title">Upload transcripts</h2>
      <div
        className={`dropzone${dragging ? ' dragging' : ''}`}
        aria-disabled={busy}
        onDragOver={(e) => {
          e.preventDefault();
          if (!busy) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <p>
          <strong>Drop a CSV or JSONL file here</strong>
          <br />
          <span className="muted small">
            {limits.data
              ? `Up to ${formatBytes(limits.data.maxUploadBytes)} and ${limits.data.maxRows.toLocaleString()} rows. PII is masked before anything is stored.`
              : 'CSV or JSONL. PII is masked before anything is stored.'}
          </span>
        </p>
        <input
          ref={inputRef}
          id="file-input"
          type="file"
          accept={accept}
          className="visually-hidden"
          disabled={busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) start(file);
            e.target.value = '';
          }}
        />
        <label htmlFor="file-input" className={`button${busy ? ' disabled' : ''}`}>
          Choose file
        </label>
      </div>

      <label className="check small">
        <input type="checkbox" checked={background} disabled={busy} onChange={(e) => setBackground(e.target.checked)} />
        Process in the background: the upload returns at once and a worker does the rest, which suits large files.
      </label>

      {state.phase === 'queued' ? (
        <p role="status">
          <strong>{state.fileName}</strong> {state.replayed ? 'was already uploaded; see its progress below.' : 'is waiting for a worker. You can leave this page.'}
        </p>
      ) : null}

      {state.phase === 'uploading' ? (
        <div className="progress-row" aria-live="polite">
          <span>
            Uploading <strong>{state.file.name}</strong> ({formatBytes(state.file.size)})
          </span>
          <progress max={1} value={state.progress} aria-label="Upload progress" />
          <span className="muted small">{state.progress >= 1 ? 'Processing on the server…' : `${Math.round(state.progress * 100)}%`}</span>
          <button type="button" className="button ghost" onClick={() => handleRef.current?.abort()}>
            Cancel
          </button>
        </div>
      ) : null}

      {state.phase === 'error' ? (
        <div className="state error" role="alert">
          <strong>{state.error.message}</strong>
          {state.error.requestId ? <span className="muted small">Request ID: <code>{state.error.requestId}</code></span> : null}
          {typeof (state.error.details as { batchId?: unknown } | undefined)?.batchId === 'string' ? (
            <Link to={`/batches/${(state.error.details as { batchId: string }).batchId}`}>
              {state.error.code === 'idempotency_request_in_progress' ? 'View the upload in progress' : 'View the batch'}
            </Link>
          ) : null}
          {state.error.status === 0 || state.error.status >= 500 || state.error.code === 'idempotency_request_in_progress' ? (
            <button type="button" className="button secondary" onClick={() => start(state.file)}>
              Retry upload
            </button>
          ) : null}
        </div>
      ) : null}

      {state.phase === 'done' ? <UploadResult result={state.result} /> : null}
    </section>
  );
}

function UploadResult({ result }: { result: UploadResultDto }) {
  const { batch, replayed, rejectionsPreview } = result;
  return (
    <div className="result" aria-live="polite">
      <div className="row">
        <StatusBadge status={batch.status} />
        {replayed ? <span className="badge">Replayed: this file was already uploaded with the same key</span> : null}
        {batch.retryOf ? <span className="badge">Resumed an interrupted upload</span> : null}
        <Link to={`/batches/${batch.id}`}>Batch details</Link>
        <Link to={`/conversations?batchId=${batch.id}`}>View conversations</Link>
      </div>
      <Counts
        items={[
          ['Rows', batch.counts.totalRows],
          ['Accepted', batch.counts.accepted],
          ['Duplicates', batch.counts.duplicates],
          ['Rejected', batch.counts.rejected],
          ['Segments', batch.counts.segments],
          ['Values masked', totalRedactions(batch.redactions)],
        ]}
      />
      {rejectionsPreview.length ? (
        <details>
          <summary>First {rejectionsPreview.length} rejected rows</summary>
          <RejectionTable rows={rejectionsPreview} />
        </details>
      ) : null}
    </div>
  );
}

export function RejectionTable({ rows }: { rows: UploadResultDto['rejectionsPreview'] }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">Row</th>
            <th scope="col">External ID</th>
            <th scope="col">Code</th>
            <th scope="col">Field</th>
            <th scope="col">Reason</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.rowNumber}-${r.code}`}>
              <td>{r.rowNumber}</td>
              <td>{r.externalId ?? '—'}</td>
              <td>
                <code>{r.code}</code>
              </td>
              <td>{r.field ?? '—'}</td>
              <td>{r.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BatchList() {
  const key = useOrgKey();
  const batches = useInfiniteQuery({
    queryKey: key('batches'),
    queryFn: ({ pageParam }) => api.batches(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = batches.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <section className="card" aria-labelledby="batches-title">
      <h2 id="batches-title">Recent batches</h2>
      {batches.isPending ? <Loading /> : null}
      {batches.error ? <ErrorState error={batches.error} onRetry={() => void batches.refetch()} /> : null}
      {batches.data && !items.length ? <Empty title="No uploads yet">Upload a file above, or run <code>pnpm db:seed:demo</code>.</Empty> : null}
      {items.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">File</th>
                <th scope="col">Status</th>
                <th scope="col">Rows</th>
                <th scope="col">Accepted</th>
                <th scope="col">Duplicates</th>
                <th scope="col">Rejected</th>
                <th scope="col">Uploaded</th>
              </tr>
            </thead>
            <tbody>
              {items.map((b) => (
                <tr key={b.id}>
                  <td>
                    <Link to={`/batches/${b.id}`}>{b.fileName ?? 'unnamed'}</Link>
                    <div className="muted small">
                      {b.format?.toUpperCase() ?? '—'} · {formatBytes(b.byteSize)}
                    </div>
                  </td>
                  <td>
                    <StatusBadge status={b.status} />
                  </td>
                  <td>{b.counts.totalRows}</td>
                  <td>{b.counts.accepted}</td>
                  <td>{b.counts.duplicates}</td>
                  <td>{b.counts.rejected}</td>
                  <td>
                    {formatDateTime(b.createdAt)}
                    <div className="muted small">{b.createdBy?.email ?? 'system'}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {batches.hasNextPage ? (
        <button type="button" className="button secondary" disabled={batches.isFetchingNextPage} onClick={() => void batches.fetchNextPage()}>
          {batches.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      ) : null}
    </section>
  );
}

export function IngestPage() {
  const { can } = useSession();
  return (
    <div className="stack">
      <h1>Ingestion</h1>
      {can('ingestion:create') ? (
        <UploadPanel />
      ) : (
        <div className="state" role="note">
          Your role can view batches but not upload. Sign in as an analyst or admin to upload.
        </div>
      )}
      <IngestionJobs />
      <AudioPanel />
      <BatchList />
    </div>
  );
}
