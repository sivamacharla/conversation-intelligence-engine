/** The deployment against a pretend AWS: what happens in which order, and what happens when it goes wrong. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deploy, webFiles, withImage } from '../deploy-aws.mjs';

const TAG = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const env = { AWS_REGION: 'us-east-1', CLUSTER: 'cie-test', SERVICES: 'api,worker', REPOSITORY: 'cie-test', SUBNETS: 'subnet-1,subnet-2', SECURITY_GROUP: 'sg-1', PUBLIC_IP: 'ENABLED', SITE_URL: 'https://site.test', WEB_BUCKET: 'web', DISTRIBUTION_ID: 'E1' };
let dir;
let state;
const read = () => JSON.parse(readFileSync(state, 'utf8'));
const lines = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cie-deploy-'));
  state = join(dir, 'state.json');
  mkdirSync(join(dir, 'web/assets'), { recursive: true });
  writeFileSync(join(dir, 'web/index.html'), '<p>new</p>');
  writeFileSync(join(dir, 'web/assets/app-1a2b.js'), 'new()');
  process.env.FAKE_AWS_STATE = state;
  process.env.CIE_AWS_CLI = `${process.execPath} ${fileURLToPath(new URL('fake-aws.mjs', import.meta.url))}`;
  lines.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(faults = {}, options = {}) {
  const old = (family) => ({ running: `arn:td/cie-test-${family}:1`, next: null, rollout: 'COMPLETED', looks: 0 });
  writeFileSync(state, JSON.stringify({ faults, log: [], registered: [], services: { api: old('api'), worker: old('worker') }, bucket: { 'index.html': { body: '<p>old</p>' } } }));
  const fetchImpl = async (url) => {
    if (url.endsWith('/health/ready')) return faults.site ? new Response('', { status: 503 }) : Response.json({ status: 'ready', checks: { database: 'ok', storage: faults.storage ? 'unavailable' : 'ok' } });
    return new Response(read().bucket['index.html'].body);
  };
  return deploy({ tag: TAG, web: join(dir, 'web'), env, log: (l) => lines.push(l), pollMs: 1, timeoutMs: 60_000, fetchImpl, ...options });
}
const at = (entry) => read().log.indexOf(entry);
/** These happened, in this order. */
const inOrder = (...entries) => {
  const found = entries.map(at);
  assert.ok(found.every((i, n) => i >= 0 && (n === 0 || i > found[n - 1])), `${JSON.stringify(entries)} at ${found}\n${read().log.join('\n')}`);
};

test('migrates, then moves the services, then publishes the page last', { skip: process.execPath.includes(' ') }, async () => {
  await run();
  const s = read();
  inOrder('ecs run-task arn:td/cie-test-migrate:2', 'ecs update-service api', 'ecs update-service worker', 's3api put-object assets/app-1a2b.js', 's3api put-object index.html', 'cloudfront create-invalidation');
  assert.deepEqual([s.services.api.running, s.services.worker.running], ['arn:td/cie-test-api:2', 'arn:td/cie-test-worker:2']);
  assert.equal(s.bucket['index.html'].cache, 'no-cache');
  assert.match(s.bucket['assets/app-1a2b.js'].cache, /immutable/);
  assert.match(s.bucket['assets/app-1a2b.js'].type, /^text\/javascript/);
  for (const r of s.registered) assert.ok(r.containerDefinitions[0].image.endsWith(`/x:${TAG}`));
  assert.match(lines.at(-1), /is ready on bbbbbbbbbbbb/);
});

test('an answer from before the update is not taken for a rollback', { skip: process.execPath.includes(' ') }, async () => {
  await run({ stale: true });
  assert.equal(read().services.worker.running, 'arn:td/cie-test-worker:2');
});

test('a migration that fails or cannot start changes nothing', { skip: process.execPath.includes(' ') }, async () => {
  await assert.rejects(run({ migration: true }), /migration failed \(exit code 1.*Nothing was changed/);
  assert.ok(lines.some((l) => l.includes('P3009')));
  await assert.rejects(run({ noCapacity: true }), /did not start: RESOURCE:CPU/);
  assert.equal(at('ecs update-service api'), -1);
  assert.equal(read().bucket['index.html'].body, '<p>old</p>');
});

test('a version that never becomes healthy is undone, and the web app is not touched', { skip: process.execPath.includes(' ') }, async () => {
  await assert.rejects(run({ unhealthy: 'worker' }), /undone: worker did not become healthy: rolled back/);
  const s = read();
  assert.deepEqual([s.services.api.running, s.services.worker.running], ['arn:td/cie-test-api:1', 'arn:td/cie-test-worker:1']);
  assert.equal(at('s3api put-object index.html'), -1);
  assert.match(lines.at(-1), /healthy again/);
});

test('a site that does not answer, or has lost its storage, gets the old version and the old page back', { skip: process.execPath.includes(' '), timeout: 200_000 }, async (t) => {
  // The wait of at least a minute for a new site is skipped over.
  const now = Date.now;
  t.after(() => { Date.now = now; });
  for (const [fault, reason] of [[{ site: true }, /HTTP 503/], [{ storage: true }, /upload storage is not available/]]) {
    let calls = 0;
    Date.now = () => now() + (read().bucket['index.html'].body === '<p>new</p>' ? 7_000 * calls++ : 0);
    await assert.rejects(run(fault), reason);
    const s = read();
    assert.equal(s.services.api.running, 'arn:td/cie-test-api:1');
    assert.equal(s.bucket['index.html'].body, '<p>old</p>');
  }
});

test('refuses a tag that can move, and names a missing setting', async () => {
  await assert.rejects(deploy({ tag: 'latest', env }), /--tag must be the commit/);
  await assert.rejects(deploy({ tag: TAG, env: {} }), /CLUSTER is not set/);
});

test('a new version keeps every setting and changes the image only', () => {
  const d = { family: 'f', revision: 7, taskDefinitionArn: 'x', compatibilities: ['EC2'], cpu: '256', containerDefinitions: [{ name: 'c', image: 'host:5000/a/b:old', secrets: [{ name: 'S', valueFrom: 'arn' }] }] };
  assert.deepEqual(withImage(d, 'abc1234'), { family: 'f', cpu: '256', containerDefinitions: [{ name: 'c', image: 'host:5000/a/b:abc1234', secrets: [{ name: 'S', valueFrom: 'arn' }] }] });
  assert.deepEqual(webFiles(join(dir, 'web')).map((f) => f.key), ['assets/app-1a2b.js', 'index.html']);
});
