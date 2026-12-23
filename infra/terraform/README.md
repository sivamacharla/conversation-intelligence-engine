# AWS with Terraform

Creates everything the system needs on AWS. What it is and what it costs is in [docs/AWS.md](../../docs/AWS.md).
**It has not been applied to a real account.** It is valid, tested against a pretend AWS
(`pnpm infra:test`), and scanned in CI.

> Applying this costs money from the first hour: about $2.80 a day for `portfolio`, $14 for `production`.

You need Terraform 1.11 or newer, the AWS CLI signed in to your account (`aws sso login`; no access keys),
and Docker.

## Once

1. A bucket for Terraform's state. The state holds no password, but keep it private and with versions:

   ```
   aws s3api create-bucket --bucket <your-state-bucket> --region us-east-1
   aws s3api put-bucket-versioning --bucket <your-state-bucket> --versioning-configuration Status=Enabled
   cp envs/backend.hcl.example envs/portfolio.backend.hcl      # fill in the bucket
   ```

2. Look at what will be made. This is free:

   ```
   terraform init -backend-config=envs/portfolio.backend.hcl
   terraform plan -var-file=envs/portfolio.tfvars -var alert_email=<you> -var image_tag=$(git rev-parse HEAD) -out=portfolio.tfplan
   ```

3. The registry first, because the containers start from it:

   ```
   terraform apply -target=aws_ecr_repository.this -var-file=envs/portfolio.tfvars -var alert_email=<you> -var image_tag=$(git rev-parse HEAD)
   aws ecr get-login-password | docker login --username AWS --password-stdin <account>.dkr.ecr.us-east-1.amazonaws.com
   for p in api worker migrate; do
     docker build -f ../docker/Dockerfile --target $p -t <account>.dkr.ecr.us-east-1.amazonaws.com/cie-portfolio/$p:$(git rev-parse HEAD) ../..
     docker push <account>.dkr.ecr.us-east-1.amazonaws.com/cie-portfolio/$p:$(git rev-parse HEAD)
   done
   ```

4. Everything else, in 20 to 30 minutes (the database and CloudFront are slow):

   ```
   terraform apply -var-file=envs/portfolio.tfvars -var alert_email=<you> -var image_tag=$(git rev-parse HEAD)
   ```

   The services cannot start yet, because the database is empty. Confirm the mail AWS sends about alarms.

5. The first release prepares the database, starts the services and publishes the web app:

   ```
   pnpm --filter @cie/web... build
   terraform output -json deploy | jq -r 'to_entries[]|"export \(.key)=\(.value)"' > /tmp/deploy.env && . /tmp/deploy.env
   cd ../.. && node scripts/deploy-aws.mjs --tag $(git rev-parse HEAD) --web apps/web/dist
   ```

6. The first organization and its administrator. The command is in the API's image and runs once:

   ```
   aws ecs run-task --cluster $CLUSTER --task-definition $REPOSITORY-api --launch-type FARGATE \
     --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$SECURITY_GROUP],assignPublicIp=$PUBLIC_IP}" \
     --overrides '{"containerOverrides":[{"name":"api","command":["dist/admin.js","--slug","demo","--name","Demo","--email","<you>","--display-name","<your name>"]}]}'
   ```

   Its log (`/cie-portfolio/api`) shows an invitation token that works once. Open
   `<site_url>/invitation#<token>` and choose a password; after that the token in the log is worth nothing.

## Releases from GitHub

In the repository's settings, make an environment named like `github.environment`, add yourself as a
**required reviewer**, allow only the branch `main`, and add one variable:

| Name | Value |
| --- | --- |
| `AWS_DEPLOY` | the output of `terraform output -json deploy` |

Then *Actions, deploy, Run workflow*. It refuses to start without a reviewer or before CI has passed.
There is no AWS key in GitHub: the job gets one hour of access through OIDC, only from this environment
of this repository, and can push images and update services but not change the infrastructure.

## A real model

Off by default. For Bedrock, in a `.tfvars` file:

```hcl
model = {
  provider        = "bedrock"
  model_id        = "global.anthropic.claude-haiku-5-5"
  prices          = { "global.anthropic.claude-haiku-5-5" = { inputPerMTok = 0.10, outputPerMTok = 0.50 } }
  daily_alarm_usd = 5
}
```

The services get permission for these models only, and refuse one without a price. Organizations also need
their own daily and monthly limits before anything is called. For OpenAI, put the key in the secret that
`terraform output model_key_secret` names, by hand:
`aws secretsmanager put-secret-value --secret-id <name> --secret-string file://key.txt`.

## Changes

`terraform apply` with the tag that is running (`aws ecs describe-services`), then a release: services keep
their version until one, so a changed setting takes effect with it.

## Taking it down

```
terraform destroy -var-file=envs/portfolio.tfvars -var alert_email=<you> -var image_tag=$(git rev-parse HEAD)
```

`portfolio` leaves nothing behind except the state bucket. `production` refuses until `protect_data` is
set to false and applied, and keeps a last database snapshot. Check *Billing, Bills* the next day.
