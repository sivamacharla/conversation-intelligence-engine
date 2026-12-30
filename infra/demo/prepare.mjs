// Prepares the demo's data through the public API, the way a person would in the web app.
//   node prepare.mjs                    starts the analysis run
//   node prepare.mjs --after-analysis   checks the run and proposes actions for visitors to approve
import { readFileSync } from 'node:fs';

const api = `http://127.0.0.1:${process.env.API_PORT}`;

async function call(path, { token, body, headers } = {}) {
  const response = await fetch(api + path, {
    method: body ? 'POST' : 'GET',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body && JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(json)}`);
  return json;
}

for (let i = 0; ; i++) {
  if (await fetch(`${api}/health/ready`).then((r) => r.ok, () => false)) break;
  if (i > 120) throw new Error('the API did not start');
  await new Promise((r) => setTimeout(r, 500));
}
const { token } = await call('/v1/auth/demo-login', { body: { email: 'analyst@harborview.example', issueBearerToken: true } });

if (!process.argv.includes('--after-analysis')) {
  const form = new FormData();
  form.append('file', new Blob([readFileSync('fixtures/generated/support-calls.jsonl')], { type: 'application/x-ndjson' }), 'support-calls.jsonl');
  const upload = await fetch(`${api}/v1/ingestion/batches`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'demo-image-upload-1' }, body: form });
  const result = await upload.json();
  if (!upload.ok) throw new Error(`upload: ${upload.status} ${JSON.stringify(result)}`);
  process.stdout.write(`uploaded: ${JSON.stringify(result.batch?.counts ?? result)}\n`);
  await call('/v1/analysis/runs', { token, headers: { 'idempotency-key': 'demo-image-run-1' }, body: { scope: { latest: 500 }, options: { sampleSize: 100, maxTopics: 12, criticRounds: 1 }, budget: { maxRequests: 5000 } } });
} else {
  const [run] = (await call('/v1/analysis/runs', { token })).items;
  if (run?.status !== 'succeeded') throw new Error(`the analysis run is ${run?.status}`);
  const { dateRange } = await call('/v1/conversations/facets', { token });
  const to = new Date(Date.parse(dateRange.max) + 1);
  // The data covers 84 days: the second half is compared with the first.
  const { items } = await call('/v1/insights/generate', { token, body: { from: new Date(to - 42 * 86_400_000).toISOString(), to: to.toISOString() } });
  let proposed = 0;
  for (const insight of items.slice(0, 4)) {
    const action = await call(`/v1/insights/${insight.id}/propose`, { token, body: {} }).catch((error) => console.error(`not proposed: ${error.message}`));
    if (action) proposed++;
  }
  process.stdout.write(`analysis ${run.status}, ${items.length} insights, ${proposed} actions waiting for approval\n`);
  if (!proposed) throw new Error('no action could be proposed');
}
