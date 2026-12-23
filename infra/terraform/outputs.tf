output "site_url" {
  value = local.site_url
}

output "deploy" {
  description = "What scripts/deploy-aws.mjs and the deploy workflow need. Nothing here is secret."
  value = {
    AWS_REGION       = var.region
    DEPLOY_ROLE_ARN  = try(aws_iam_role.deploy[0].arn, "")
    CLUSTER          = aws_ecs_cluster.main.name
    REGISTRY         = split("/", aws_ecr_repository.this["api"].repository_url)[0]
    REPOSITORY       = local.name
    SERVICES         = join(",", sort(keys(aws_ecs_service.this)))
    SUBNETS          = join(",", var.private_tasks ? aws_subnet.private[*].id : aws_subnet.public[*].id)
    SECURITY_GROUP   = aws_security_group.this["jobs"].id
    PUBLIC_IP        = var.private_tasks ? "DISABLED" : "ENABLED"
    WEB_BUCKET       = aws_s3_bucket.web.id
    DISTRIBUTION_ID  = aws_cloudfront_distribution.site.id
    DISTRIBUTION_ARN = aws_cloudfront_distribution.site.arn
    SITE_URL         = local.site_url
  }
}

output "model_key_secret" {
  description = "Where to put the OpenAI key, when OpenAI is chosen."
  value       = try(aws_secretsmanager_secret.model_key[0].name, null)
}
