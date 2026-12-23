# What each alarm means and what to do about it is in docs/OPERATIONS.md, under the alarm's name.

# trivy:ignore:AVD-AWS-0095 Alarm names and numbers, no customer data; encryption would need a key of its own.
resource "aws_sns_topic" "alarms" {
  name = "${local.name}-alarms"
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

locals {
  app = { namespace = "CIE", dimensions = { Environment = var.environment, Service = "worker" } }
  alb = { namespace = "AWS/ApplicationELB", dimensions = { LoadBalancer = aws_lb.api.arn_suffix } }
  tg  = { namespace = "AWS/ApplicationELB", dimensions = { LoadBalancer = aws_lb.api.arn_suffix, TargetGroup = aws_lb_target_group.api.arn_suffix } }
  db  = { namespace = "AWS/RDS", dimensions = { DBInstanceIdentifier = aws_db_instance.main.identifier } }
  # One node is always there; its name is fixed by ElastiCache.
  redis = { namespace = "AWS/ElastiCache", dimensions = { CacheClusterId = "${local.name}-001" } }
  ecs   = { for s in ["api", "worker"] : s => { namespace = "AWS/ECS", dimensions = { ClusterName = aws_ecs_cluster.main.name, ServiceName = s } } }
  gb    = 1024 * 1024 * 1024

  # metric, statistic, threshold; `for` minutes of `period` seconds each; `missing` data is good unless said otherwise.
  alarms = merge(
    {
      api-down            = merge(local.tg, { metric = "HealthyHostCount", stat = "Minimum", below = 1, period = 60, times = 2, missing = "breaching", text = "No API container is healthy" })
      api-slow            = merge(local.alb, { metric = "TargetResponseTime", stat = "p95", above = 2, period = 300, times = 3, text = "95% of answers took longer than 2 s for 15 minutes" })
      api-cpu             = merge(local.ecs.api, { metric = "CPUUtilization", stat = "Average", above = 85, period = 300, times = 3, text = "The API stays above 85% CPU: it is at its largest size, or scaling does not help" })
      api-memory          = merge(local.ecs.api, { metric = "MemoryUtilization", stat = "Maximum", above = 85, period = 300, times = 3, text = "The API is close to its memory limit" })
      worker-down         = merge(local.app, { metric = "WorkerAlive", stat = "Maximum", below = 1, period = 60, times = 5, missing = "breaching", text = "No worker has reported for 5 minutes: nothing is analysed" })
      worker-memory       = merge(local.ecs.worker, { metric = "MemoryUtilization", stat = "Maximum", above = 85, period = 300, times = 3, text = "A worker is close to its memory limit" })
      queue-stuck         = merge(local.app, { metric = "OldestWaitingSeconds", stat = "Maximum", above = 900, period = 300, times = 2, text = "Something has waited for more than 15 minutes" })
      messages-unsent     = merge(local.app, { metric = "OutboxUnsent", stat = "Minimum", above = 100, period = 300, times = 2, text = "Messages do not reach the queue: Redis is away or full" })
      work-given-up       = merge(local.app, { metric = "DeadLettered", stat = "Maximum", above = 0, period = 300, times = 1, text = "A task failed for good and needs a person" })
      tasks-failing       = merge(local.app, { metric = "TasksFailed", stat = "Sum", above = 5, period = 900, times = 1, text = "More than 5 tasks failed in 15 minutes" })
      storage-failing     = merge(local.app, { metric = "StorageErrors", stat = "Sum", above = 3, period = 900, times = 1, text = "The upload bucket could not be read" })
      database-cpu        = merge(local.db, { metric = "CPUUtilization", stat = "Average", above = 80, period = 300, times = 3, text = "The database stays above 80% CPU" })
      database-disk       = merge(local.db, { metric = "FreeStorageSpace", stat = "Minimum", below = 3 * local.gb, period = 300, times = 2, text = "Less than 3 GB free, and storage has not grown" })
      database-memory     = merge(local.db, { metric = "FreeableMemory", stat = "Minimum", below = 0.08 * local.gb, period = 300, times = 3, text = "The database is short of memory" })
      database-connection = merge(local.db, { metric = "DatabaseConnections", stat = "Maximum", above = floor(var.database.max_connections * 0.8), period = 300, times = 2, text = "80% of the database connections are in use" })
      redis-memory        = merge(local.redis, { metric = "DatabaseMemoryUsagePercentage", stat = "Maximum", above = 75, period = 300, times = 2, text = "Redis refuses writes when it is full" })
      redis-cpu           = merge(local.redis, { metric = "EngineCPUUtilization", stat = "Average", above = 80, period = 300, times = 3, text = "Redis is at its limit" })
    },
    { for name, a in {
      model-timeouts   = { metric = "ModelTimeouts", above = 10, period = 900, text = "More than 10 model calls got no answer in 15 minutes" }
      model-errors     = { metric = "ModelErrors", above = 30, period = 900, text = "More than 30 model calls failed in 15 minutes" }
      model-cost       = { metric = "ModelCostMicroUsd", above = var.model.daily_alarm_usd * 1000000, period = 86400, text = "The models cost more in a day than model.daily_alarm_usd" }
      budget-exhausted = { metric = "BudgetRefusals", above = 0, period = 300, text = "A spending limit stopped a model call" }
    } : name => merge(local.app, a, { stat = "Sum", times = 1 }) if var.model.provider != "mock" },
  )
}

resource "aws_cloudwatch_metric_alarm" "this" {
  for_each            = local.alarms
  alarm_name          = "${local.name}-${each.key}"
  alarm_description   = "${each.value.text}. What to do: docs/OPERATIONS.md, ${each.key}."
  comparison_operator = can(each.value.below) ? "LessThanThreshold" : "GreaterThanThreshold"
  threshold           = can(each.value.below) ? each.value.below : each.value.above
  evaluation_periods  = each.value.times
  treat_missing_data  = try(each.value.missing, "notBreaching")
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  # Chat and action planning call models from the API, so model totals are added up over both services.
  dynamic "metric_query" {
    for_each = startswith(each.key, "model-") || each.key == "budget-exhausted" ? { api = false, worker = false, total = true } : { only = true }
    content {
      id          = metric_query.key
      return_data = metric_query.value
      expression  = metric_query.key == "total" ? "FILL(api, 0) + FILL(worker, 0)" : null
      label       = metric_query.key == "total" ? each.value.metric : null
      dynamic "metric" {
        for_each = metric_query.key == "total" ? [] : [1]
        content {
          namespace   = each.value.namespace
          metric_name = each.value.metric
          period      = each.value.period
          stat        = each.value.stat
          dimensions  = metric_query.key == "only" ? each.value.dimensions : merge(each.value.dimensions, { Service = metric_query.key })
        }
      }
    }
  }
}

# A share and not a number: ten errors are nothing on a busy day and everything on a quiet one.
resource "aws_cloudwatch_metric_alarm" "api_errors" {
  alarm_name          = "${local.name}-api-errors"
  alarm_description   = "More than 2% of requests failed for 10 minutes, and at least 5 of them. What to do: docs/OPERATIONS.md, api-errors."
  comparison_operator = "GreaterThanThreshold"
  threshold           = 2
  evaluation_periods  = 2
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  metric_query {
    id          = "share"
    label       = "Failed requests, %"
    return_data = true
    expression  = "IF(FILL(target, 0) + FILL(balancer, 0) >= 5, 100 * (FILL(target, 0) + FILL(balancer, 0)) / requests, 0)"
  }
  dynamic "metric_query" {
    for_each = { requests = "RequestCount", target = "HTTPCode_Target_5XX_Count", balancer = "HTTPCode_ELB_5XX_Count" }
    content {
      id = metric_query.key
      metric {
        namespace   = "AWS/ApplicationELB"
        metric_name = metric_query.value
        period      = 300
        stat        = "Sum"
        dimensions  = local.alb.dimensions
      }
    }
  }
}

# These two do not tell anybody anything: they move the number of workers.
resource "aws_cloudwatch_metric_alarm" "scale_worker" {
  for_each            = { out = 120, in = 5 }
  alarm_name          = "${local.name}-scale-worker-${each.key}"
  alarm_description   = "Adds a worker when work waits for 2 minutes, removes one when the queue has been empty for 15."
  comparison_operator = each.key == "out" ? "GreaterThanThreshold" : "LessThanThreshold"
  threshold           = each.value
  evaluation_periods  = each.key == "out" ? 1 : 15
  period              = 60
  statistic           = "Maximum"
  namespace           = local.app.namespace
  metric_name         = "OldestWaitingSeconds"
  dimensions          = local.app.dimensions
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_appautoscaling_policy.worker[each.key].arn]
}

resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = local.name
  dashboard_body = jsonencode({ widgets = [for i, w in [
    { title = "Requests and errors", metrics = [["AWS/ApplicationELB", "RequestCount", "LoadBalancer", aws_lb.api.arn_suffix, { stat = "Sum" }], [".", "HTTPCode_Target_5XX_Count", ".", ".", { stat = "Sum" }]] },
    { title = "Answer time (s)", metrics = [for s in ["p50", "p95", "p99"] : ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.api.arn_suffix, { stat = s, label = s }]] },
    { title = "Work waiting", metrics = [["CIE", "WorkWaiting", "Environment", var.environment, "Service", "worker", { stat = "Maximum" }], [".", "OldestWaitingSeconds", ".", ".", ".", ".", { stat = "Maximum" }]] },
    { title = "Tasks", metrics = [for m in ["TasksSucceeded", "TasksRetried", "TasksFailed"] : ["CIE", m, "Environment", var.environment, "Service", "worker", { stat = "Sum" }]] },
    { title = "Model calls", metrics = concat([for m in ["ModelCalls", "ModelErrors", "ModelTimeouts", "BudgetRefusals"] : [for s in ["api", "worker"] : ["CIE", m, "Environment", var.environment, "Service", s, { stat = "Sum", label = "${m} (${s})" }]]]...) },
    { title = "Model tokens and cost (millionths of a dollar)", metrics = concat([for m in ["ModelInputTokens", "ModelOutputTokens", "ModelCostMicroUsd"] : [for s in ["api", "worker"] : ["CIE", m, "Environment", var.environment, "Service", s, { stat = "Sum", label = "${m} (${s})" }]]]...) },
    { title = "Containers: CPU and memory (%)", metrics = concat([for s in ["api", "worker"] : [for m in ["CPUUtilization", "MemoryUtilization"] : ["AWS/ECS", m, "ClusterName", local.name, "ServiceName", s, { label = "${s} ${m}" }]]]...) },
    { title = "Database", metrics = [["AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", local.name], [".", "DatabaseConnections", ".", "."]] },
    ] : {
    type       = "metric", x = (i % 2) * 12, y = floor(i / 2) * 6, width = 12, height = 6
    properties = { title = w.title, region = var.region, period = 300, view = "timeSeries", metrics = w.metrics }
  }] })
}

resource "aws_budgets_budget" "monthly" {
  name         = local.name
  budget_type  = "COST"
  limit_unit   = "USD"
  limit_amount = tostring(var.monthly_budget_usd)
  time_unit    = "MONTHLY"
  dynamic "notification" {
    for_each = { half = [50, "ACTUAL"], most = [80, "ACTUAL"], all = [100, "ACTUAL"], ahead = [100, "FORECASTED"] }
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value[0]
      threshold_type             = "PERCENTAGE"
      notification_type          = notification.value[1]
      subscriber_email_addresses = [var.alert_email]
    }
  }
}
