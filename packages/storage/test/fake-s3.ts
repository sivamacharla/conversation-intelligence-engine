/** Just enough of S3's HTTP interface for the client library, with switches for what goes wrong in real life. */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Fault {
  /** Requests it applies to, for example "PUT part". */
  on: (kind: string) => boolean;
  /** How many of them; every one when absent. */
  times?: number;
  status?: number;
  code?: string;
  /** Close the connection instead of answering; for reads, after half the body. */
  drop?: boolean;
  /** Send different bytes than were stored. */
  corrupt?: boolean;
  delayMs?: number;
}

/** The client may send bodies in signed chunks: sizes in hex, then a trailer with the checksum. */
function decode(req: IncomingMessage, body: Buffer): Buffer {
  if (!String(req.headers['content-encoding'] ?? '').includes('aws-chunked')) return body;
  const parts: Buffer[] = [];
  for (let at = 0; ; ) {
    const eol = body.indexOf('\r\n', at);
    const size = parseInt(body.toString('latin1', at, eol).split(';')[0]!, 16);
    if (!size) return Buffer.concat(parts);
    parts.push(body.subarray(eol + 2, eol + 2 + size));
    at = eol + 2 + size + 2;
  }
}

export class FakeS3 {
  readonly objects = new Map<string, { data: Buffer; modified: Date }>();
  readonly uploads = new Map<string, Map<number, Buffer>>();
  readonly seen: string[] = [];
  faults: Fault[] = [];
  url = '';
  private readonly server = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }
  reset(): void {
    this.objects.clear();
    this.uploads.clear();
    this.seen.length = 0;
    this.faults = [];
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, this.url);
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    const q = url.searchParams;
    const kind = q.has('uploads') ? 'POST create' : q.has('partNumber') ? 'PUT part' : q.has('uploadId') ? (req.method === 'DELETE' ? 'DELETE upload' : 'POST complete') : q.has('list-type') ? 'GET list' : `${req.method} ${key ? 'object' : 'bucket'}`;
    this.seen.push(kind);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = decode(req, Buffer.concat(chunks));
    const fault = this.faults.find((f) => f.on(kind) && (f.times === undefined || f.times-- > 0));
    if (fault?.delayMs) await new Promise((r) => setTimeout(r, fault.delayMs));
    const error = (status: number, code: string) => void res.writeHead(status, { 'content-type': 'application/xml' }).end(req.method === 'HEAD' ? undefined : `<?xml version="1.0"?><Error><Code>${code}</Code><Message>arn:aws:s3:::secret-bucket-name</Message></Error>`);
    if (fault?.status) return error(fault.status, fault.code ?? 'InternalError');
    if (fault?.drop && kind !== 'GET object') return void res.destroy();
    if (!req.headers.authorization) return error(403, 'AccessDenied');
    const xml = (inner: string) => void res.writeHead(200, { 'content-type': 'application/xml' }).end(`<?xml version="1.0"?>${inner}`);
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('base64');
    switch (kind) {
      case 'POST create': {
        const id = randomUUID();
        this.uploads.set(id, new Map());
        return xml(`<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      case 'PUT part': {
        this.uploads.get(q.get('uploadId')!)?.set(Number(q.get('partNumber')), body);
        return void res.writeHead(200, { etag: `"${sha(body).slice(0, 16)}"`, 'x-amz-checksum-sha256': sha(body) }).end();
      }
      case 'POST complete': {
        const parts = this.uploads.get(q.get('uploadId')!);
        if (!parts) return error(404, 'NoSuchUpload');
        this.objects.set(key, { data: Buffer.concat([...parts].sort(([a], [b]) => a - b).map(([, p]) => p)), modified: new Date() });
        this.uploads.delete(q.get('uploadId')!);
        return xml(`<CompleteMultipartUploadResult><Key>${key}</Key><ETag>"x"</ETag></CompleteMultipartUploadResult>`);
      }
      case 'DELETE upload':
        this.uploads.delete(q.get('uploadId')!);
        return void res.writeHead(204).end();
      case 'PUT object':
        this.objects.set(key, { data: body, modified: new Date() });
        return void res.writeHead(200, { etag: '"x"' }).end();
      case 'DELETE object':
        this.objects.delete(key);
        return void res.writeHead(204).end();
      case 'GET object': {
        const o = this.objects.get(key);
        if (!o) return error(404, 'NoSuchKey');
        const data = fault?.corrupt ? Buffer.concat([o.data.subarray(1), Buffer.from('!')]) : o.data;
        res.writeHead(200, { 'content-length': data.length });
        if (fault?.drop) return void res.write(data.subarray(0, data.length >> 1), () => setTimeout(() => res.destroy(), 20));
        return void res.end(data);
      }
      case 'GET list': {
        // Two per page, so paging is exercised.
        const keys = [...this.objects.keys()].filter((k) => k.startsWith(q.get('prefix') ?? '')).sort();
        const from = Number(q.get('continuation-token') ?? 0);
        const page = keys.slice(from, from + 2);
        const more = from + 2 < keys.length;
        return xml(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ''}${page.map((k) => `<Contents><Key>${k}</Key><Size>${this.objects.get(k)!.data.length}</Size><LastModified>${this.objects.get(k)!.modified.toISOString()}</LastModified></Contents>`).join('')}</ListBucketResult>`);
      }
      case 'HEAD bucket':
        return void res.writeHead(200).end();
      default:
        return error(400, 'NotImplemented');
    }
  }
}
