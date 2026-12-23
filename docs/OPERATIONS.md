# Operations

What the alarms mean and what to do. The alarms are defined in `infra/terraform/monitoring.tf`; a test
fails when one of them has no section here. **They have never fired on AWS**, because nothing is deployed.
The faults behind them were caused on purpose in the local production stack (last section).

An alarm mail names the alarm. Every alarm also sends a mail when it is over.

First look, for any of them: the dashboard `cie-<environment>` in CloudWatch, then the log group of the
part that is named (`/cie-<environment>/api`, `/worker`, `/migrate`). Logs carry a `reqId` or `taskId` and
never customer text. To undo a release, see [Going back](#going-back).

## Alarms

### api-down
*No healthy API container for 2 minutes. The site shows its pages but cannot load data.*
Look at the stopped tasks of the service `api` in ECS: the stop reason says whether it was the image, a
secret or the health check. The API is unhealthy when it cannot reach PostgreSQL, so check
`database-*` first. After a release: go back.

### api-errors
*More than 2% of requests failed for 10 minutes, and at least 5 of them.*
In the API log, filter `{ $.statusCode >= 500 }`. One route: a defect, go back. Every route: the database.
`503` on uploads only: see [storage-failing](#storage-failing).

### api-slow
*95% of answers took longer than 2 s for 15 minutes.*
Chat waits for a model, so many chat requests can do this alone: compare with "Model calls" on the
dashboard. Otherwise look at the database's load in CloudWatch Database Insights. Measured locally, the dashboard
query takes about 0.1 s with 10,000 analysed conversations and 1.1 s with 100,000.

### api-cpu
*Above 85% for 15 minutes although scaling aims at 60%: it is at `api.max`.*
Raise `api.max`, or `api.cpu` if it is already several containers.

### api-memory
*A container is above 85% of its memory.*
Uploads are streamed, so the size of a file does not explain it. Raise `api.memory`, and look for a rise
that never falls, which would be a leak.

### worker-down
*No worker has reported for 5 minutes. Nothing is analysed; nothing is lost.*
Look at the stopped tasks of `worker`. Exit code 137 means memory. Work continues by itself when a worker
is back: interrupted tasks are taken over after their lease ends (a minute).

### worker-memory
*A worker is above 85% of its memory.*
Lower `worker.concurrency` or raise `worker.memory`.

### queue-stuck
*Something has waited for more than 15 minutes.*
With `worker-down`: that is the cause. If workers are busy and at `worker.max`, there is more work than
they can do: raise it, or wait. If they are idle, look at `messages-unsent`.

### messages-unsent
*100 or more messages have waited in the outbox for 10 minutes.*
Redis cannot be reached or refuses writes: see [redis-memory](#redis-memory). They are sent as soon as it
answers; nothing has to be repeated by hand.

### work-given-up
*A task used up its attempts.*
The Operations page of the organization shows it with its error code. Fix the cause, then start the run
again: what was already analysed is kept and not paid for twice.

### tasks-failing
*More than 5 tasks failed in 15 minutes.*
Usually one cause: filter the worker log for `task failed` and count `kind`. `budget_exceeded` is a limit
doing its work. `provider_mismatch` means that workers and API were configured differently.

### storage-failing
*The upload bucket could not be read three times in 15 minutes.*
`AccessDenied`: the role or the bucket policy was changed. `NoSuchBucket`: a wrong setting. Uploads are
refused with a clear message meanwhile, and waiting ones are kept for an hour before they fail.

### database-cpu
*Above 80% for 15 minutes.*
CloudWatch Database Insights shows the statement. `t4g` instances also slow down when their credits are used up
(`CPUCreditBalance`): take the next size.

### database-disk
*Less than 3 GB free, although storage grows by itself up to `max_storage_gb`.*
Raise `max_storage_gb`. A full disk stops the database.

### database-memory
*Less than 80 MB free for 15 minutes.*
Take the next instance class. With `db.t4g.micro` this can be normal under load.

### database-connection
*80% of the possible connections are in use.*
Every container holds up to 10. Compare `(api.max + worker.max) x 10` with `database.max_connections`.

### redis-memory
*Above 75%. When it is full, Redis refuses new entries on purpose.*
Finished jobs are removed by themselves, so a rise means that jobs are not worked on: see `worker-down`.
Otherwise take the next node type.

### redis-cpu
*Above 80% for 15 minutes.*
Take the next node type.

### model-timeouts
*More than 10 model calls got no answer in 15 minutes.*
Look at the provider's status page. Calls are repeated with growing pauses, and tasks after that. With
`LLM_FALLBACKS` another model of the same provider takes over. Unanswered calls are charged to the
limits at their worst case, so a long outage can use up a budget: see `budget-exhausted`.

### model-errors
*More than 30 model calls failed in 15 minutes.*
`errorKind` in the usage table on the Operations page says why. `auth`: the key or the role.
`invalid_request`: a setting the model does not accept (`LLM_MODEL_SETTINGS`). `invalid_output`: the model
does not keep to the format; go back to the model before.

### model-cost
*The models cost more in a day than `model.daily_alarm_usd`.*
This is a warning, not a limit. The limits are the organizations' own (Operations page) and stop calls.
Check who used it, and lower them if it was not meant.

### budget-exhausted
*A spending limit stopped a model call.*
The limit worked. An admin of the organization can raise it, or the run continues after midnight UTC.

## Going back

A release that does not become healthy is undone by the deploy workflow itself. To go back later, run the
workflow for the older commit, or without it:

```
node scripts/deploy-aws.mjs --tag <older commit>
```

Migrations are not undone. They have to work with the version before them, and a test refuses new ones
that take something away without saying why that is safe (`scripts/test/migrations.test.mjs`).

**Data.** RDS keeps backups for `backup_days` and can restore to any minute in that time, into a *new*
instance: *Restore to point in time*, then point the two secrets at its address and restart the services.
This has not been tried on AWS. The same with `pg_dump` has been tried locally, see
[DEPLOYMENT.md](DEPLOYMENT.md). After a restore, deletions made since then have to be repeated; the
deletion markers show which.

## What was tried, and where

| Fault | How it was caused | What happened |
| --- | --- | --- |
| Worker killed mid-run | `SIGKILL`, in the integration tests, the smoke test and CI | Another worker takes over after the lease; every conversation exactly once |
| PostgreSQL restarted | Container restart under load | Requests fail until it is back, then everything continues; no restart of the services needed |
| Redis restarted | Container restart during a run | The outbox keeps the messages; the run completes |
| Storage away | S3 server that refuses, breaks off or answers with errors; folder removed | Uploads get 503; waiting jobs try again for an hour without using up attempts |
| Damaged upload | Bytes changed in storage | Found by the checksum before anything is processed or paid for |
| Model provider away | Timeouts, 429, 5xx, broken answers from a fake server | Retries with pauses, then the task's own retries, then a clear failure; charged at the worst case |
| Spending limit reached | Limit set below the need | The call is not made; what is done is kept |

All of this ran on one machine with Docker. On AWS the managed services add their own behaviour (failover
of a Multi-AZ database takes one to two minutes by AWS's account), which only a deployment can show.
