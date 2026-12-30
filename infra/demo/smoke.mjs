// Checks a running demo from the outside: what visitors need works, and the rest is refused.
//   node infra/demo/smoke.mjs https://example.onrender.com
const base = (process.argv[2] ?? 'http://localhost:8080').replace(/\/$/, '');
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}\n`);
};
const call = async (path, { token, body, method = body ? 'POST' : 'GET', headers } = {}) => {
  const started = performance.now();
  const r = await fetch(base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text, headers: r.headers, ms: Math.round(performance.now() - started) };
};
const signIn = async (email) => (await call('/v1/auth/demo-login', { body: { email, issueBearerToken: true } })).json?.token;

const page = await call('/');
check('the web app loads', page.status === 200 && page.text.includes('<div id="root"'), `${page.ms} ms`);
check('security headers are set', page.headers.get('content-security-policy')?.includes("default-src 'none'"));
const version = await call('/version.json');
check('the version names the model honestly', version.json?.model.startsWith('mock'), `commit ${version.json?.commit}`);
check('health', (await call('/health/ready')).status === 200);
const users = (await call('/v1/auth/demo-users')).json?.items ?? [];
check('no administrator is offered', users.length === 3 && !users.some((u) => u.role === 'admin'), users.map((u) => u.role).join(', '));
check('the administrator cannot sign in', (await call('/v1/auth/demo-login', { body: { email: 'admin@harborview.example' } })).status === 401);
check('data needs a session', (await call('/v1/conversations')).status === 401);

const token = await signIn('analyst@harborview.example');
const list = await call('/v1/conversations', { token });
check('conversations are listed', list.json?.items?.length > 0, `${list.ms} ms`);
const runs = (await call('/v1/analysis/runs', { token })).json?.items ?? [];
check('an analysis run is ready', runs.some((r) => r.status === 'succeeded'));
let quoted = 0;
for (const c of list.json.items.slice(0, 5)) {
  const x = await call(`/v1/analysis/conversations/${c.id}/extraction`, { token });
  if (x.status === 200 && /"quote":"[^"]/.test(x.text)) quoted++;
}
check('extracted facts carry quotes', quoted > 0, `${quoted} of 5`);
const max = (await call('/v1/conversations/facets', { token })).json.dateRange.max;
const to = new Date(Date.parse(max) + 1);
const window = { from: new Date(to - 42 * 86_400_000).toISOString(), to: to.toISOString() };
const overview = await call(`/v1/intelligence/overview?${new URLSearchParams(window)}`, { token });
check('issue trends are computed', overview.json?.topics?.length > 3, `${overview.ms} ms`);

const thread = (await call('/v1/chat/threads', { token, body: {} })).json;
const answer = await call(`/v1/chat/threads/${thread.id}/messages`, { token, body: { question: 'Show me evidence of billing complaints.' } });
check('a question is answered from the data', answer.json?.message?.status === 'answered' && answer.text.includes('"quote"'), `${answer.ms} ms`);
const why = await call(`/v1/chat/threads/${thread.id}/messages`, { token, body: { question: 'What will the weather be tomorrow?' } });
check('a question the data cannot answer is not answered', why.status === 200 && why.json.message.status !== 'answered', why.json?.message?.status);
check('other visitors’ questions are not listed', (await call('/v1/chat/threads', { token })).json?.items.length === 0);

const actions = (await call('/v1/actions', { token })).json?.items ?? [];
const open = actions.find((a) => a.status === 'pending_approval');
check('the analyst cannot approve', open ? (await call(`/v1/actions/${open.id}/approve`, { token, body: {} })).status === 403 : actions.length > 0, open ? '' : 'none open, skipped');
if (open && !process.argv.includes('--read-only')) {
  const approver = await signIn('approver@harborview.example');
  const approved = await call(`/v1/actions/${open.id}/approve`, { token: approver, body: { note: 'text from a visitor' } });
  check('the approver can', approved.status === 200);
  let status = '';
  for (let i = 0; i < 40 && status !== 'executed'; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const action = await call(`/v1/actions/${open.id}`, { token: approver });
    status = action.json?.status;
    if (i === 0) check('the approval note is dropped', !action.text.includes('text from a visitor'));
  }
  check('the worker runs the approved action', status === 'executed', status);
}

for (const [path, body] of [
  ['/v1/ingestion/batches', {}], ['/v1/ingestion/jobs', {}], ['/v1/audio/jobs', {}], ['/v1/feedback', {}],
  ['/v1/organization/delete', {}], ['/v1/organization/retention', {}], ['/v1/usage/limits', {}], ['/v1/members/invitations', {}],
  [`/v1/conversations/${list.json.items[0].id}/delete`, {}], [`/v1/actions/${open?.id ?? thread.id}/reject`, { note: 'x' }], ['/V1/feedback', {}], ['/v1//feedback', {}], ['/v1/chat/../feedback', {}],
]) {
  const r = await call(path, { token, body });
  check(`refused: POST ${path.replace(/[0-9a-f-]{36}/, ':id')}`, [403, 404, 405].includes(r.status), String(r.status));
}
process.stdout.write(`${failed ? `${failed} check(s) failed` : 'all checks passed'}\n`);
process.exitCode = failed ? 1 : 0;
