import {
  ActionDetailDto,
  ActionProposalDto,
  AskResponseDto,
  ChatThreadDetailDto,
  ChatThreadDto,
  FeedbackDto,
  FeedbackSummaryDto,
  InsightDto,
  IntelligenceOverviewDto,
  type ActionStatus,
  type FeedbackBody,
  AnalysisRunDetailDto,
  AnalysisRunDto,
  ConversationDetailDto,
  ConversationFacetsDto,
  ConversationSummaryDto,
  DemoUserDto,
  ExtractionDto,
  IngestionBatchDto,
  IngestionLimitsDto,
  IngestionRejectionDto,
  MeDto,
  pageSchema,
  TaxonomyDetailDto,
  TaxonomyDto,
  TopicConversationDto,
  UploadResultDto,
  type CreateAnalysisRunBody,
} from '@cie/contracts';
import { z } from 'zod';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId: string | null,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface ErrorBody {
  error?: { code?: string; message?: string; requestId?: string; details?: unknown };
}

async function toApiError(res: Response): Promise<ApiError> {
  let body: ErrorBody = {};
  try {
    body = (await res.json()) as ErrorBody;
  } catch {
    // Non-JSON error (for example a proxy failure while the API is down).
  }
  const fallback = res.status === 502 || res.status === 504 ? 'The API is not reachable. Is it running?' : `Request failed (${res.status}).`;
  return new ApiError(
    res.status,
    body.error?.code ?? 'http_error',
    body.error?.message ?? fallback,
    body.error?.requestId ?? res.headers.get('x-request-id'),
    body.error?.details,
  );
}

const INVALID_RESPONSE = 'The server sent a response this app cannot read. Try again, or reload the page.';

/**
 * Checks a successful response against its contract schema (D9). A 2xx with an HTML page (a proxy
 * or captive portal), an empty body or the wrong shape becomes an ApiError instead of a crash.
 */
function parseBody<T>(schema: z.ZodType<T>, body: unknown, status: number, requestId: string | null): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError(status, 'invalid_response', INVALID_RESPONSE, requestId);
  return parsed.data;
}

/** Cookie session; mutations carry the client header the API uses as its CSRF check. */
async function request<T>(method: 'GET' | 'POST', path: string, schema: z.ZodType<T> | null, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        ...(method === 'POST' ? { 'x-cie-client': 'web' } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network_error', 'Network error: the API could not be reached.', null);
  }
  if (!res.ok) throw await toApiError(res);
  const requestId = res.headers.get('x-request-id');
  if (schema === null) return undefined as T;
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new ApiError(res.status, 'invalid_response', INVALID_RESPONSE, requestId);
  }
  return parseBody(schema, json, res.status, requestId);
}

const MeResponse = z.object({ me: MeDto });
const DemoUsersResponse = z.object({ items: z.array(DemoUserDto) });
const BatchPage = pageSchema(IngestionBatchDto);
const RejectionPage = pageSchema(IngestionRejectionDto);
const ConversationPage = pageSchema(ConversationSummaryDto);
const RunPage = pageSchema(AnalysisRunDto);
const TaxonomyPage = pageSchema(TaxonomyDto);
const TopicConversationPage = pageSchema(TopicConversationDto);
const StartRunResponse = z.object({ run: AnalysisRunDetailDto, replayed: z.boolean() });
/** What the start form sends; the server fills in defaults. */
export type StartRunInput = Omit<CreateAnalysisRunBody, 'options' | 'budget'> & { options?: Partial<CreateAnalysisRunBody['options']>; budget?: Partial<CreateAnalysisRunBody['budget']> };

export function qs(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  const s = search.toString();
  return s ? `?${s}` : '';
}

const Items = <T,>(schema: z.ZodType<T>) => z.object({ items: z.array(schema) });
const Decision = z.object({ action: ActionDetailDto, replayed: z.boolean() });
const MetricRow = z.object({ route: z.string(), count: z.number(), errors: z.number(), byStatus: z.record(z.string(), z.number()), p50: z.number(), p95: z.number(), p99: z.number(), sample: z.number() });
export const OpsMetricsDto = z.object({
  api: z.object({ uptimeSec: z.number(), rssBytes: z.number(), heapUsedBytes: z.number(), requests: z.array(MetricRow) }),
  window: z.object({ from: z.string(), to: z.string() }),
  llm: z.array(z.object({ purpose: z.string(), provider: z.string(), model: z.string(), calls: z.number(), failures: z.number(), byErrorKind: z.record(z.string(), z.number()), estimatedUsage: z.number(), inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number(), unpricedCalls: z.number(), p50Ms: z.number(), p95Ms: z.number() })),
  tasks: z.array(z.object({ stage: z.string(), finished: z.number(), succeeded: z.number(), failed: z.number(), retried: z.number(), p50Ms: z.number().nullable(), p95Ms: z.number().nullable(), perHour: z.number() })),
  queue: z.object({ outboxPending: z.number(), outboxOldestAgeMs: z.number().nullable(), tasksQueued: z.number(), tasksRunning: z.number(), ingestionJobsQueued: z.number(), ingestionJobsRunning: z.number(), actionsApproved: z.number(), actionsExecuting: z.number() }),
});
export type OpsMetricsDto = z.infer<typeof OpsMetricsDto>;
export interface OverviewFilters {
  from: string;
  to: string;
  minSupport?: number;
  product?: string;
  region?: string;
}
export type DecisionKind = 'approve' | 'reject' | 'cancel' | 'retry';

export const api = {
  demoUsers: () => request('GET', '/v1/auth/demo-users', DemoUsersResponse),
  login: (email: string) => request('POST', '/v1/auth/demo-login', MeResponse, { email }),
  logout: () => request<void>('POST', '/v1/auth/logout', null),
  me: () => request('GET', '/v1/me', MeDto),
  limits: () => request('GET', '/v1/ingestion/limits', IngestionLimitsDto),
  batches: (cursor?: string) => request('GET', `/v1/ingestion/batches${qs({ limit: 20, cursor })}`, BatchPage),
  batch: (id: string) => request('GET', `/v1/ingestion/batches/${encodeURIComponent(id)}`, IngestionBatchDto),
  rejections: (id: string, cursor?: string) =>
    request('GET', `/v1/ingestion/batches/${encodeURIComponent(id)}/rejections${qs({ limit: 50, cursor })}`, RejectionPage),
  conversations: (filters: ConversationFilters, cursor?: string) =>
    request('GET', `/v1/conversations${qs({ ...filters, limit: 25, cursor })}`, ConversationPage),
  facets: (batchId?: string) => request('GET', `/v1/conversations/facets${qs({ batchId })}`, ConversationFacetsDto),
  conversation: (id: string) => request('GET', `/v1/conversations/${encodeURIComponent(id)}`, ConversationDetailDto),
  analysisRuns: (cursor?: string) => request('GET', `/v1/analysis/runs${qs({ limit: 20, cursor })}`, RunPage),
  analysisRun: (id: string) => request('GET', `/v1/analysis/runs/${encodeURIComponent(id)}`, AnalysisRunDetailDto),
  /** The key is reused when the same submission is retried, so a lost response cannot start a second run. */
  startRun: (body: StartRunInput, idempotencyKey: string) => request('POST', '/v1/analysis/runs', StartRunResponse, body, { 'idempotency-key': idempotencyKey }),
  cancelRun: (id: string) => request('POST', `/v1/analysis/runs/${encodeURIComponent(id)}/cancel`, AnalysisRunDetailDto, {}),
  taxonomies: (cursor?: string) => request('GET', `/v1/analysis/taxonomies${qs({ limit: 20, cursor })}`, TaxonomyPage),
  taxonomy: (id: string) => request('GET', `/v1/analysis/taxonomies/${encodeURIComponent(id)}`, TaxonomyDetailDto),
  topicConversations: (topicId: string, cursor?: string) =>
    request('GET', `/v1/analysis/topics/${encodeURIComponent(topicId)}/conversations${qs({ limit: 25, cursor })}`, TopicConversationPage),
  extraction: (conversationId: string) => request('GET', `/v1/analysis/conversations/${encodeURIComponent(conversationId)}/extraction`, ExtractionDto),
  overview: (f: OverviewFilters) => request('GET', `/v1/intelligence/overview${qs({ ...f })}`, IntelligenceOverviewDto),
  threads: () => request('GET', '/v1/chat/threads', Items(ChatThreadDto)),
  thread: (id: string) => request('GET', `/v1/chat/threads/${encodeURIComponent(id)}`, ChatThreadDetailDto),
  createThread: (title?: string) => request('POST', '/v1/chat/threads', ChatThreadDto, title ? { title } : {}),
  ask: (threadId: string, question: string) => request('POST', `/v1/chat/threads/${encodeURIComponent(threadId)}/messages`, AskResponseDto, { question }),
  insights: () => request('GET', '/v1/insights', Items(InsightDto)),
  generateInsights: (f: OverviewFilters) => request('POST', '/v1/insights/generate', Items(InsightDto), f),
  propose: (insightId: string) => request('POST', `/v1/insights/${encodeURIComponent(insightId)}/propose`, ActionDetailDto, {}),
  actions: (status?: ActionStatus) => request('GET', `/v1/actions${qs({ status })}`, Items(ActionProposalDto)),
  action: (id: string) => request('GET', `/v1/actions/${encodeURIComponent(id)}`, ActionDetailDto),
  decide: (id: string, decision: DecisionKind, note?: string) => request('POST', `/v1/actions/${encodeURIComponent(id)}/${decision}`, Decision, note ? { note } : {}),
  feedback: (body: FeedbackBody) => request('POST', '/v1/feedback', FeedbackDto, body),
  feedbackSummary: () => request('GET', '/v1/feedback/summary', FeedbackSummaryDto),
  opsMetrics: (window: '1h' | '24h' | '7d') => request('GET', `/v1/ops/metrics${qs({ window })}`, OpsMetricsDto),
};

export interface ConversationFilters {
  batchId?: string;
  product?: string;
  region?: string;
  team?: string;
  from?: string;
  to?: string;
  q?: string;
}

export interface UploadHandle {
  promise: Promise<{ status: number; body: UploadResultDto }>;
  abort: () => void;
}

/** XHR rather than fetch, because fetch cannot report upload progress. */
export function uploadFile(file: File, idempotencyKey: string, onProgress: (fraction: number) => void): UploadHandle {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<{ status: number; body: UploadResultDto }>((resolve, reject) => {
    xhr.open('POST', '/v1/ingestion/batches');
    xhr.withCredentials = true;
    xhr.setRequestHeader('x-cie-client', 'web');
    xhr.setRequestHeader('idempotency-key', idempotencyKey);
    xhr.setRequestHeader('accept', 'application/json');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onerror = () => reject(new ApiError(0, 'network_error', 'Network error during upload.', null));
    xhr.onabort = () => reject(new ApiError(0, 'aborted', 'Upload cancelled.', null));
    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        // handled below
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        const parsed = UploadResultDto.safeParse(body);
        if (parsed.success) return resolve({ status: xhr.status, body: parsed.data });
        return reject(new ApiError(xhr.status, 'invalid_response', INVALID_RESPONSE, xhr.getResponseHeader('x-request-id')));
      }
      const err = (body as ErrorBody | null)?.error;
      reject(
        new ApiError(
          xhr.status,
          err?.code ?? 'http_error',
          err?.message ?? `Upload failed (${xhr.status}).`,
          err?.requestId ?? xhr.getResponseHeader('x-request-id'),
          err?.details,
        ),
      );
    };
    const form = new FormData();
    form.append('file', file, file.name);
    xhr.send(form);
  });
  return { promise, abort: () => xhr.abort() };
}
