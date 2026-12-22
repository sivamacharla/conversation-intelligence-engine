# Running on AWS (design, not deployed)

This is a design. **Nothing here has been created or tested on AWS**, no account was used, and there
is no infrastructure code in the repository.

```text
                     Route 53 ─ ACM certificate
                          │
internet ──► WAF ──► Application Load Balancer (public subnets, 2 zones)
                          │ HTTPS
        ┌─────────────────┼──────────────── private subnets ───────────────────────────┐
        │        ECS Fargate: web (nginx) ──► api (2+ tasks)                           │
        │                                     worker (2+ tasks)   transcriber (0+)     │
        │                                        │      │      │                       │
        │   ┌────────────────────────────────────┘      │      └──────────────┐        │
        │   ▼                                           ▼                     ▼        │
        │  RDS PostgreSQL 17 (Multi-AZ)     ElastiCache Redis 7      EFS (uploads)     │
        └──────────────────────────────────────────────┬──────────────────────────────┘
                                                       │ VPC endpoints
              Bedrock (optional) · Secrets Manager · ECR · CloudWatch · S3 (backups)
```

## Mapping

| Here | There | What changes |
| --- | --- | --- |
| Compose services | One ECS service each, from the same images | None in code |
| `migrate` | A one-off ECS task in the release pipeline, before the services are updated | None |
| PostgreSQL | RDS for PostgreSQL 17, Multi-AZ, encrypted, automated backups with point-in-time recovery | `pgvector` and `pg_trgm` are available as extensions. Create the `cie_app` role as in `infra/postgres/prod-init` |
| Redis | ElastiCache, TLS and AUTH, `maxmemory-policy noeviction` (BullMQ needs it) | `rediss://` URL. **Not tested here** |
| `uploads` volume | EFS mounted by api, worker and transcriber | None. S3 with presigned uploads would be better and is not implemented |
| `production.env` | Secrets Manager, injected as environment variables by ECS | None |
| nginx certificate | ACM on the load balancer, plus a certificate in the container for the inner hop | `TRUST_PROXY=2` is not enough by itself: nginx passes on its direct peer. Configure nginx's `real_ip` module for the load balancer's subnets |
| Collector | The same collector exporting to X-Ray or another tracing backend | An exporter in `infra/otel/collector.yaml` |

## Identity and access

Each service gets its own task role. Nothing uses long-lived access keys.

| Role | Allowed |
| --- | --- |
| api | Read its own secrets; `bedrock:InvokeModel` on the configured model ARNs only, if chat uses Bedrock |
| worker | As api |
| transcriber | Read the transcription secret |
| migrate | Read the database owner's secret. No other service can |
| ECS execution role | Pull from ECR, write logs |
| release pipeline | Push images, run the migrate task, update services, through OIDC federation |

A model policy, with placeholders:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "bedrock:InvokeModel", "Resource": "arn:aws:bedrock:<region>::foundation-model/<model-id>" }
  ]
}
```

## Boundaries

- Only the load balancer is public. Database, Redis and EFS accept connections only from the security
  groups of the services that use them.
- Outbound traffic goes through VPC endpoints. A NAT gateway is needed only for a model or
  transcription provider outside AWS; restrict it to that host.
- The services connect as `cie_app`, which cannot change the schema.
- Encryption at rest with a customer-managed KMS key for RDS, EFS, S3 and Secrets Manager.
- Conversation text leaves the account only if someone configures an outside provider. Bedrock stays
  inside the region that is chosen; check its data terms before real data is used.

## Cost

AWS prices differ by region and change, so this lists what to price, not amounts. Look the figures
up in the AWS Pricing Calculator before deciding.

| Always on | Per use |
| --- | --- |
| Load balancer; 2 web, 2 api and 2 worker tasks; RDS Multi-AZ; Redis with a replica; optional NAT gateway; WAF | Model tokens; transcription minutes; log and trace volume; storage and backups |

- **Model cost dominates at volume.** The benchmark measured about 1,960 input and 414 output tokens
  over 2 calls per conversation, *estimated* by this project's token estimator on short synthetic
  calls with the mock. Real transcripts are longer. The formula is
  `conversations x (input tokens x input price + output tokens x output price)`.
- At an assumed $1 and $4 per million tokens that is $0.0036 per conversation, or about $360 for
  100,000. Those prices are an example, not a quote for any model.
- The organization limits cap this spend in the application. Set an AWS budget alarm as a second line.

## Before going live

1. Infrastructure as code, reviewed; a staging account first.
2. Test Redis over TLS, EFS throughput and a restore from RDS snapshots.
3. Move uploads to S3 with malware scanning.
4. Alarms: API 5xx rate, oldest unsent message, dead-lettered tasks, failed logins, daily spend.
5. The open points in [READINESS.md](READINESS.md), above all an outside security review.
