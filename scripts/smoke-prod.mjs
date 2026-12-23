#!/usr/bin/env node
/**
 * End-to-end check of a running production stack (docker-compose.prod.yml), through its public HTTPS
 * address, on a throwaway organization that it deletes at the end:
 *   NODE_EXTRA_CA_CERTS=<tls.crt> node scripts/smoke-prod.mjs --env-file production.env [--faults]
 * With --faults it also kills the worker and restarts PostgreSQL and Redis during work, takes a
 * backup and restores it into a second database, leaves a file behind for the workers to clean up, and
 * runs two API containers to see that they share one rate limit. Only for a stack without real data.
 */
import { execFileSync } from 'node:child_process';
import crypto, { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { 'env-file': { type: 'string', default: 'production.env' }, url: { type: 'string', default: 'https://localhost:8443' }, faults: { type: 'boolean', default: false } } });
const compose = (...args) => execFileSync('docker', ['compose', '-f', 'docker-compose.prod.yml', '--env-file', values['env-file'], '--profile', 'audio', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const psql = (user, database, sql) => docker('exec', 'cie-prod-postgres-1', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', database, '-tAc', sql);
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || !detail ? '' : `: ${detail}`}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
async function call(method, path, body, headers = {}) {
  const form = body instanceof FormData;
  const res = await fetch(`${values.url}${path}`, { method, redirect: 'manual', headers: { ...(cookie ? { cookie } : {}), ...(method === 'POST' ? { 'x-cie-client': 'web', origin: values.url } : {}), ...(body && !form ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? (form ? body : JSON.stringify(body)) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}
const until = async (what, fn, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(400)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  throw new Error(`timed out: ${what}`);
};
const upload = (path, name, content, fields = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  f.append('file', new Blob([content]), name);
  return call('POST', path, f);
};
const lines = (n, tag) => Array.from({ length: n }, (_, i) => JSON.stringify({ external_id: `${tag}-${i}`, started_at: new Date(Date.now() - i * 3_600_000).toISOString(), product: i % 2 ? 'Mobile Plans' : 'Home Internet', transcript: `Agent: Hello, how can I help?\nCustomer: I was charged twice, call me at 415-555-01${String(i % 90 + 10)}.\nAgent: I refunded the duplicate charge.\nCustomer: Thank you very much.` })).join('\n');

const slug = `smoke-${randomBytes(4).toString('hex')}`;
const email = `root@${slug}.example`;
const password = randomBytes(18).toString('base64url');

// --- the web server -------------------------------------------------------------------------
const page = await call('GET', '/');
check('the web app is served', page.status === 200 && page.text.includes('id="root"'));
const csp = page.headers.get('content-security-policy') ?? '';
check('content security policy without unsafe-inline or unsafe-eval', csp.includes("script-src 'self'") && !/unsafe-/.test(csp), csp);
for (const h of ['strict-transport-security', 'x-content-type-options', 'x-frame-options', 'referrer-policy']) check(`header ${h}`, Boolean(page.headers.get(h)));
check('the page runs no inline script', !/<script(?![^>]*\ssrc=)/.test(page.text));
check('an unknown asset is 404, not the app', (await call('GET', '/assets/none.js')).status === 404);

// --- sign-in --------------------------------------------------------------------------------
check('demo login does not exist', (await call('POST', '/v1/auth/demo-login', { email: 'admin@harborview.example' })).status === 404);
const bootstrap = (name, mail) => /#([A-Za-z0-9_-]{43})/.exec(compose('run', '--rm', '--no-deps', 'api', 'dist/admin.js', '--slug', name, '--name', 'Smoke', '--email', mail, '--display-name', 'Root'))?.[1];
const cookieOf = (res) => (res.headers.get('set-cookie') ?? '').split(';')[0];
const token = bootstrap(slug, email);
const joined = await call('POST', '/v1/auth/accept-invitation', { token, password });
const set = joined.headers.get('set-cookie') ?? '';
check('the first administrator joins by invitation', joined.status === 200, joined.text.slice(0, 200));
check('the session cookie is HttpOnly, Secure and SameSite=Strict', /HttpOnly/i.test(set) && /Secure/i.test(set) && /SameSite=Strict/i.test(set));
cookie = set.split(';')[0];
check('an invitation works once', (await call('POST', '/v1/auth/accept-invitation', { token, password })).status === 403);
check('a wrong password is refused', (await call('POST', '/v1/auth/login', { email, password: 'not-the-password' })).status === 401);
check('a request from another site is refused', (await call('POST', '/v1/chat/threads', {}, { 'x-cie-client': '' })).status === 403);

// --- the database role ------------------------------------------------------------------------
let ddl = 'allowed';
try { psql('cie_app', 'cie', 'CREATE TABLE smoke_forbidden (id int)'); } catch { ddl = 'refused'; }
check('the services’ database role cannot create tables', ddl === 'refused');

// --- work through queue and workers ------------------------------------------------------------
const job = (await upload('/v1/ingestion/jobs', 'calls.jsonl', lines(120, 'a'))).json?.job;
const done = await until('background upload', async () => { const j = (await call('GET', `/v1/ingestion/jobs/${job.id}`)).json; return ['completed', 'failed'].includes(j.status) && j; });
check('a background upload is processed by the worker container', done.status === 'completed', JSON.stringify(done));
const wav = Buffer.alloc(44 + 16_000 * 2 * 4);
wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
for (let i = 0; i < 64_000; i++) wav.writeInt16LE(Math.round(9_000 * Math.sin(i / 12)) * (i % 32_000 < 24_000 ? 1 : 0), 44 + i * 2);
const audio = (await upload('/v1/audio/jobs', 'call.wav', wav, { startedAt: new Date().toISOString() })).json?.job;
const heard = await until('transcription', async () => { const j = (await call('GET', `/v1/audio/jobs/${audio.id}`)).json; return ['completed', 'failed'].includes(j.status) && j; });
check('a recording is transcribed by the transcription container', heard.status === 'completed' && Boolean(heard.conversationId), JSON.stringify(heard));

const startRun = async (latest) => (await call('POST', '/v1/analysis/runs', { scope: { latest } }, { 'idempotency-key': `smoke-${randomBytes(8).toString('hex')}` })).json.run.id;
const finished = (id, ms) => until('analysis', async () => { const r = (await call('GET', `/v1/analysis/runs/${id}`)).json; return ['succeeded', 'failed', 'cancelled'].includes(r.status) && r; }, ms);
check('an analysis run succeeds', (await finished(await startRun(100))).status === 'succeeded');
const thread = (await call('POST', '/v1/chat/threads', {})).json.id;
const answer = (await call('POST', `/v1/chat/threads/${thread}/messages`, { question: 'What are the most common topics?' })).json;
check('chat answers from the data with sources', answer.message.status === 'answered' && answer.message.statements.some((s) => s.citation), JSON.stringify(answer).slice(0, 300));
const leaked = psql('cie', 'cie', "SELECT count(*) FROM conversations WHERE transcript_text LIKE '%415-555%'");
check('no phone number was stored', leaked === '0', leaked);

// --- who may do what, and to whom -------------------------------------------------------------
const listed = (await call('GET', '/v1/conversations?limit=5')).json;
const somebody = listed.items[0].id;
const viewerMail = `viewer@${slug}.example`;
const invited = (await call('POST', '/v1/members/invitations', { email: viewerMail, displayName: 'Viewer', role: 'viewer' })).json.token;
const viewer = { cookie: cookieOf(await call('POST', '/v1/auth/accept-invitation', { token: invited, password }, { cookie: '' })) };
const asViewer = await Promise.all([call('GET', `/v1/conversations/${somebody}`, undefined, viewer), call('POST', `/v1/conversations/${somebody}/delete`, {}, viewer), call('GET', '/v1/organization/export', undefined, viewer), call('GET', '/v1/members', undefined, viewer)]);
check('a viewer can read, and cannot delete, export or see members', asViewer.map((r) => r.status).join() === '200,403,403,403', asViewer.map((r) => r.status).join());
const otherSlug = `${slug}-b`;
const other = { cookie: cookieOf(await call('POST', '/v1/auth/accept-invitation', { token: bootstrap(otherSlug, `root@${otherSlug}.example`), password }, { cookie: '' })) };
const foreign = await Promise.all([call('GET', `/v1/conversations/${somebody}`, undefined, other), call('POST', `/v1/conversations/${somebody}/delete`, {}, other), call('GET', `/v1/ingestion/jobs/${job.id}`, undefined, other), call('GET', `/v1/audio/jobs/${audio.id}`, undefined, other), call('GET', `/v1/chat/threads/${thread}`, undefined, other)]);
check('another organization\'s administrator gets 404 for every id', foreign.every((r) => r.status === 404), foreign.map((r) => r.status).join());
check('and sees no conversations', (await call('GET', '/v1/conversations?limit=5', undefined, other)).json.items.length === 0);

// --- deleting one conversation ------------------------------------------------------------------
const quoted = (await call('POST', `/v1/chat/threads/${thread}/messages`, { question: 'Show me quotes about billing' })).json.message;
const source = quoted.toolResults.flatMap((r) => r.evidence)[0];
const gone = await call('POST', `/v1/conversations/${source.conversationId}/delete`, {});
const after = (await call('GET', `/v1/chat/threads/${thread}`)).json.messages.find((m) => m.id === quoted.id);
check('a deleted conversation is gone, and so is the stored answer that quoted it', gone.status === 204 && (await call('GET', `/v1/conversations/${source.conversationId}`)).status === 404 && !JSON.stringify(after).includes(source.externalId), after.content);

if (values.faults) {
  const run = await startRun(100);
  docker('kill', 'cie-prod-worker-1'); // SIGKILL
  docker('restart', '--time', '1', 'cie-prod-redis-1');
  docker('start', 'cie-prod-worker-1');
  await sleep(1_000);
  docker('restart', '--time', '5', 'cie-prod-postgres-1');
  const r = await finished(run, 180_000);
  const twice = psql('cie', 'cie', `SELECT count(*) FROM (SELECT conversation_id FROM extractions WHERE run_id = '${run}' GROUP BY 1 HAVING count(*) > 1) d`);
  check('a run survives a killed worker and restarts of Redis and PostgreSQL', r.status === 'succeeded' && twice === '0', `${r.status}, ${twice} repeated`);

  const digest = (db) => psql('cie', db, `SELECT md5(string_agg(t, ',' ORDER BY t)) FROM (SELECT c.id::text || c.content_hash || (SELECT count(*) FROM transcript_segments s WHERE s.conversation_id = c.id) AS t FROM conversations c) x`);
  const backup = execFileSync(process.execPath, ['scripts/backup.mjs', '--out', 'backups/smoke'], { encoding: 'utf8' }).split(' ')[0];
  const copy = `restore_check_${randomBytes(4).toString('hex')}`;
  try {
    const out = execFileSync(process.execPath, ['scripts/restore.mjs', backup, '--as', copy, '--app-role', 'cie_app'], { encoding: 'utf8' });
    check('a backup restores into a new database with the same content', digest('cie') === digest(copy), out);
    check('the services’ role can use the restored database', Number(psql('cie_app', copy, 'SELECT count(*) FROM conversations')) > 0);
    let refused = false;
    try { execFileSync(process.execPath, ['scripts/restore.mjs', backup, '--as', copy], { stdio: 'pipe' }); } catch { refused = true; }
    check('restoring over an existing database is refused', refused);
    // A copy of an old backup holds what was deleted since: see "Restoring" in docs/DEPLOYMENT.md.
  } finally {
    if (/^restore_check_[0-9a-f]{8}$/.test(copy)) psql('cie', 'postgres', `DROP DATABASE IF EXISTS "${copy}" WITH (FORCE)`);
    rmSync('backups/smoke', { recursive: true, force: true });
  }

  // What a process leaves that dies right after its commit: an old file that no job refers to.
  const inApi = (script) => compose('exec', '-T', 'api', '/nodejs/bin/node', '-e', script).trim();
  const orphan = `/data/uploads/${crypto.randomUUID()}.upload`;
  inApi(`const fs = require('fs'); fs.writeFileSync('${orphan}', 'left behind'); fs.utimesSync('${orphan}', 0, 0)`);
  const swept = await until('sweep', async () => inApi(`console.log(require('fs').existsSync('${orphan}'))`) === 'false', 60_000).catch(() => false);
  check('the workers remove a stored file that nothing refers to', swept);

  compose('up', '-d', '--no-build', '--no-recreate', '--scale', 'api=2', '--wait', 'api');
  await sleep(11_000); // nginx looks the addresses up again every 10 s
  const start = new Date().toISOString();
  const tries = [];
  for (let i = 0; i < 60; i++) tries.push((await call('POST', '/v1/auth/login', { email: `nobody${i}@${slug}.example`, password: 'not-the-password' }, { cookie: '' })).status);
  const servedBy = ['cie-prod-api-1', 'cie-prod-api-2'].map((c) => docker('logs', '--since', start, c).split('\n').filter((l) => l.includes('/v1/auth/login')).length);
  const passed = tries.filter((s) => s === 401).length;
  check('two API containers share one sign-in limit', passed > 0 && passed <= 20 && tries.at(-1) === 429 && servedBy.every((n) => n > 0), `${passed} of 60 passed, served ${servedBy.join(' and ')}`);
  compose('up', '-d', '--no-build', '--no-recreate', '--scale', 'api=1', '--wait', 'api');
  await sleep(11_000);
}

const logs = compose('logs', '--no-color', 'api', 'worker', 'transcriber', 'web');
check('logs hold no password, token or phone number', !logs.includes(password) && !logs.includes(token) && !/415-555/.test(logs));
check('traces reach the collector', /Traces|spans/i.test(compose('logs', '--no-color', 'otel-collector')));
check('the organization deletes itself and everything in it', (await call('POST', '/v1/organization/delete', { confirm: slug })).status === 204 && psql('cie', 'cie', `SELECT count(*) FROM organizations WHERE slug = '${slug}'`) === '0');
await call('POST', '/v1/organization/delete', { confirm: otherSlug }, other);
check('the session ended with it', (await call('GET', '/v1/me')).status === 401);
console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
