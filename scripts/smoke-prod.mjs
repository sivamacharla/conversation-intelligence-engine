#!/usr/bin/env node
/**
 * End-to-end check of a running production stack (docker-compose.prod.yml), through its public HTTPS
 * address, on a throwaway organization that it deletes at the end:
 *   NODE_EXTRA_CA_CERTS=<tls.crt> node scripts/smoke-prod.mjs --env-file production.env [--faults]
 * With --faults it also kills the worker and restarts PostgreSQL and Redis during work, and takes a
 * backup and restores it into a second database. Only for a stack without real data.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
const created = compose('run', '--rm', '--no-deps', 'api', 'dist/admin.js', '--slug', slug, '--name', 'Smoke', '--email', email, '--display-name', 'Root');
const token = /#([A-Za-z0-9_-]{43})/.exec(created)?.[1];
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
  } finally {
    if (/^restore_check_[0-9a-f]{8}$/.test(copy)) psql('cie', 'postgres', `DROP DATABASE IF EXISTS "${copy}" WITH (FORCE)`);
    rmSync('backups/smoke', { recursive: true, force: true });
  }
}

const logs = compose('logs', '--no-color', 'api', 'worker', 'transcriber', 'web');
check('logs hold no password, token or phone number', !logs.includes(password) && !logs.includes(token) && !/415-555/.test(logs));
check('traces reach the collector', /Traces|spans/i.test(compose('logs', '--no-color', 'otel-collector')));
check('the organization deletes itself and everything in it', (await call('POST', '/v1/organization/delete', { confirm: slug })).status === 204 && psql('cie', 'cie', `SELECT count(*) FROM organizations WHERE slug = '${slug}'`) === '0');
check('the session ended with it', (await call('GET', '/v1/me')).status === 401);
console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
