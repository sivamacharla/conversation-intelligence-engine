# Applies the configuration to a pretend AWS: no account, no credentials, nothing created.
#   pnpm infra:test

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b", "us-east-1c"] }
  }
  mock_data "aws_ec2_managed_prefix_list" {
    defaults = { id = "pl-cloudfront" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::mock-bucket", bucket_regional_domain_name = "mock-bucket.s3.us-east-1.amazonaws.com" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/mock" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:mock-AbCdEf" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/mock/0123456789abcdef", arn_suffix = "app/mock/0123456789abcdef", dns_name = "internal-mock.us-east-1.elb.amazonaws.com" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/mock/0123456789abcdef", arn_suffix = "targetgroup/mock/0123456789abcdef" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:us-east-1:123456789012:mock" }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = { arn = "arn:aws:cloudfront::123456789012:distribution/EMOCK", domain_name = "dmock.cloudfront.net", hosted_zone_id = "Z2FDTNDATAQYW2" }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::123456789012:function/mock" }
  }
  mock_resource "aws_appautoscaling_policy" {
    defaults = { arn = "arn:aws:autoscaling:us-east-1:123456789012:scalingPolicy:mock" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-east-1:123456789012:task-definition/mock:1" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:us-east-1:123456789012:cluster/mock" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:us-east-1:123456789012:repository/mock", repository_url = "123456789012.dkr.ecr.us-east-1.amazonaws.com/mock" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-east-1:123456789012:log-group:mock" }
  }
  mock_resource "aws_acm_certificate" {
    defaults = {
      arn                       = "arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-3333-4444-555555555555"
      domain_validation_options = [{ domain_name = "cie.example.com", resource_record_name = "_x.cie.example.com", resource_record_type = "CNAME", resource_record_value = "_y.acm-validations.aws" }]
    }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-3333-4444-555555555555" }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = { arn = "arn:aws:wafv2:us-east-1:123456789012:global/webacl/mock/11111111-2222-3333-4444-555555555555" }
  }
}
mock_provider "random" {}

variables {
  # The portfolio profile; the runs below change what they are about.
  environment        = "portfolio"
  high_availability  = false
  private_tasks      = false
  protect_data       = false
  image_tag          = "0123456789abcdef0123456789abcdef01234567"
  alert_email        = "ops@example.com"
  api                = { cpu = 256, memory = 512, min = 1, max = 2 }
  worker             = { cpu = 512, memory = 1024, min = 1, max = 2, concurrency = 2 }
  database           = { instance_class = "db.t4g.micro", storage_gb = 20, max_storage_gb = 40, backup_days = 1, max_connections = 80 }
  redis_node_type    = "cache.t4g.micro"
  monthly_budget_usd = 100
  github             = { repository = "owner/repo", environment = "portfolio", create_provider = true }
}

run "nothing_is_reachable_except_through_cloudfront" {
  assert {
    condition     = aws_lb.api.internal
    error_message = "The load balancer must be internal."
  }
  assert {
    condition     = alltrue([for r in aws_vpc_security_group_ingress_rule.inside : r.cidr_ipv4 == null && r.referenced_security_group_id != null])
    error_message = "Inside, only named groups may connect."
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.cloudfront.prefix_list_id == "pl-cloudfront" && aws_vpc_security_group_ingress_rule.cloudfront.cidr_ipv4 == null
    error_message = "Only CloudFront may reach the load balancer."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.inside) == 5 && alltrue([for k, v in local.allowed : v.to != "jobs"])
    error_message = "Workers accept no connection."
  }
  assert {
    condition     = !aws_db_instance.main.publicly_accessible && aws_db_instance.main.storage_encrypted && aws_elasticache_replication_group.main.transit_encryption_enabled && aws_elasticache_replication_group.main.at_rest_encryption_enabled
    error_message = "Database and Redis are private and encrypted."
  }
  assert {
    condition     = alltrue([for b in [aws_s3_bucket_public_access_block.uploads, aws_s3_bucket_public_access_block.web] : b.block_public_acls && b.block_public_policy && b.ignore_public_acls && b.restrict_public_buckets])
    error_message = "No bucket is public."
  }
  assert {
    condition     = alltrue([for p in [aws_s3_bucket_policy.uploads.policy, aws_s3_bucket_policy.web.policy] : strcontains(p, "\"aws:SecureTransport\":\"false\"")])
    error_message = "Buckets refuse unencrypted connections."
  }
}

run "containers_are_locked_down_and_hold_no_secret" {
  assert {
    condition     = alltrue([for t in aws_ecs_task_definition.this : alltrue([for c in jsondecode(t.container_definitions) : c.readonlyRootFilesystem && c.user == "65532" && c.linuxParameters.capabilities.drop[0] == "ALL"])])
    error_message = "Every container is read-only, without root and without capabilities."
  }
  assert {
    condition     = alltrue([for t in aws_ecs_task_definition.this : !strcontains(t.container_definitions, "ownerPassword") && !strcontains(t.container_definitions, "appPassword") && !strcontains(t.container_definitions, "redisPassword")])
    error_message = "A password is in a task definition."
  }
  assert {
    condition     = alltrue([for t in aws_ecs_task_definition.this : alltrue([for c in jsondecode(t.container_definitions) : endswith(c.image, ":0123456789abcdef0123456789abcdef01234567")])])
    error_message = "Images are named by commit."
  }
  assert {
    condition     = [for s in jsondecode(aws_ecs_task_definition.this["migrate"].container_definitions)[0].secrets : s.name] == ["APP_DB_PASSWORD", "DATABASE_URL"] && jsondecode(aws_ecs_task_definition.this["migrate"].container_definitions)[0].command == ["setup-database.mjs"]
    error_message = "The migration task prepares the role and migrates."
  }
  assert {
    condition     = one([for e in jsondecode(aws_ecs_task_definition.this["api"].container_definitions)[0].environment : e.value if e.name == "TRUST_PROXY"]) == "2" && one([for e in jsondecode(aws_ecs_task_definition.this["api"].container_definitions)[0].environment : e.value if e.name == "WEB_ORIGINS"]) == "https://dmock.cloudfront.net"
    error_message = "The API trusts exactly two proxies and one origin."
  }
}

run "each_role_can_do_its_job_and_no_more" {
  assert {
    condition     = toset(keys(aws_iam_role_policy.task)) == toset(["api", "worker"])
    error_message = "The migration task needs no permission at all."
  }
  assert {
    condition     = alltrue([for p in aws_iam_role_policy.task : !strcontains(p.policy, "\"*\"") && !strcontains(p.policy, "bedrock")])
    error_message = "No wildcard, and no model permission while the mock is used."
  }
  assert {
    condition     = strcontains(aws_iam_role_policy.task["api"].policy, "mock-bucket/org/*") && !strcontains(aws_iam_role_policy.task["api"].policy, "s3:GetObject") && !strcontains(aws_iam_role_policy.task["worker"].policy, "s3:PutObject")
    error_message = "The API writes uploads and cannot read them; the worker reads and cannot write them."
  }
  assert {
    condition     = jsondecode(aws_iam_role.deploy[0].assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:owner/repo:environment:portfolio"
    error_message = "Only the approved environment of this repository may deploy."
  }
  assert {
    condition     = !can(regex("(iam:Create|iam:Put|iam:Attach|secretsmanager|rds:|ec2:|\"ecs:\\*\"|\"s3:\\*\")", aws_iam_role_policy.deploy[0].policy))
    error_message = "The deploy role changes no infrastructure and reads no secret."
  }
}

run "the_portfolio_profile_is_the_cheap_one" {
  assert {
    condition     = length(aws_nat_gateway.main) == 0 && !aws_db_instance.main.multi_az && aws_elasticache_replication_group.main.num_cache_clusters == 1 && length(aws_wafv2_web_acl.site) == 0
    error_message = "Something expensive is on."
  }
  assert {
    condition     = aws_db_instance.main.skip_final_snapshot && !aws_db_instance.main.deletion_protection && aws_s3_bucket.uploads.force_destroy && !aws_lb.api.enable_deletion_protection
    error_message = "`terraform destroy` must remove everything."
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.this) == 17 && length(aws_budgets_budget.monthly.notification) == 4
    error_message = "The alarms do not depend on the profile."
  }
  assert {
    condition     = contains(keys(aws_ecs_service.this), "worker") && !contains(keys(aws_ecs_service.this), "transcriber")
    error_message = "One worker does everything."
  }
}

run "the_production_profile_survives_the_loss_of_a_zone" {
  variables {
    environment       = "production"
    high_availability = true
    private_tasks     = true
    protect_data      = true
    web_firewall      = true
    transcriber       = { cpu = 512, memory = 1024, count = 1 }
    domain            = { name = "cie.example.com", zone_id = "Z0123456789" }
  }
  assert {
    condition     = aws_db_instance.main.multi_az && aws_elasticache_replication_group.main.automatic_failover_enabled && aws_elasticache_replication_group.main.num_cache_clusters == 2 && length(aws_nat_gateway.main) == 2
    error_message = "Every part needs a second one."
  }
  assert {
    condition     = aws_db_instance.main.deletion_protection && !aws_db_instance.main.skip_final_snapshot && aws_lb.api.enable_deletion_protection && !aws_s3_bucket.uploads.force_destroy
    error_message = "Data must not be deleted by mistake."
  }
  assert {
    condition     = length(aws_flow_log.refused) == 1 && aws_flow_log.refused[0].traffic_type == "REJECT"
    error_message = "Refused traffic is recorded."
  }
  assert {
    condition     = alltrue([for s in aws_ecs_service.this : !s.network_configuration[0].assign_public_ip])
    error_message = "Containers have no public address."
  }
  assert {
    condition     = aws_lb_listener.api.protocol == "HTTPS" && aws_vpc_security_group_ingress_rule.cloudfront.from_port == 443 && aws_cloudfront_vpc_origin.api.vpc_origin_endpoint_config[0].origin_protocol_policy == "https-only"
    error_message = "With a domain the inner way is encrypted too."
  }
  assert {
    condition     = output.site_url == "https://cie.example.com" && one([for e in jsondecode(aws_ecs_task_definition.this["worker"].container_definitions)[0].environment : e.value if e.name == "WORKER_ROLES"]) == "analysis"
    error_message = "Recordings have their own service."
  }
}

run "a_bedrock_model_gets_permission_for_itself_only" {
  variables {
    model = {
      provider        = "bedrock"
      model_id        = "global.anthropic.claude-haiku-5-5"
      other_model_ids = ["global.anthropic.claude-sonnet-5-6"]
      routes          = { "critic.review" = "global.anthropic.claude-sonnet-5-6" }
      prices          = { "global.anthropic.claude-haiku-5-5" = { inputPerMTok = 0.1, outputPerMTok = 0.5 }, "global.anthropic.claude-sonnet-5-6" = { inputPerMTok = 2, outputPerMTok = 10 } }
    }
  }
  assert {
    condition = one([for s in jsondecode(aws_iam_role_policy.task["worker"].policy).Statement : s.Resource if s.Sid == "ConfiguredModelsOnly"]) == [
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-haiku-5-5",
      "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-5-5",
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-sonnet-5-6",
      "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5-6",
    ]
    error_message = "Exactly the configured models."
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.this) == 21 && length(aws_secretsmanager_secret.model_key) == 0
    error_message = "Paid models bring their alarms; Bedrock needs no key."
  }
}

run "openai_reads_its_key_from_a_secret_a_person_filled" {
  variables {
    model = { provider = "openai", model_id = "gpt-6-luna", prices = { "gpt-6-luna" = { inputPerMTok = 0.1, outputPerMTok = 0.5 } } }
  }
  assert {
    condition     = contains([for s in jsondecode(aws_ecs_task_definition.this["worker"].container_definitions)[0].secrets : s.name], "OPENAI_API_KEY") && output.model_key_secret == "cie-portfolio/openai-api-key"
    error_message = "The key is a secret of the services."
  }
}

run "a_paid_model_without_a_price_is_refused" {
  command = plan
  variables {
    model = { provider = "bedrock", model_id = "global.anthropic.claude-haiku-5-5" }
  }
  expect_failures = [var.model]
}

run "a_tag_that_can_move_is_refused" {
  command = plan
  variables {
    image_tag = "latest"
  }
  expect_failures = [var.image_tag]
}
