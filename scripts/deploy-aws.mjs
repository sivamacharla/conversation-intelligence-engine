/**
 * Puts one commit's images into service on AWS and takes them out again if they do not work.
 *   node scripts/deploy-aws.mjs --tag <commit> [--web apps/web/dist]
 *
 * Settings come from the environment and are the ones `terraform output deploy` prints. The steps:
 *   1. remember what is running
 *   2. run the migration as a one-off task; if it fails, nothing else happens
 *   3. move every service to the new images and wait until they are healthy
 *   4. publish the web app
 *   5. ask the site itself whether it is ready, and check that it is the new version of the web app
 * If 3 to 5 fail, services and web app go back to what was remembered. Migrations are never undone:
 * they must work with the version before them (docs/DEPLOYMENT.md), so going back is safe.
 *
 * It calls the AWS CLI, which finds its own short-lived credentials. No key is read or printed here.
 */
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const exec = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs the AWS CLI and reads its answer. `CIE_AWS_CLI` lets a test put something else in its place. */
export async function aws(...args) {
  const [cmd, ...first] = (process.env.CIE_AWS_CLI ?? 'aws').split(' ');
  const { stdout } = await exec(cmd, [...first, ...args, '--output', 'json', '--no-cli-pager'], { maxBuffer: 32 * 1024 * 1024 });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

/** What may be sent back when a task definition is registered again; the rest is AWS's own. */
const KEEP = ['family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'containerDefinitions', 'volumes', 'placementConstraints', 'requiresCompatibilities', 'cpu', 'memory', 'runtimePlatform', 'ephemeralStorage'];

/** The newest settings of a task (Terraform may have changed them) with another image. */
export function withImage(definition, tag) {
  const next = Object.fromEntries(Object.entries(definition).filter(([k]) => KEEP.includes(k)));
  next.containerDefinitions = definition.containerDefinitions.map((c) => ({ ...c, image: `${c.image.replace(/:[^:/]+$/, '')}:${tag}` }));
  return next;
}

const CONTENT = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', json: 'application/json', webmanifest: 'application/manifest+json', png: 'image/png', ico: 'image/x-icon', woff2: 'font/woff2', txt: 'text/plain; charset=utf-8' };
/** Files with a content hash never change, so they are kept for a year. index.html is asked for every time. */
export function webFiles(dir) {
  const files = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) walk(path);
      else {
        const key = relative(dir, path).split(sep).join('/');
        files.push({ path, key, type: CONTENT[key.split('.').at(-1)] ?? 'application/octet-stream', cache: key.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' });
      }
    }
  };
  walk(dir);
  // The page last: it must not name files that are not there yet.
  return files.sort((a, b) => Number(a.key === 'index.html') - Number(b.key === 'index.html') || a.key.localeCompare(b.key));
}

export async function deploy({ tag, web, env = process.env, log = console.log, pollMs = 10_000, timeoutMs = 900_000, fetchImpl = fetch }) {
  if (!/^[0-9a-f]{7,40}$/.test(tag ?? '')) throw new Error('--tag must be the commit the images were built from');
  const setting = (name) => {
    if (!env[name]) throw new Error(`${name} is not set (terraform output deploy)`);
    return env[name];
  };
  const cluster = setting('CLUSTER');
  const services = setting('SERVICES').split(',');
  const prefix = setting('REPOSITORY');
  const region = ['--region', setting('AWS_REGION')];
  const ask = (...args) => aws(...args, ...region);
  const deadline = Date.now() + timeoutMs;
  const register = async (family) => {
    const { taskDefinition } = await ask('ecs', 'describe-task-definition', '--task-definition', family);
    const made = await ask('ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(withImage(taskDefinition, tag)));
    return made.taskDefinition.taskDefinitionArn;
  };
  const describe = async () => {
    const { services: found, failures } = await ask('ecs', 'describe-services', '--cluster', cluster, '--services', ...services);
    if (failures?.length || found.length !== services.length) throw new Error('not every service exists');
    return found;
  };
  /** Waits until each service runs only the given version, healthy. ECS says so, or says that it gave up. */
  const settled = async (wanted, until) => {
    // Right after an update ECS can still show the version before. That is a rollback only for a service
    // that has been seen on the wanted version.
    const seen = new Set();
    for (;;) {
      const now = await describe();
      const states = now.map((s) => {
        const d = s.deployments.find((x) => x.status === 'PRIMARY');
        return { name: s.serviceName, right: d.taskDefinition === wanted[s.serviceName], state: d.rolloutState, only: s.deployments.length === 1, reason: d.rolloutStateReason };
      });
      for (const s of states) if (s.right) seen.add(s.name);
      // A circuit breaker that went back leaves the old version as the primary one.
      const lost = states.find((s) => seen.has(s.name) && (s.state === 'FAILED' || (s.state === 'COMPLETED' && !s.right)));
      if (lost) throw new Error(`${lost.name} did not become healthy${lost.reason ? `: ${lost.reason}` : ''}`);
      if (states.every((s) => s.right && s.only && s.state === 'COMPLETED')) return;
      if (Date.now() > until) throw new Error(`not healthy in time: ${states.filter((s) => s.state !== 'COMPLETED' || !s.right).map((s) => s.name).join(', ')}`);
      await sleep(pollMs);
    }
  };
  const move = async (wanted) => {
    for (const name of services) await ask('ecs', 'update-service', '--cluster', cluster, '--service', name, '--task-definition', wanted[name], '--force-new-deployment');
  };

  const before = Object.fromEntries((await describe()).map((s) => [s.serviceName, s.taskDefinition]));
  log(`running now: ${Object.values(before).map((a) => a.split('/').at(-1)).join(', ')}`);

  const migration = await register(`${prefix}-migrate`);
  const network = `awsvpcConfiguration={subnets=[${setting('SUBNETS')}],securityGroups=[${setting('SECURITY_GROUP')}],assignPublicIp=${setting('PUBLIC_IP')}}`;
  const started = await ask('ecs', 'run-task', '--cluster', cluster, '--task-definition', migration, '--launch-type', 'FARGATE', '--network-configuration', network);
  if (started.failures?.length || !started.tasks?.length) throw new Error(`the migration did not start: ${started.failures?.[0]?.reason ?? 'no task'}`);
  const task = started.tasks[0].taskArn;
  for (;;) {
    const { tasks } = await ask('ecs', 'describe-tasks', '--cluster', cluster, '--tasks', task);
    if (tasks[0].lastStatus === 'STOPPED') {
      const code = tasks[0].containers[0].exitCode;
      const id = task.split('/').at(-1);
      const events = await ask('logs', 'get-log-events', '--log-group-name', `/${prefix}/migrate`, '--log-stream-name', `migrate/migrate/${id}`, '--limit', '50').catch(() => null);
      for (const e of events?.events ?? []) log(`  migrate: ${e.message}`);
      if (code !== 0) throw new Error(`the migration failed (exit code ${code ?? 'none'}, ${tasks[0].stoppedReason ?? 'no reason given'}). Nothing was changed.`);
      break;
    }
    if (Date.now() > deadline) throw new Error('the migration did not finish in time');
    await sleep(pollMs);
  }
  log('migration done');

  const wanted = {};
  for (const name of services) wanted[name] = await register(`${prefix}-${name}`);
  let published = null;
  try {
    await move(wanted);
    await settled(wanted, deadline);
    log(`healthy: ${services.join(', ')}`);

    const site = setting('SITE_URL');
    if (web) {
      const bucket = setting('WEB_BUCKET');
      const put = (f) => ask('s3api', 'put-object', '--bucket', bucket, '--key', f.key, '--body', f.path, '--content-type', f.type, '--cache-control', f.cache);
      const old = await fetchImpl(`${site}/index.html`).then((r) => (r.ok ? r.text() : null), () => null);
      const files = webFiles(web);
      if (files.at(-1)?.key !== 'index.html') throw new Error(`${web} has no index.html: build the web app first`);
      // Old files stay: a page that is open right now still asks for them.
      for (const f of files) await put(f);
      published = { bucket, old };
      await ask('cloudfront', 'create-invalidation', '--distribution-id', setting('DISTRIBUTION_ID'), '--paths', '/index.html', '/');
      log(`web app published: ${files.length} files`);
    }

    const page = web ? readFileSync(join(web, 'index.html'), 'utf8') : null;
    let last = 'no answer';
    const until = Math.max(deadline, Date.now() + 60_000);
    for (;;) {
      const ready = await fetchImpl(`${site}/health/ready`, { cache: 'no-store' }).then(async (r) => (r.ok ? await r.json() : { status: `HTTP ${r.status}` }), (e) => ({ status: e.name }));
      const shown = page === null || (await fetchImpl(`${site}/`, { cache: 'no-store' }).then((r) => r.text(), () => '')) === page;
      if (ready.status === 'ready' && ready.checks?.storage !== 'unavailable' && shown) break;
      last = ready.status !== 'ready' ? ready.status : shown ? 'the upload storage is not available' : 'the old web app is still shown';
      if (Date.now() > until) throw new Error(`${site} is not ready: ${last}`);
      await sleep(pollMs);
    }
    log(`${site} is ready on ${tag.slice(0, 12)}`);
    return { before, after: wanted };
  } catch (error) {
    log(`FAILED: ${error.message}`);
    log('going back to the version before');
    await move(before);
    if (published?.old) {
      const { mkdtempSync, writeFileSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const file = join(mkdtempSync(join(tmpdir(), 'cie-web-')), 'index.html');
      writeFileSync(file, published.old);
      await ask('s3api', 'put-object', '--bucket', published.bucket, '--key', 'index.html', '--body', file, '--content-type', CONTENT.html, '--cache-control', 'no-cache');
      await ask('cloudfront', 'create-invalidation', '--distribution-id', setting('DISTRIBUTION_ID'), '--paths', '/index.html', '/');
    }
    await settled(before, Date.now() + timeoutMs);
    log('the version before is healthy again');
    throw new Error(`deployment failed and was undone: ${error.message}`, { cause: error });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { tag: { type: 'string' }, web: { type: 'string' } } });
  deploy(values).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
