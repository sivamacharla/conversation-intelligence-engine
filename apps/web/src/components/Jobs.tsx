import type { AudioJobDto, IngestionJobDto } from '@cie/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, ApiError, uploadAudio, type UploadHandle } from '../api';
import { describeJobError, formatBytes, formatClock, formatDateTime, JOB_LABELS } from '../format';
import { useOrgKey, useSession } from '../session';
import { ErrorState, Loading } from './States';

type Job = { id: string; status: IngestionJobDto['status'] };
const active = (j: Job) => j.status === 'queued' || j.status === 'running';
const tone = (s: Job['status']) => (s === 'completed' ? 'ok' : s === 'failed' ? 'bad' : s === 'cancelled' ? 'muted' : 'warn');
/** Follow running jobs closely, and otherwise look now and then in case another tab started one. */
const poll = (items: readonly Job[] | undefined) => (items?.some(active) ? 1_500 : 30_000);

function JobBadge({ status, stopping }: { status: Job['status']; stopping?: boolean }) {
  return <span className={`badge ${tone(status)}`}>{stopping ? 'Stopping' : JOB_LABELS[status]}</span>;
}

function CancelButton({ name, pending, onClick }: { name: string; pending: boolean; onClick: () => void }) {
  return (
    <button type="button" className="button ghost small" disabled={pending} onClick={onClick} aria-label={`Cancel ${name}`}>
      Cancel
    </button>
  );
}

/** Transcript files being processed by the workers. */
export function IngestionJobs() {
  const key = useOrgKey();
  const { can } = useSession();
  const queryClient = useQueryClient();
  const jobs = useQuery({ queryKey: key('ingestion-jobs'), queryFn: api.ingestionJobs, refetchInterval: (q) => poll(q.state.data?.items) });
  const cancel = useMutation({ mutationFn: api.cancelIngestionJob, onSettled: () => queryClient.invalidateQueries({ queryKey: key('ingestion-jobs') }) });
  if (jobs.isPending) return <Loading />;
  if (jobs.error) return <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />;
  if (!jobs.data.items.length) return null;
  return (
    <section className="card" aria-labelledby="jobs-title">
      <h2 id="jobs-title">Background uploads</h2>
      {cancel.error ? <ErrorState error={cancel.error} /> : null}
      <ul className="job-list" aria-label="Background uploads">
        {jobs.data.items.map((j) => (
          <li key={j.id}>
            <JobBadge status={j.status} />
            <span className="grow">
              {j.fileName ?? 'unnamed'} <span className="muted small">{formatBytes(j.byteSize)} · {formatDateTime(j.createdAt)}{j.attempts > 1 ? ` · attempt ${j.attempts}` : ''}</span>
              {j.errorCode && j.status !== 'completed' ? <span className="small block">{describeJobError(j.errorCode)}{j.status === 'queued' ? ' It will be tried again.' : ''}</span> : null}
            </span>
            {j.status === 'running' ? <progress max={j.byteSize} value={j.processedBytes} aria-label={`Progress of ${j.fileName ?? 'upload'}`} /> : null}
            {j.batchId ? <Link to={`/batches/${j.batchId}`}>Batch</Link> : null}
            {active(j) && can('ingestion:create') ? <CancelButton name={j.fileName ?? 'upload'} pending={cancel.isPending} onClick={() => cancel.mutate(j.id)} /> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function audioDetail(j: AudioJobDto): string {
  return [j.format.toUpperCase(), formatBytes(j.byteSize), j.durationMs === null ? null : formatClock(j.durationMs), formatDateTime(j.createdAt), j.attempts > 1 ? `attempt ${j.attempts}` : null].filter(Boolean).join(' · ');
}

/** Upload a recording and follow its transcription. */
export function AudioPanel() {
  const key = useOrgKey();
  const { can } = useSession();
  const queryClient = useQueryClient();
  const jobs = useQuery({ queryKey: key('audio-jobs'), queryFn: api.audioJobs, refetchInterval: (q) => poll(q.state.data?.items) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key('audio-jobs') });
  const cancel = useMutation({ mutationFn: api.cancelAudioJob, onSettled: refresh });
  const [file, setFile] = useState<File | null>(null);
  const [when, setWhen] = useState('');
  const [product, setProduct] = useState('');
  const [region, setRegion] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [message, setMessage] = useState('');
  const handle = useRef<UploadHandle<unknown> | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const at = new Date(when);
    if (!file || handle.current) return;
    if (Number.isNaN(at.getTime())) return setError(new ApiError(0, 'invalid_date', 'Enter when the call took place.', null));
    const max = jobs.data?.maxBytes;
    if (max && file.size > max) return setError(new ApiError(413, 'payload_too_large', `This recording is ${formatBytes(file.size)}; the limit is ${formatBytes(max)}.`, null));
    setError(null);
    setMessage('');
    setProgress(0);
    const h = uploadAudio(file, { startedAt: at.toISOString(), product: product.trim(), region: region.trim() }, setProgress);
    handle.current = h;
    h.promise
      .then(({ body }) => {
        setMessage(body.duplicate ? 'This recording was uploaded before; the existing job is shown below.' : 'Uploaded. A worker will transcribe it.');
        setFile(null);
        if (input.current) input.current.value = '';
      })
      .catch((x: unknown) => setError(x instanceof ApiError ? x : new ApiError(0, 'unknown', 'Upload failed.', null)))
      .finally(() => {
        handle.current = null;
        setProgress(null);
        void refresh();
      });
  };

  const items = jobs.data?.items ?? [];
  return (
    <section className="card stack" aria-labelledby="audio-title">
      <h2 id="audio-title">Recordings</h2>
      {can('ingestion:create') ? (
        <form className="stack form" onSubmit={submit}>
          <p className="muted small">
            WAV or MP3{jobs.data ? `, up to ${formatBytes(jobs.data.maxBytes)}` : ''}. A worker transcribes the recording, masks personal data in the text, and deletes the audio. Without a configured service the
            transcript comes from a built-in stand-in and is marked as such.
          </p>
          <div className="form-grid">
            <label>
              Recording
              <input ref={input} type="file" accept={jobs.data?.extensions.join(',') ?? '.wav,.mp3'} required onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </label>
            <label>
              When the call took place
              <input type="datetime-local" required value={when} onChange={(e) => setWhen(e.target.value)} />
            </label>
            <label>
              Product (optional)
              <input type="text" maxLength={64} value={product} onChange={(e) => setProduct(e.target.value)} />
            </label>
            <label>
              Region (optional)
              <input type="text" maxLength={64} value={region} onChange={(e) => setRegion(e.target.value)} />
            </label>
          </div>
          <div className="row">
            <button type="submit" className="button" disabled={!file || !when || progress !== null}>
              Upload recording
            </button>
            {progress !== null ? (
              <>
                <progress max={1} value={progress} aria-label="Recording upload progress" />
                <button type="button" className="button ghost" onClick={() => handle.current?.abort()}>
                  Cancel upload
                </button>
              </>
            ) : null}
          </div>
          <p className="small" role="status">
            {message}
          </p>
          {error ? <ErrorState error={error} /> : null}
        </form>
      ) : null}
      {jobs.error ? <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} /> : null}
      {cancel.error ? <ErrorState error={cancel.error} /> : null}
      {items.length ? (
        <ul className="job-list" aria-label="Recordings">
          {items.map((j) => (
            <li key={j.id}>
              <JobBadge status={j.status} stopping={j.cancelRequested && active(j)} />
              <span className="grow">
                {j.fileName ?? 'unnamed'} <span className="muted small">{audioDetail(j)}</span>
                {j.provider === 'mock' ? <span className="small block muted">Transcript from the built-in stand-in, not from the audio.</span> : null}
                {j.errorCode && j.status !== 'completed' ? <span className="small block">{describeJobError(j.errorCode)}{j.status === 'queued' ? ' It will be tried again.' : ''}</span> : null}
              </span>
              {j.conversationId ? <Link to={`/conversations/${j.conversationId}`}>Transcript</Link> : null}
              {active(j) && !j.cancelRequested && can('ingestion:create') ? <CancelButton name={j.fileName ?? 'recording'} pending={cancel.isPending} onClick={() => cancel.mutate(j.id)} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
