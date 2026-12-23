/** The response is larger than the caller accepts. */
export class ResponseTooLargeError extends Error {
  constructor() {
    super('The response is too large.');
    this.name = 'ResponseTooLargeError';
  }
}

/**
 * Reads a JSON response of an outside service without trusting its size. `Response.json()` buffers
 * whatever arrives, so an answer that never ends would fill the process's memory; this stops at
 * `maxBytes` and closes the connection. Throws SyntaxError for a body that is not JSON.
 */
export async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError();
  }
  const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  if (!reader) return JSON.parse('') as unknown;
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode()) as unknown;
}
