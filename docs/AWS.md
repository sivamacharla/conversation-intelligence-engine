# Running on AWS

**Status: written and tested as code, not deployed.** No AWS account was used and nothing was created.
The Terraform is in [infra/terraform](../infra/terraform/README.md), the runbook in [OPERATIONS.md](OPERATIONS.md).

```mermaid
flowchart LR
  user([Browser]) -->|HTTPS| cf[CloudFront<br/>security headers, optional firewall]
  cf -->|files| web[(S3: web app)]
  cf -->|"/v1/* over a private interface"| alb

  subgraph vpc [VPC, two zones]
    subgraph private [private subnets]
      alb[Internal load balancer]
    end
    subgraph tasks [ECS Fargate]
      api[API]
      worker[Workers]
      migrate[Migration<br/>one-off task]
    end
    subgraph data [data subnets, no way out]
      db[(RDS PostgreSQL 17)]
      redis[(ElastiCache Redis 7)]
    end
    alb --> api
    api & worker & migrate --> db
    api & worker --> redis
  end

  api -->|puts| up[(S3: uploads)]
  worker -->|reads, removes| up
  api & worker -.->|only if chosen| model[Bedrock or OpenAI]
  api & worker -->|logs with metrics| cw[CloudWatch<br/>alarms, dashboard]
  cw --> mail([Mail])
  gh[GitHub Actions] -->|"OIDC, after approval"| ecr[(ECR)]
  ecr --> tasks
  sm[Secrets Manager] --> tasks
```

## Why it looks like this

| Choice | Reason |
| --- | --- |
| ECS Fargate, not Kubernetes | Two services and a one-off task. Fargate runs the images as they are; a cluster would add a control plane to pay for and to maintain, and nothing here needs one |
| CloudFront in front, load balancer inside | The network has no public listener at all. CloudFront reaches the load balancer through its own interface in the VPC. One address for app and API means no cross-origin rules and first-party cookies |
| S3 for uploads | No shared disk. Containers can run anywhere and hold no customer data; see [Uploads](#uploads) |
| Workers scale by waiting time | A worker waiting for a model uses no CPU, so CPU says nothing about how far behind it is |
| Secrets written, never stored | Terraform generates the passwords and hands them on without keeping them: not in its state, not in a plan |
| Metrics through the log | No agent and no network call. If CloudWatch is slow, the application is not |

## Two shapes

One configuration, two files of settings.

| | `portfolio` | `production` |
| --- | --- | --- |
| Containers | 1 API, 1 worker, up to 2 each | 2 API, 2 workers, 1 transcriber, up to 6 and 8 |
| Where they run | Public subnets with addresses for outgoing traffic. No group lets anything in | Private subnets behind two NAT gateways |
| PostgreSQL | `db.t4g.micro`, one zone, 1 day of backups | `db.t4g.medium` with a standby in another zone, 14 days |
| Redis | One `cache.t4g.micro` | Two `cache.t4g.small`, takes over by itself |
| Firewall, refused-traffic log | No | Yes |
| Deleting | `terraform destroy` removes everything | Refused; a last snapshot is kept |
| **Fixed cost** | **about $84 a month, $2.76 a day** | **about $424 a month** |

A third way is the Docker Compose stack of [DEPLOYMENT.md](DEPLOYMENT.md) on one small server, for about $18
(`t4g.small`) to $36 (`t3.medium`) a month. It is the cheapest way to have a link to show. It has no
standby, no managed backups and shows none of the AWS work. For a demo, the portfolio shape for a day or
two and then `terraform destroy` costs less than either: under $6.

## What it costs

List prices of us-east-1 from AWS's public price files, read on 2026-12-23; 730 hours a month; no free
tier, no savings plan, no tax.

| Item | Price | `portfolio` | `production` |
| --- | --- | ---: | ---: |
| Load balancer, with capacity units | $0.0225/h + $0.008 per unit-hour | 16.72 | 22.27 |
| Containers (x86) | $0.04048 per vCPU-hour, $0.004445 per GB-hour | 27.03 | 126.14 |
| Public addresses | $0.005/h each | 7.30 | 7.30 |
| NAT gateways, 20 GB | $0.045/h + $0.045/GB | – | 66.60 |
| PostgreSQL | $0.016/h; $0.129/h with standby | 11.68 | 94.17 |
| Its storage | $0.115 per GB; $0.23 with standby | 2.30 | 23.00 |
| Redis | $0.016/h; 2 x $0.032/h | 11.68 | 46.72 |
| Firewall | $5 + $1 per rule + $0.60 per million requests | – | 8.60 |
| Secrets, alarms, metrics | $0.40, $0.10 and $0.30 each | 6.30 | 21.70 |
| Logs, images, S3, CloudFront near idle | $0.50/GB in, $0.10/GB, … | 0.90 | 7.60 |
| **Fixed, a month** | | **83.91** | **424.10** |

**Idle cost.** Nearly all of it is there without a single request. Only traffic, logs and models grow with use.

**Models** come on top and are off by default. With about 3,300 input and 411 output tokens per
conversation (estimated in the benchmark with the mock; thinking is extra and unknown until measured):

| Model on Bedrock | Per million tokens in / out | 1,000 conversations | 100,000 conversations |
| --- | --- | ---: | ---: |
| `claude-haiku-5-5` (global) | $0.10 / $0.50 | $0.54 | $54 |
| `claude-sonnet-5-6` (global) | $2.00 / $10.00 | $10.71 | $1,071 |

Real calls are longer than the test conversations, so expect several times this. Limits stop the spending at
three levels: each run's budget, each organization's day and month, and an alarm on the day's total. The
AWS budget only sends mails.

## Uploads

`STORAGE_DRIVER=s3` ([packages/storage](../packages/storage)). Streamed in parts of 8 MB with a checksum on
each, stored as `org/<organization>/<random>.upload`, and read back against the checksum of what arrived
before anything is processed or paid for. The API's role can write and remove but not read; the
worker's can read and remove but not write. What is processed is removed at once; the bucket deletes
whatever is left after 7 days, and unfinished parts after one. There are no versions: deleted means gone.

## Access

| Role | May |
| --- | --- |
| API | Put and delete under `org/`; call the configured models if Bedrock is chosen |
| Worker | Get, delete and list under `org/`; the same models |
| Migration | Nothing on AWS. It alone can read the database owner's password |
| Starting a task | Pull its own image, write its own log, read its own secrets |
| Deploying | Push images, register and move versions, run the migration, publish the web app. No infrastructure, no secrets |

Only jobs of the protected GitHub environment can take the deploy role, through OIDC, for one hour.

## What has been checked, and how

| | |
| --- | --- |
| Terraform is valid; both shapes apply to a pretend AWS with 9 groups of checks on access, encryption, cost and models | `pnpm infra:test`, in CI |
| No open finding of medium or higher in the production shape; exceptions carry their reason | Trivy, in CI |
| The real images run read-only, without root, over verified TLS to PostgreSQL and Redis, with an S3 server | By hand, 2026-12-23, against local servers with a private authority |
| The database setup works for an owner that is not a superuser, twice, and refuses a server with the wrong certificate | The same |
| Release and undo: failed migration, unhealthy container, silent site, lost storage | `pnpm test:scripts` against a pretend AWS CLI |

## Not known until it runs

- Everything only AWS decides: whether `apply` passes on the first try, how long a failover takes, real
  latency and throughput. There are no measurements from AWS in this repository.
- CloudFront waits 60 s for an answer. A chat answer from a slow model can take longer, and the first use of
  an answer format on Bedrock can take 90 s. Ask AWS for a longer limit before using a large model in chat.
- Uploads are not scanned for malware. They are parsed as data and never opened or executed.
- The portfolio shape without a domain uses HTTP for the hop inside the VPC. With a domain it is HTTPS.
- Bedrock's `global.` profiles may process a request in any region. Use a `us.` profile (10% more) if
  that matters.
