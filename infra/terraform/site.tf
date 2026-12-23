# One address for everything: files come from S3, /v1 goes to the API. The browser sees one origin, so
# cookies stay first-party and no cross-origin rule is needed.

locals {
  cdn_managed = {
    cache_files  = "658327ea-f89d-4fab-a63d-7e88639e58f6" # Managed-CachingOptimized
    cache_none   = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # Managed-CachingDisabled
    pass_request = "216adef6-5c7f-47e4-b989-5492eafa07d3" # Managed-AllViewer
  }
}

resource "aws_cloudfront_origin_access_control" "web" {
  name                              = "${local.name}-web"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# The way from CloudFront to the internal load balancer. It never crosses the public internet.
resource "aws_cloudfront_vpc_origin" "api" {
  vpc_origin_endpoint_config {
    name                   = local.name
    arn                    = aws_lb.api.arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = var.domain == null ? "http-only" : "https-only"
    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }
}

# The app's own addresses (/runs/…) are all served by index.html.
resource "aws_cloudfront_function" "app_paths" {
  name    = "${local.name}-app-paths"
  runtime = "cloudfront-js-2.0"
  publish = true
  code    = file("${path.module}/app-paths.js")
}

# The same headers as infra/nginx/security-headers.conf; a test compares the two.
resource "aws_cloudfront_response_headers_policy" "web" {
  name = "${local.name}-web"
  security_headers_config {
    content_security_policy {
      content_security_policy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'"
      override                = true
    }
    strict_transport_security {
      access_control_max_age_sec = 31536000
      override                   = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
  }
  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = "camera=(), microphone=(), geolocation=(), payment=()"
      override = true
    }
    items {
      header   = "Cross-Origin-Opener-Policy"
      value    = "same-origin"
      override = true
    }
    items {
      header   = "Cross-Origin-Resource-Policy"
      value    = "same-origin"
      override = true
    }
  }
}

# trivy:ignore:AVD-AWS-0010 Access logs would keep visitors' addresses. The load balancer's metrics and the API's own log, which has none, are enough.
resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  comment             = local.name
  default_root_object = "index.html"
  http_version        = "http2and3"
  is_ipv6_enabled     = true
  price_class         = "PriceClass_100"
  aliases             = var.domain == null ? [] : [var.domain.name]
  web_acl_id          = var.web_firewall ? aws_wafv2_web_acl.site[0].arn : null
  wait_for_deployment = true

  origin {
    origin_id                = "web"
    domain_name              = aws_s3_bucket.web.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.web.id
  }
  origin {
    origin_id   = "api"
    domain_name = aws_lb.api.dns_name
    vpc_origin_config {
      vpc_origin_id = aws_cloudfront_vpc_origin.api.id
      # Chat waits for a model; 60 s is the most CloudFront allows without a quota increase.
      origin_read_timeout      = 60
      origin_keepalive_timeout = 60
    }
  }

  default_cache_behavior {
    target_origin_id           = "web"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = local.cdn_managed.cache_files
    response_headers_policy_id = aws_cloudfront_response_headers_policy.web.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.app_paths.arn
    }
  }
  dynamic "ordered_cache_behavior" {
    # /health/ready is what a deployment asks before it calls itself done.
    for_each = {
      "/v1/*"     = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      "/health/*" = ["GET", "HEAD"]
    }
    content {
      path_pattern             = ordered_cache_behavior.key
      target_origin_id         = "api"
      viewer_protocol_policy   = "https-only"
      allowed_methods          = ordered_cache_behavior.value
      cached_methods           = ["GET", "HEAD"]
      compress                 = false
      cache_policy_id          = local.cdn_managed.cache_none
      origin_request_policy_id = local.cdn_managed.pass_request
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }
  viewer_certificate {
    cloudfront_default_certificate = var.domain == null
    acm_certificate_arn            = var.domain == null ? null : aws_acm_certificate_validation.global[0].certificate_arn
    ssl_support_method             = var.domain == null ? null : "sni-only"
    minimum_protocol_version       = var.domain == null ? null : "TLSv1.2_2021"
  }
}

# --- Your own name (optional) -----------------------------------------------------------------------
# CloudFront takes certificates from us-east-1 only; the load balancer needs one from its own region.

resource "aws_acm_certificate" "site" {
  for_each          = var.domain == null ? {} : { global = "us-east-1", regional = var.region }
  region            = each.value
  domain_name       = var.domain.name
  validation_method = "DNS"
  lifecycle {
    create_before_destroy = true
  }
}

# Both certificates are for the same name in the same account, so one record proves both.
resource "aws_route53_record" "proof" {
  count           = var.domain == null ? 0 : 1
  zone_id         = var.domain.zone_id
  name            = one(aws_acm_certificate.site["global"].domain_validation_options).resource_record_name
  type            = one(aws_acm_certificate.site["global"].domain_validation_options).resource_record_type
  records         = [one(aws_acm_certificate.site["global"].domain_validation_options).resource_record_value]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "global" {
  count                   = var.domain == null ? 0 : 1
  region                  = "us-east-1"
  certificate_arn         = aws_acm_certificate.site["global"].arn
  validation_record_fqdns = [aws_route53_record.proof[0].fqdn]
}

resource "aws_acm_certificate_validation" "regional" {
  count                   = var.domain == null ? 0 : 1
  certificate_arn         = aws_acm_certificate.site["regional"].arn
  validation_record_fqdns = [aws_route53_record.proof[0].fqdn]
}

resource "aws_route53_record" "site" {
  for_each = var.domain == null ? toset([]) : toset(["A", "AAAA"])
  zone_id  = var.domain.zone_id
  name     = var.domain.name
  type     = each.key
  alias {
    name                   = aws_cloudfront_distribution.site.domain_name
    zone_id                = aws_cloudfront_distribution.site.hosted_zone_id
    evaluate_target_health = false
  }
}

# --- Firewall (optional) ------------------------------------------------------------------------------

resource "aws_wafv2_web_acl" "site" {
  count  = var.web_firewall ? 1 : 0
  region = "us-east-1"
  name   = local.name
  scope  = "CLOUDFRONT"
  default_action {
    allow {}
  }
  rule {
    name     = "too-many-requests"
    priority = 1
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 2000
        aggregate_key_type = "IP"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "too-many-requests"
      sampled_requests_enabled   = false
    }
  }
  dynamic "rule" {
    for_each = { AWSManagedRulesAmazonIpReputationList = 2, AWSManagedRulesKnownBadInputsRuleSet = 3 }
    content {
      name     = rule.key
      priority = rule.value
      override_action {
        none {}
      }
      statement {
        managed_rule_group_statement {
          vendor_name = "AWS"
          name        = rule.key
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = rule.key
        sampled_requests_enabled   = false
      }
    }
  }
  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = local.name
    # Samples would keep customers' requests.
    sampled_requests_enabled = false
  }
}
