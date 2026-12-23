# Deployment

`docker-compose.prod.yml` runs the whole system on one machine, configured as production: HTTPS,
password accounts, a restricted database role, read-only containers without a shell, health checks
and restarts. It was built and tested on one Windows machine with Docker Desktop. It has never been
deployed to a public host or a cloud account. For AWS there is a separate, tested but undeployed configuration:
[AWS.md](AWS.md).

## What runs

| Service | Image | Notes |
| --- | --- | --- |
| `web` | nginx (unprivileged, Alpine) | The only published port, `127.0.0.1:8443` by default. TLS, security headers, the built web app; passes `/v1` and `/health` on |
| `api` | distroless Node 24 | No shell or package manager; runs as uid 65532 |
| `worker` | distroless Node 24 | Analysis, background uploads, actions, retention, recovery |
| `transcriber` | same image as `worker` | Recordings only. Optional: `--profile audio` |
| `migrate` | distroless Node 24 | Runs `prisma migrate deploy` as the database owner, then exits. The only image with the Prisma CLI |
| `postgres`, `redis` | official images | On an internal network with no route out |
| `otel-collector` | official image | Receives traces; prints counts until you add an exporter |

All application containers have a read-only root file system, no Linux capabilities,
`no-new-privileges` and a memory limit.

## First start

```bash
cp infra/docker/production.env.example production.env      # ignored by git
# Fill in three secrets, each from:
node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"

# A certificate for the address people will use. For a local trial, a self-signed one:
mkdir -p infra/docker/certs
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -keyout infra/docker/certs/tls.key \
  -out infra/docker/certs/tls.crt -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost"

docker compose -f docker-compose.prod.yml --env-file production.env up -d --build --wait
```

There are no default accounts. Create an organization and its first administrator; the command
prints a one-time link, valid for seven days:

```bash
docker compose -f docker-compose.prod.yml --env-file production.env run --rm --no-deps api \
  dist/admin.js --slug acme --name "Acme" --email root@acme.example --display-name "Root"
```

Open `https://localhost:8443/invitation#<token>`, choose a password, and invite others from
Administration. No email is sent: you pass invitation links on yourself.

## Checking it

The smoke test uploads a recording too, so start the transcriber first. It uses the mock transcriber and costs nothing.

```bash
docker compose -f docker-compose.prod.yml --env-file production.env --profile audio up -d --wait
NODE_EXTRA_CA_CERTS=infra/docker/certs/tls.crt node scripts/smoke-prod.mjs --env-file production.env
```

It creates an organization, joins by invitation, uploads transcripts and a recording, runs an
analysis, asks a question, checks headers, cookies, the database role and the logs, and deletes the
organization again, and tries what a viewer and another organization must not do. With `--faults` it also kills
the worker, restarts Redis and PostgreSQL during a run, takes and restores a backup, leaves a file behind for
the workers to clean up, and signs in through two API containers to see that they share one rate limit. Use `--faults` only on a stack without real data.

The storage tests can also run against a real S3 server on this machine, with the placeholder keys of `infra/dev/seaweedfs-s3.json`:

```bash
docker run -d --name s3 -p 127.0.0.1:8333:8333 -v "$PWD/infra/dev/seaweedfs-s3.json:/etc/s3.json:ro" chrislusf/seaweedfs:4.02 server -s3 -s3.config=/etc/s3.json -dir=/data
node scripts/s3-test-bucket.mjs    # waits until the server can store a file, about half a minute
CIE_S3_TEST_ENDPOINT=http://127.0.0.1:8333 AWS_ACCESS_KEY_ID=cie_local_app AWS_SECRET_ACCESS_KEY=cie_local_dev_only pnpm --filter @cie/storage test
docker rm -f s3
```

## Configuration

Every variable is described in [`.env.example`](../.env.example). In production the API refuses to
start when demo sign-in is on, a web origin is not `https`, or `REDIS_URL` is missing (rate limits
would not hold across processes). An empty variable counts as unset.

- **Database connections.** Each process opens at most `DB_POOL_SIZE` (10) connections. Keep
  `processes x DB_POOL_SIZE` below PostgreSQL's `max_connections` (100) with room for migrations.
- **Workers.** Add capacity with `--scale worker=3`. A worker that dies loses nothing: its tasks are
  taken over when their lease ends (`TASK_LEASE_MS`, 60 s).
- **Shutdown.** `docker compose stop` lets running tasks finish for 30 s, inside a 45 s grace period.
- **Uploads** wait on the shared `uploads` volume, or in an S3 bucket (`STORAGE_DRIVER=s3`, `S3_BUCKET`, `S3_REGION`; access
  through the standard AWS credential chain, never a key in these files). With API and workers on different hosts,
  use S3. Give each database its own volume, bucket or `S3_PREFIX`: workers remove uploads that their database does
  not need. If the storage is unreachable, jobs wait up to an hour for it. Before switching from one to the other, let
  the waiting jobs finish: a job looks for its upload where the setting says.
- **Paid services** stay off until all of these are true: a provider and key are configured, the
  model has a price (`LLM_PRICES`), and an administrator has set the organization's daily and
  monthly limits.

## Updating

Migrations run before the new API and workers start. Take a backup first.

```bash
node scripts/backup.mjs
docker compose -f docker-compose.prod.yml --env-file production.env up -d --build --wait
```

There are no down migrations. New migrations must work with the version before them (add first, remove in a later
release; `scripts/test/migrations.test.mjs` checks it), so that going back means starting the older version. That has been
tested for no real pair of versions yet; with a restored backup it is safe in any case. Building the text indexes locks writes to those tables while it runs; on a large
database, plan for a short maintenance window.

## Backup and restore

```bash
node scripts/backup.mjs                                      # backups/cie-<time>.dump and .sha256
node scripts/restore.mjs backups/cie-<time>.dump --as cie_restored --app-role cie_app
```

- A backup is one consistent snapshot, taken while the system runs. It contains customer
  conversations: encrypt it, limit access, and delete old ones on a schedule. **Deleted conversations
  remain in backups taken before the deletion** until those backups are deleted.
- Restoring checks the checksum, writes into a **new** database in one transaction, and never
  overwrites. To switch over, stop `api`, `worker` and `transcriber`, rename the databases, and start
  them again:

  ```sql
  ALTER DATABASE cie RENAME TO cie_old;
  ALTER DATABASE cie_restored RENAME TO cie;
  ```

- **Repeat the deletions.** Whatever was deleted after the backup is back. List it from the old database, and delete it
  again through `POST /v1/conversations/:id/delete` before anyone uses the restored one. Retention repeats by itself.

  ```sql
  SELECT organization_id, entity_id, created_at FROM audit_events
  WHERE action = 'conversation_deleted' AND created_at > '<time of the backup>';
  ```

- Redis needs no backup. Every unit of work is a row in PostgreSQL; workers announce it again.
- Uploads that were still waiting are not in the backup; their jobs fail and can be uploaded again.
- Nothing here schedules backups or copies them to another machine. Do both before relying on it.

## Image vulnerabilities

Scanned on 2026-12-23 with Trivy 0.68.2, which CI now runs on every change:

| Image | Critical | High | Medium | Fix available |
| --- | --- | --- | --- | --- |
| `api`, `worker`, `migrate` | 0 | 1 | 28 | none of them |
| `web` | 0 | 0 | 0 | – |

The high one is CVE-2026-146838 in glibc's character conversion. Whether anything in these images reaches that code was not
examined. The day before, grype 0.124.0 rated 10 findings as high in the same kind of image: the scanners rate differently, so
the lower number is not an improvement. CI fails on a high or critical finding only when a fix exists.

No image contains an npm package with a known vulnerability. The migration image had two, in the Prisma command-line
tool, until they were overridden ([SECURITY.md](SECURITY.md#known-gaps)). The remaining findings are in glibc and the
GCC runtime libraries, for which Debian offers no fix in this release. The first version
of these images, on `node:24-bookworm-slim` and nginx 1.29, had 4 and 42 critical findings; that is
why they were changed. The result ages: scan again and rebuild with `--pull` regularly.
