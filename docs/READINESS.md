# Production readiness checklist

An honest list for one question: could this serve real customers tomorrow? **No.** It is a portfolio
project that has been tested hard on one machine with synthetic data. The gaps that matter most are at
the top.

## Must be closed first

- [ ] **Quality on a real model is unknown.** Only keyword rules have been measured. `pnpm eval:models` is
      ready and needs a provider, prices and an approved budget. The rules do badly on ordinary calls: 42% of topics
      right and 32% of accepted values wrong on `review-v1`.
- [ ] **The evaluation labels have not been reviewed by a person**, and one author wrote the cases, the
      labels and the rules. Needs two independent reviewers. `review-v1` and `pnpm eval:review` are ready for them.
- [ ] **No outside security review or penetration test.**
- [ ] **Names and addresses are not masked** ([what the redactor misses](SECURITY.md#what-the-redactor-does-not-catch)).
      Real conversations are full of them.
- [ ] **No legal basis worked out**: data processing agreements with model and transcription providers,
      consent for recordings, retention rules.
- [ ] **Never run on a public host or in the cloud.** The production stack ran on one machine only.

## Operations

- [x] Containers for every process, health checks, restart policies, memory limits
- [x] Work survives killed workers and restarts of Redis and PostgreSQL (tested, `smoke-prod.mjs --faults`)
- [x] Migrations as a separate step with a separate database role
- [x] Backup, checksum, restore into a new database (tested)
- [x] Files left by a crash are found and removed; storage that is away for a while does not lose uploads
- [x] Traces to a collector; request, model, queue and cost metrics on the Operations page
- [ ] Scheduled backups to another location, and a practised restore time
- [ ] Alerts. Nothing notifies anyone
- [ ] Metrics that survive a restart (request metrics live in each process)
- [ ] More than one database server. PostgreSQL is a single point of failure in the compose file
- [ ] Rolling updates and tested downgrades

## Security and privacy

- [x] Tenant separation in queries and in database constraints
- [x] Password accounts, locking, invitations, idle sessions, roles, audit trail
- [x] Rate limits shared between processes; content security policy; TLS; no secrets in images or logs
- [x] Retention, export and deletion, including quotes copied into old answers, also while other work is running
- [x] Work from before a deletion cannot bring the data back
- [x] Spending limits that hold under concurrency, after crashes, for late reports and for failed calls
- [x] No known vulnerability in production dependencies (`pnpm audit:deps`)
- [ ] Single sign-on, second factor, password reset
- [ ] Malware scanning of uploads
- [ ] Encryption at rest (depends on the host's volumes)
- [ ] Prisma 7. Two packages of its command-line tool are overridden with patched versions until then
- [ ] A way to repeat deletions automatically after restoring a backup; today it is a documented manual step

## Product and data

- [x] Claims only with exact quotes; statistics with denominators, intervals and corrections
- [x] Chat answers that cannot contain a sentence the data does not support
- [x] Actions only after approval, and only against mock systems
- [ ] A real action target. It must accept an idempotency key
- [ ] Languages other than English beyond a few test cases
- [ ] Speaker separation quality for recordings: depends on the provider, not measured
- [ ] An accessibility audit. Headings, control names and page width are tested; dark mode was looked at by hand; no screen reader was used

## Capacity

See [BENCHMARKS.md](BENCHMARKS.md). With a real model, its rate limits will decide the throughput, not
this code. The largest run stored and searched about 100,000 conversations and analysed 5,000 of them.
1,000,000 were not tested.
