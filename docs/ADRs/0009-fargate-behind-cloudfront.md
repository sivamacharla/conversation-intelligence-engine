# ADR 0009: ECS Fargate, with CloudFront as the only way in

- Status: accepted, not deployed
- Date: 2026-12-23

## Context

The system is two services, a one-off migration, PostgreSQL, Redis and files. It should be able to run on AWS, cheaply for a
demonstration and safely for production, from one configuration.

## Decision

Fargate runs the images that are tested in CI, unchanged. The load balancer is internal, and CloudFront reaches it through its
own interface in the network. The web app comes from S3 under the same address. Uploads go to S3. Terraform describes all of it,
with two files of settings.

## Why not

- **Kubernetes.** Its control plane alone is $73 a month, more than twice the containers of the small shape, and needs somebody who looks
  after it. Nothing here needs what it adds.
- **One server with Docker Compose.** It works today and is the cheapest. It has no standby, and its operator does backups,
  updates and certificates by hand.
- **A public load balancer.** It would need a certificate, a firewall of its own, and a way to refuse everyone who does not come through
  CloudFront.
- **Lambda.** Workers hold leases for minutes and stream uploads; that does not fit.

## Consequences

Fixed costs without any traffic: $84 or $424 a month. CloudFront limits an answer to 60 s. In the cheap shape the containers have public
addresses for outgoing traffic, because a NAT gateway would cost more than they do; no rule lets anything in.
