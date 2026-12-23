# --- Images ---------------------------------------------------------------------------------------

resource "aws_ecr_repository" "this" {
  for_each             = toset(["api", "worker", "migrate"])
  name                 = "${local.name}/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = !var.protect_data
  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "this" {
  for_each   = aws_ecr_repository.this
  repository = each.value.name
  policy = jsonencode({ rules = [{
    rulePriority = 1
    description  = "Keep the last 20 versions to roll back to"
    selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 20 }
    action       = { type = "expire" }
  }] })
}

# --- Settings -------------------------------------------------------------------------------------

locals {
  models = var.model.provider == "mock" ? [] : concat([var.model.model_id], var.model.other_model_ids)
  common_env = merge(
    {
      NODE_ENV            = "production"
      LOG_LEVEL           = "info"
      STORAGE_DRIVER      = "s3"
      S3_BUCKET           = aws_s3_bucket.uploads.id
      S3_REGION           = var.region
      METRICS             = "emf"
      METRICS_ENVIRONMENT = var.environment
      LLM_PROVIDER        = var.model.provider
    },
    var.model.provider == "mock" ? {} : {
      LLM_PRICES = jsonencode(var.model.prices)
    },
    length(var.model.routes) == 0 ? {} : { LLM_ROUTES = jsonencode(var.model.routes) },
    length(var.model.fallbacks) == 0 ? {} : { LLM_FALLBACKS = jsonencode(var.model.fallbacks) },
    var.model.settings_json == "" ? {} : { LLM_MODEL_SETTINGS = var.model.settings_json },
    var.model.provider == "openai" ? { OPENAI_MODEL = var.model.model_id } : {},
    var.model.provider == "bedrock" ? { BEDROCK_REGION = var.region, BEDROCK_MODEL_ID = var.model.model_id } : {},
  )
  common_secrets = merge(
    { for k in ["DATABASE_URL", "REDIS_URL"] : k => "${aws_secretsmanager_secret.service["app"].arn}:${k}::" },
    var.model.provider == "openai" ? { OPENAI_API_KEY = aws_secretsmanager_secret.model_key[0].arn } : {},
  )

  node = "/nodejs/bin/node"
  tasks = merge(
    {
      api = {
        image   = "api", cpu = var.api.cpu, memory = var.api.memory, role = "api", command = null
        env     = merge(local.common_env, { API_HOST = "0.0.0.0", API_PORT = "4010", WEB_ORIGINS = local.site_url, TRUST_PROXY = "2" })
        secrets = local.common_secrets
        health  = "fetch('http://127.0.0.1:4010/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
        port    = 4010
      }
      worker = {
        image   = "worker", cpu = var.worker.cpu, memory = var.worker.memory, role = "worker", command = null
        env     = merge(local.common_env, { WORKER_ROLES = var.transcriber == null ? "analysis,audio" : "analysis", WORKER_CONCURRENCY = tostring(var.worker.concurrency), WORKER_HEALTH_PORT = "4011" })
        secrets = local.common_secrets
        health  = "fetch('http://127.0.0.1:4011/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
        port    = null
      }
      # Started by the deployment, never as a service.
      migrate = {
        image   = "migrate", cpu = 256, memory = 512, role = "migrate", command = ["setup-database.mjs"]
        env     = {}
        secrets = { for k in ["DATABASE_URL", "APP_DB_PASSWORD"] : k => "${aws_secretsmanager_secret.service["migrate"].arn}:${k}::" }
        health  = null
        port    = null
      }
    },
    var.transcriber == null ? {} : {
      transcriber = {
        image   = "worker", cpu = var.transcriber.cpu, memory = var.transcriber.memory, role = "worker", command = null
        env     = merge(local.common_env, { WORKER_ROLES = "audio", WORKER_HEALTH_PORT = "4011" })
        secrets = local.common_secrets
        health  = "fetch('http://127.0.0.1:4011/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
        port    = null
      }
    }
  )
}

# --- Tasks ----------------------------------------------------------------------------------------

resource "aws_cloudwatch_log_group" "this" {
  for_each          = local.tasks
  name              = "/${local.name}/${each.key}"
  retention_in_days = var.log_retention_days
}

resource "aws_ecs_cluster" "main" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = var.high_availability ? "enabled" : "disabled"
  }
}

resource "aws_ecs_cluster_capacity_providers" "main" {
  cluster_name       = aws_ecs_cluster.main.name
  capacity_providers = ["FARGATE"]
}

resource "aws_ecs_task_definition" "this" {
  for_each                 = local.tasks
  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = aws_iam_role.execution[each.value.role].arn
  task_role_arn            = aws_iam_role.task[each.value.role].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([merge(
    {
      name                   = each.key
      image                  = "${aws_ecr_repository.this[each.value.image].repository_url}:${var.image_tag}"
      essential              = true
      user                   = "65532"
      readonlyRootFilesystem = true
      linuxParameters        = { initProcessEnabled = true, capabilities = { drop = ["ALL"] } }
      environment            = [for k in sort(keys(each.value.env)) : { name = k, value = each.value.env[k] }]
      secrets                = [for k in sort(keys(each.value.secrets)) : { name = k, valueFrom = each.value.secrets[k] }]
      # Longer than SHUTDOWN_GRACE_MS, so running work can finish.
      stopTimeout = 60
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.this[each.key].name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = each.key
          # A slow log service must not stop the application.
          "mode"            = "non-blocking"
          "max-buffer-size" = "4m"
        }
      }
    },
    each.value.command == null ? {} : { command = each.value.command },
    each.value.port == null ? {} : { portMappings = [{ containerPort = each.value.port, protocol = "tcp" }] },
    each.value.health == null ? {} : { healthCheck = { command = ["CMD", local.node, "-e", each.value.health], interval = 15, timeout = 5, retries = 3, startPeriod = 30 } },
  )])
}

# --- Services -------------------------------------------------------------------------------------

resource "aws_ecs_service" "this" {
  for_each = { for k, v in {
    api         = var.api.min
    worker      = var.worker.min
    transcriber = try(var.transcriber.count, 0)
  } : k => v if contains(keys(local.tasks), k) }

  name            = each.key
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.this[each.key].arn
  desired_count   = each.value

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }
  network_configuration {
    subnets          = var.private_tasks ? aws_subnet.private[*].id : aws_subnet.public[*].id
    security_groups  = [aws_security_group.this[each.key == "api" ? "api" : "jobs"].id]
    assign_public_ip = !var.private_tasks
  }
  dynamic "load_balancer" {
    for_each = each.key == "api" ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.api.arn
      container_name   = "api"
      container_port   = 4010
    }
  }
  # New containers must be healthy before the old ones stop. If they never are, ECS goes back by itself.
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = each.key == "api" ? 60 : null
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  propagate_tags = "SERVICE"

  # The deploy workflow moves the services to a new image; autoscaling changes their number.
  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }
  depends_on = [aws_lb_listener.api, aws_ecs_cluster_capacity_providers.main]
}

# --- Load balancer (inside the network; CloudFront is the only way in) ------------------------------

resource "aws_lb" "api" {
  name                       = local.name
  internal                   = true
  load_balancer_type         = "application"
  subnets                    = aws_subnet.private[*].id
  security_groups            = [aws_security_group.this["alb"].id]
  drop_invalid_header_fields = true
  idle_timeout               = 120
  enable_deletion_protection = var.protect_data
}

resource "aws_lb_target_group" "api" {
  name_prefix          = "api-"
  vpc_id               = aws_vpc.main.id
  target_type          = "ip"
  protocol             = "HTTP"
  port                 = 4010
  deregistration_delay = 30
  health_check {
    path                = "/health/ready"
    interval            = 10
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
  lifecycle {
    create_before_destroy = true
  }
}

# trivy:ignore:AVD-AWS-0054 Without a domain there is no certificate for this name. The hop is inside the VPC, from CloudFront's own interface; with a domain it is HTTPS.
resource "aws_lb_listener" "api" {
  load_balancer_arn = aws_lb.api.arn
  port              = local.alb_port
  protocol          = var.domain == null ? "HTTP" : "HTTPS"
  ssl_policy        = var.domain == null ? null : "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.domain == null ? null : aws_acm_certificate_validation.regional[0].certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}

# --- Scaling --------------------------------------------------------------------------------------

resource "aws_appautoscaling_target" "this" {
  for_each           = { api = var.api, worker = var.worker }
  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.this[each.key].name}"
  min_capacity       = each.value.min
  max_capacity       = each.value.max
}

resource "aws_appautoscaling_policy" "api_cpu" {
  name               = "cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.this["api"].service_namespace
  scalable_dimension = aws_appautoscaling_target.this["api"].scalable_dimension
  resource_id        = aws_appautoscaling_target.this["api"].resource_id
  target_tracking_scaling_policy_configuration {
    target_value       = 60
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

# Workers follow the queue: how long work waits says more than how busy the processor is.
resource "aws_appautoscaling_policy" "worker" {
  for_each           = { out = 1, in = -1 }
  name               = "queue-${each.key}"
  policy_type        = "StepScaling"
  service_namespace  = aws_appautoscaling_target.this["worker"].service_namespace
  scalable_dimension = aws_appautoscaling_target.this["worker"].scalable_dimension
  resource_id        = aws_appautoscaling_target.this["worker"].resource_id
  step_scaling_policy_configuration {
    adjustment_type         = "ChangeInCapacity"
    cooldown                = each.key == "out" ? 120 : 600
    metric_aggregation_type = "Maximum"
    step_adjustment {
      scaling_adjustment          = each.value
      metric_interval_lower_bound = each.key == "out" ? 0 : null
      metric_interval_upper_bound = each.key == "in" ? 0 : null
    }
  }
}
