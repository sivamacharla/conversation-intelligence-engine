import type {
  ConversationDetailDto,
  ConversationFacetsDto,
  ConversationSummaryDto,
  DemoUserDto,
  IngestionBatchDto,
  IngestionLimitsDto,
  IngestionRejectionDto,
  MeDto,
  Page,
  UploadResultDto,
} from '@cie/contracts';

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

/** Cookie session; mutations carry the client header the API uses as its CSRF check. */
async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        ...(method === 'POST' ? { 'x-cie-client': 'web' } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network_error', 'Network error: the API could not be reached.', null);
  }
  if (!res.ok) throw await toApiError(res);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export function qs(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  const s = search.toString();
  return s ? `?${s}` : '';
}

export const api = {
  demoUsers: () => request<{ items: DemoUserDto[] }>('GET', '/v1/auth/demo-users'),
  login: (email: string) => request<{ me: MeDto }>('POST', '/v1/auth/demo-login', { email }),
  logout: () => request<void>('POST', '/v1/auth/logout'),
  me: () => request<MeDto>('GET', '/v1/me'),
  limits: () => request<IngestionLimitsDto>('GET', '/v1/ingestion/limits'),
  batches: (cursor?: string) => request<Page<IngestionBatchDto>>('GET', `/v1/ingestion/batches${qs({ limit: 20, cursor })}`),
  batch: (id: string) => request<IngestionBatchDto>('GET', `/v1/ingestion/batches/${encodeURIComponent(id)}`),
  rejections: (id: string, cursor?: string) =>
    request<Page<IngestionRejectionDto>>('GET', `/v1/ingestion/batches/${encodeURIComponent(id)}/rejections${qs({ limit: 50, cursor })}`),
  conversations: (filters: ConversationFilters, cursor?: string) =>
    request<Page<ConversationSummaryDto>>('GET', `/v1/conversations${qs({ ...filters, limit: 25, cursor })}`),
  facets: (batchId?: string) => request<ConversationFacetsDto>('GET', `/v1/conversations/facets${qs({ batchId })}`),
  conversation: (id: string) => request<ConversationDetailDto>('GET', `/v1/conversations/${encodeURIComponent(id)}`),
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
      if (xhr.status >= 200 && xhr.status < 300) return resolve({ status: xhr.status, body: body as UploadResultDto });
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
