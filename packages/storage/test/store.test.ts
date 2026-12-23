/**
 * One contract, every store: a folder, S3 through a local fake that can fail on demand, and, when
 * CIE_S3_TEST_ENDPOINT is set, a real S3-compatible server (see docs/DEPLOYMENT.md).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import * as fc from 'fast-check';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createStore, LocalStore, ObjectMissingError, ObjectTooLargeError, ownsKey, readVerified, S3Store, storageConfigFromEnv, StorageIntegrityError, StorageUnavailableError, uploadKey, verify, type ObjectStore } from '../src';
import { FakeS3 } from './fake-s3';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const body = (n: number) => randomBytes(n);
/** Arrives in pieces of uneven size, like a real upload. */
const arriving = (data: Buffer, piece = 65_000) => Readable.from((function* () { for (let at = 0; at < data.length; at += piece) yield data.subarray(at, at + piece); })());
const list = async (s: ObjectStore) => { const out: string[] = []; for await (const o of s.list()) out.push(o.key); return out.sort(); };
const MB = 1024 * 1024;

const fake = new FakeS3();
let dir: string;
const s3 = (over: object = {}) => new S3Store({ bucket: 'uploads', region: 'us-east-1', endpoint: fake.url, forcePathStyle: true, credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 3, requestTimeoutMs: 1_500, ...over });
const real = process.env.CIE_S3_TEST_ENDPOINT;
const stores: Array<[string, () => ObjectStore]> = [
  ['folder', () => new LocalStore(dir)],
  ['S3 (fake)', () => s3()],
  ...(real ? ([['S3 (real server)', () => new S3Store({ bucket: process.env.CIE_S3_TEST_BUCKET ?? 'cie-uploads', region: 'us-east-1', endpoint: real, forcePathStyle: true })]] as Array<[string, () => ObjectStore]>) : []),
];
beforeAll(async () => void (await fake.start()));
afterAll(() => fake.stop());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cie-store-'));
  fake.reset();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.each(stores)('%s', (_name, make) => {
  it('stores what arrives, tells its size, checksum and first bytes, and gives it back', async () => {
    const store = make();
    await store.check();
    for (const size of [1, 5_000, 9 * MB]) {
      const data = body(size);
      const key = uploadKey(A);
      expect(await store.put(key, arriving(data), { maxBytes: 10 * MB })).toEqual({ bytes: size, sha256: sha(data), head: data.subarray(0, 4_096) });
      expect((await readVerified(store, key, sha(data))).equals(data)).toBe(true);
      await verify(store, key, sha(data));
      await store.delete(key);
      await store.delete(key);
      await expect(store.open(key)).rejects.toBeInstanceOf(ObjectMissingError);
    }
  });
  it('an upload over the limit is stopped and leaves nothing', async () => {
    const store = make();
    const key = uploadKey(A);
    await expect(store.put(key, arriving(body(12 * MB)), { maxBytes: 9 * MB })).rejects.toBeInstanceOf(ObjectTooLargeError);
    await expect(store.open(key)).rejects.toBeInstanceOf(ObjectMissingError);
    expect(await list(store)).not.toContain(key);
  });
  it('an upload whose sender goes away, or whose connection breaks, leaves nothing', async () => {
    const store = make();
    const gone = new AbortController();
    const slow = async function* () { yield body(6 * MB); await new Promise((r) => setTimeout(r, 50)); gone.abort(); await new Promise((r) => setTimeout(r, 50)); yield body(6 * MB); };
    const [k1, k2] = [uploadKey(A), uploadKey(A)];
    await expect(store.put(k1, Readable.from(slow()), { maxBytes: 100 * MB, signal: gone.signal })).rejects.toThrow();
    const broken = async function* () { yield body(9 * MB); await Promise.resolve(); throw new Error('connection reset'); };
    await expect(store.put(k2, Readable.from(broken()), { maxBytes: 100 * MB })).rejects.toThrow('connection reset');
    for (const k of [k1, k2]) await expect(store.open(k)).rejects.toBeInstanceOf(ObjectMissingError);
    expect((await list(store)).filter((k) => k.startsWith(k1) || k.startsWith(k2))).toEqual([]);
  });
  it('lists uploads of every organization, and only uploads', async () => {
    const store = make();
    const keys = [uploadKey(A), uploadKey(A), uploadKey(B), uploadKey(B), uploadKey(B)];
    for (const k of keys) await store.put(k, arriving(Buffer.from('x')), { maxBytes: 10 });
    expect((await list(store)).filter((k) => keys.includes(k))).toEqual([...keys].sort());
    for await (const o of store.list()) if (keys.includes(o.key)) expect([o.bytes, Math.abs(o.modifiedAt.getTime() - Date.now()) < 60_000]).toEqual([1, true]);
    for (const k of keys) await store.delete(k);
  });
  it('a key that is not an upload key is refused before anything is touched', async () => {
    const store = make();
    for (const key of ['', '../secret', `org/${A}/../${B}/x.upload`, `org/${A}/x`, '/etc/passwd', 'C:\\Windows\\win.ini', `${uploadKey(A)}/..`, `org/${A}/\0.upload`]) {
      await expect(store.open(key), key).rejects.toMatchObject({ name: 'StorageUnavailableError', reason: 'invalid_key' });
      await expect(store.delete(key), key).rejects.toBeInstanceOf(StorageUnavailableError);
    }
  });
});

describe('S3 when things go wrong', () => {
  const put = (data = body(100)) => { const key = uploadKey(A); return { key, data, done: s3().put(key, arriving(data), { maxBytes: 100 * MB }) }; };
  it('passing trouble is retried: errors, throttling and dropped connections', async () => {
    fake.faults = [{ on: (k) => k === 'PUT object', times: 1, status: 503, code: 'SlowDown' }, { on: (k) => k === 'PUT object', times: 1, drop: true }];
    const u = put();
    await u.done;
    expect(fake.objects.get(u.key)!.data.equals(u.data)).toBe(true);
    expect(fake.seen.filter((k) => k === 'PUT object')).toHaveLength(3);
  });
  it('a large upload is sent in parts; a part that fails is sent again, not the whole file', async () => {
    fake.faults = [{ on: (k) => k === 'PUT part', times: 1, status: 500 }];
    const u = put(body(20 * MB));
    expect((await u.done).sha256).toBe(sha(u.data));
    expect(fake.objects.get(u.key)!.data.equals(u.data)).toBe(true);
    expect(fake.seen.filter((k) => k === 'PUT part')).toHaveLength(4);
    expect(fake.uploads.size).toBe(0);
  });
  it('an outage fails the upload with a code, without the bucket\'s name, and its parts are not kept', async () => {
    fake.faults = [{ on: (k) => k === 'PUT part', status: 503, code: 'ServiceUnavailable' }];
    const error = await put(body(20 * MB)).done.catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'StorageUnavailableError', reason: 'ServiceUnavailable' });
    expect(JSON.stringify(error) + String(error)).not.toMatch(/secret-bucket-name|uploads/);
    expect(fake.objects.size + fake.uploads.size).toBe(0);
  });
  it.each([['ExpiredToken', 400], ['InvalidAccessKeyId', 403], ['AccessDenied', 403], ['NoSuchBucket', 404], ['SlowDown', 503]])('%s while reading is the storage\'s trouble, never "the upload is gone"', async (code, status) => {
    const u = put();
    await u.done;
    fake.faults = [{ on: (k) => k === 'GET object', status, code }];
    await expect(s3().open(u.key)).rejects.toMatchObject({ name: 'StorageUnavailableError', reason: code });
    fake.faults = [];
    expect((await readVerified(s3(), u.key, sha(u.data))).equals(u.data)).toBe(true);
  });
  it('a read that breaks off halfway is trouble, not a short file', async () => {
    const u = put(body(3 * MB));
    await u.done;
    fake.faults = [{ on: (k) => k === 'GET object', drop: true }];
    await expect(readVerified(s3(), u.key, sha(u.data))).rejects.toBeInstanceOf(StorageUnavailableError);
  });
  it('other bytes than were stored are noticed', async () => {
    const u = put();
    await u.done;
    fake.faults = [{ on: (k) => k === 'GET object', corrupt: true }];
    await expect(verify(s3(), u.key, sha(u.data))).rejects.toBeInstanceOf(StorageIntegrityError);
    await expect(readVerified(s3(), u.key, sha(u.data))).rejects.toBeInstanceOf(StorageIntegrityError);
  });
  it('a service that does not answer is given up on', async () => {
    fake.faults = [{ on: () => true, delayMs: 5_000 }];
    const started = Date.now();
    await expect(s3({ maxAttempts: 1, requestTimeoutMs: 300 }).check()).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
  it('a prefix keeps environments in one bucket apart', async () => {
    const [staging, live] = [s3({ prefix: 'staging/' }), s3({ prefix: 'live/' })];
    const key = uploadKey(A);
    await staging.put(key, arriving(Buffer.from('s')), { maxBytes: 9 });
    expect([...fake.objects.keys()]).toEqual([`staging/${key}`]);
    expect([await list(staging), await list(live)]).toEqual([[key], []]);
    await expect(live.open(key)).rejects.toBeInstanceOf(ObjectMissingError);
  });
});

describe.skipIf(!real)('access to the real server', () => {
  const at = (accessKeyId: string, secretAccessKey = 'cie_local_dev_only') => new S3Store({ bucket: process.env.CIE_S3_TEST_BUCKET ?? 'cie-uploads', region: 'us-east-1', endpoint: real, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey }, maxAttempts: 1 });
  it('another identity, a wrong secret and no identity can neither read, write, list nor delete', async () => {
    const app = at('cie_local_app');
    const key = uploadKey(A);
    const data = Buffer.from('private');
    await app.put(key, arriving(data), { maxBytes: 99 });
    for (const other of [at('cie_local_stranger'), at('cie_local_app', 'wrong'), at('nobody')]) {
      await expect(other.open(key)).rejects.toBeInstanceOf(StorageUnavailableError);
      await expect(other.put(uploadKey(A), arriving(data), { maxBytes: 99 })).rejects.toBeInstanceOf(StorageUnavailableError);
      await expect(other.delete(key)).rejects.toBeInstanceOf(StorageUnavailableError);
      await expect(list(other)).rejects.toBeInstanceOf(StorageUnavailableError);
    }
    expect((await fetch(`${real}/${process.env.CIE_S3_TEST_BUCKET ?? 'cie-uploads'}/${key}`)).status).toBe(403);
    expect((await readVerified(app, key, sha(data))).toString()).toBe('private');
    await app.delete(key);
  });
});

describe('the folder when things go wrong', () => {
  it('a missing folder is a volume that is not mounted, a missing file in it is gone', async () => {
    const store = new LocalStore(dir);
    const key = uploadKey(A);
    await store.put(key, arriving(Buffer.from('x')), { maxBytes: 9 });
    renameSync(dir, `${dir}-away`);
    try {
      await expect(store.open(key)).rejects.toMatchObject({ name: 'StorageUnavailableError', reason: 'ENOENT' });
    } finally {
      renameSync(`${dir}-away`, dir);
    }
    await expect(store.open(uploadKey(A))).rejects.toBeInstanceOf(ObjectMissingError);
  });
  it('a file where the folder should be is reported by its code only', async () => {
    const blocked = join(dir, 'file');
    writeFileSync(blocked, '');
    const error = await new LocalStore(join(blocked, 'uploads')).put(uploadKey(A), arriving(Buffer.from('x')), { maxBytes: 9 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StorageUnavailableError);
    expect(String(error)).not.toContain(dir);
  });
  it('what a crash left half written is listed and can be removed; other files are ignored', async () => {
    const store = new LocalStore(dir);
    const key = uploadKey(A);
    await store.put(key, arriving(Buffer.from('x')), { maxBytes: 9 });
    writeFileSync(join(dir, `${key}.partial`), 'half');
    writeFileSync(join(dir, 'notes.txt'), 'mine');
    expect(await list(store)).toEqual([key, `${key}.partial`]);
    await store.delete(`${key}.partial`);
    expect(await list(store)).toEqual([key]);
    expect(existsSync(join(dir, 'notes.txt'))).toBe(true);
  });
  it('uploads from before keys had an owner still work, wherever the API had the folder mounted, and only in this folder', async () => {
    const store = new LocalStore(dir);
    const old = join(dir, '7c2ccdb5-437a-4573-a79d-7bb9b08aa5e1.upload');
    writeFileSync(old, 'old');
    expect((await readVerified(store, old, sha(Buffer.from('old')))).toString()).toBe('old');
    // The same volume under another path: the name decides, and the file outside is not looked at.
    const elsewhere = `/data/uploads/${basename(old)}`;
    expect((await readVerified(store, elsewhere, sha(Buffer.from('old')))).toString()).toBe('old');
    mkdirSync(join(dir, 'other'));
    const other = new LocalStore(join(dir, 'other'));
    await expect(other.open(old)).rejects.toBeInstanceOf(ObjectMissingError);
    await other.delete(old);
    expect(existsSync(old)).toBe(true);
    await expect(store.open(join(dir, 'secrets.txt'))).rejects.toMatchObject({ reason: 'invalid_key' });
  });
  it.skipIf(process.platform === 'win32')('files are readable by the service only', async () => {
    await new LocalStore(dir).put(uploadKey(A), arriving(Buffer.from('x')), { maxBytes: 9 });
    const org = join(dir, 'org', A);
    expect(statSync(org).mode & 0o777).toBe(0o700);
    expect(statSync(join(org, readdirSync(org)[0]!)).mode & 0o777).toBe(0o600);
  });
});

describe('keys', () => {
  it('belong to one organization, and nothing else passes for a key of it', async () => {
    const key = uploadKey(A);
    expect([ownsKey(A, key), ownsKey(B, key)]).toEqual([true, false]);
    expect(() => uploadKey('../..')).toThrow(RangeError);
    // Saved before keys had an owner.
    expect(ownsKey(A, '/data/uploads/7c2ccdb5-437a-4573-a79d-7bb9b08aa5e1.upload')).toBe(true);
    await fc.assert(fc.property(fc.string(), (s) => !ownsKey(A, s) && !ownsKey(A, `org/${B}/${s}`) && !ownsKey(A, `org/${s}`)), { numRuns: Number(process.env.CIE_FUZZ_RUNS ?? 500) });
  });
});

describe('configuration', () => {
  it('is a folder by default; S3 only when chosen and complete, and never with keys in it', () => {
    expect(storageConfigFromEnv({ S3_BUCKET: 'b-1', S3_REGION: 'us-east-1' }, '/tmp/x')).toEqual({ driver: 'local', dir: '/tmp/x', explicit: false });
    expect(storageConfigFromEnv({ INGEST_STORAGE_DIR: '/data' }, '/tmp/x')).toEqual({ driver: 'local', dir: '/data', explicit: true });
    expect(() => storageConfigFromEnv({ STORAGE_DRIVER: 's3', S3_BUCKET: 'my-bucket' }, '/x')).toThrow('S3_REGION');
    expect(() => storageConfigFromEnv({ STORAGE_DRIVER: 's3', S3_BUCKET: 'Not A Bucket', S3_REGION: 'us-east-1' }, '/x')).toThrow(/S3_BUCKET$/);
    const config = storageConfigFromEnv({ STORAGE_DRIVER: 's3', S3_BUCKET: 'my-bucket', S3_REGION: 'eu-west-1', S3_PREFIX: 'live/', S3_ENDPOINT: '', AWS_SECRET_ACCESS_KEY: 'do-not-copy' }, '/x');
    expect(config).toEqual({ driver: 's3', bucket: 'my-bucket', region: 'eu-west-1', forcePathStyle: false, prefix: 'live/' });
    expect(createStore(config)).toBeInstanceOf(S3Store);
  });
});
