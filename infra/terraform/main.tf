data "aws_caller_identity" "current" {}

data "aws_availability_zones" "all" {
  state = "available"
  # CloudFront cannot reach a load balancer in these zones (VPC origins).
  exclude_zone_ids = ["use1-az3", "usw1-az2", "apne1-az3", "cac1-az3"]
}

locals {
  name    = "cie-${var.environment}"
  account = data.aws_caller_identity.current.account_id
  zones   = slice(data.aws_availability_zones.all.names, 0, 2)
  # Two zones always: the load balancer and the database need them. High availability uses them for real.
  nat_count = var.private_tasks ? (var.high_availability ? 2 : 1) : 0
  site      = var.domain == null ? aws_cloudfront_distribution.site.domain_name : var.domain.name
  site_url  = "https://${local.site}"
}
