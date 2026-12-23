/** What the Terraform and the rest of the repository must agree on. Needs neither Terraform nor AWS. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const tf = (name) => read(`infra/terraform/${name}.tf`);

test('CloudFront sends the same security headers as nginx', () => {
  const nginx = Object.fromEntries([...read('infra/nginx/security-headers.conf').matchAll(/^add_header (\S+) "([^"]*)" always;/gm)].map((m) => [m[1], m[2]]));
  const site = tf('site');
  assert.ok(site.includes(`content_security_policy = "${nginx['Content-Security-Policy']}"`));
  assert.ok(site.includes(`access_control_max_age_sec = ${/max-age=(\d+)/.exec(nginx['Strict-Transport-Security'])[1]}`));
  assert.ok(site.includes(`frame_option = "${nginx['X-Frame-Options']}"`));
  assert.ok(site.includes(`referrer_policy = "${nginx['Referrer-Policy']}"`));
  assert.match(site, /content_type_options \{/);
  for (const h of ['Permissions-Policy', 'Cross-Origin-Opener-Policy', 'Cross-Origin-Resource-Policy']) assert.match(site, new RegExp(`header\\s+= "${h}"\\s+value\\s+= "${nginx[h].replace(/[()]/g, '\\$&')}"`));
  assert.equal(Object.keys(nginx).length, 8);
});

test('pages of the app get index.html, files stay files', () => {
  const context = {};
  runInNewContext(`${read('infra/terraform/app-paths.js')}; this.handler = handler;`, context);
  const uri = (u) => context.handler({ request: { uri: u } }).uri;
  assert.deepEqual(['/', '/runs/0b1c', '/conversations', '/assets/app-1a2b.js', '/favicon.svg', '/missing.png'].map(uri), ['/index.html', '/index.html', '/index.html', '/assets/app-1a2b.js', '/favicon.svg', '/missing.png']);
});

test('every alarm is explained in the runbook, with the metric names the code writes', () => {
  const monitoring = tf('monitoring');
  const alarms = [...monitoring.matchAll(/^\s{6}([a-z][a-z-]+)\s+= (?:merge\(|\{ metric)/gm)].map((m) => m[1]);
  assert.ok(alarms.length >= 21, String(alarms.length));
  const runbook = read('docs/OPERATIONS.md');
  for (const name of [...alarms, 'api-errors']) assert.match(runbook, new RegExp(`^### ${name}$`, 'm'), name);
  const code = ['apps/worker/src/worker.ts', 'apps/worker/src/main.ts', 'packages/providers/src/usage-metrics.ts'].map(read).join('\n');
  const own = new Set([...monitoring.matchAll(/merge\(local\.app, \{ metric = "(\w+)"|\{ metric = "((?:Model|Budget)\w+)"/g)].map((m) => m[1] ?? m[2]));
  assert.ok(own.size >= 9);
  for (const metric of own) assert.ok(code.includes(`'${metric}'`), metric);
});

test('the certificate and the region belong together, and the task runs a file that exists', () => {
  assert.ok(existsSync(new URL('../../infra/aws/certs/rds-us-east-1.pem', import.meta.url)));
  assert.match(tf('data'), /sslaccept=strict&sslcert=\/app\/certs\/rds-\$\{var\.region\}\.pem/);
  assert.match(tf('containers'), /command = \["setup-database\.mjs"\]/);
  assert.match(read('infra/docker/Dockerfile'), /COPY --chown=root:root infra\/docker\/setup-database\.mjs/);
});
