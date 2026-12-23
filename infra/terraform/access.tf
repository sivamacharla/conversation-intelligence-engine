# Two roles per kind of task. The execution role starts it (image, log, secrets); the task role is what
# the code inside can do. Nothing has a long-lived key.

locals {
  assume_ecs = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
  # Which secrets each kind may read, and which image and log it uses.
  starts = {
    api     = { images = ["api"], logs = ["api"], secrets = concat([aws_secretsmanager_secret.service["app"].arn], aws_secretsmanager_secret.model_key[*].arn) }
    worker  = { images = ["worker"], logs = var.transcriber == null ? ["worker"] : ["worker", "transcriber"], secrets = concat([aws_secretsmanager_secret.service["app"].arn], aws_secretsmanager_secret.model_key[*].arn) }
    migrate = { images = ["migrate"], logs = ["migrate"], secrets = [aws_secretsmanager_secret.service["migrate"].arn] }
  }
  uploads = "${aws_s3_bucket.uploads.arn}/org/*"
  # A cross-region profile ("global.", "us.") is allowed together with the model behind it.
  bedrock = var.model.provider != "bedrock" ? [] : flatten([for id in local.models : [
    "arn:aws:bedrock:${var.region}:${local.account}:inference-profile/${id}",
    "arn:aws:bedrock:*::foundation-model/${replace(id, "/^(global|us|eu|jp|au)\\./", "")}",
  ]])
  may_call_models = length(local.bedrock) == 0 ? [] : [{ Sid = "ConfiguredModelsOnly", Effect = "Allow", Action = "bedrock:InvokeModel", Resource = local.bedrock }]
  may = {
    api = concat([
      { Sid = "StoreAndCancelUploads", Effect = "Allow", Action = ["s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"], Resource = local.uploads },
      { Sid = "SeeWhetherTheBucketIsThere", Effect = "Allow", Action = "s3:ListBucket", Resource = aws_s3_bucket.uploads.arn },
    ], local.may_call_models)
    worker = concat([
      { Sid = "ReadAndRemoveUploads", Effect = "Allow", Action = ["s3:GetObject", "s3:DeleteObject"], Resource = local.uploads },
      { Sid = "SweepLeftovers", Effect = "Allow", Action = "s3:ListBucket", Resource = aws_s3_bucket.uploads.arn },
    ], local.may_call_models)
  }
}

resource "aws_iam_role" "execution" {
  for_each           = local.starts
  name               = "${local.name}-${each.key}-start"
  assume_role_policy = local.assume_ecs
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.starts
  name     = "start"
  role     = aws_iam_role.execution[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "RegistryLogin", Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      { Sid = "PullItsImage", Effect = "Allow", Action = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"], Resource = [for i in each.value.images : aws_ecr_repository.this[i].arn] },
      { Sid = "WriteItsLog", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = [for l in each.value.logs : "${aws_cloudwatch_log_group.this[l].arn}:*"] },
      { Sid = "ReadItsSecrets", Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = each.value.secrets },
    ]
  })
}

resource "aws_iam_role" "task" {
  for_each           = local.starts
  name               = "${local.name}-${each.key}"
  assume_role_policy = local.assume_ecs
}

# The migration task has no policy: it talks to the database and to nothing else.
resource "aws_iam_role_policy" "task" {
  for_each = local.may
  name     = "run"
  role     = aws_iam_role.task[each.key].id
  policy   = jsonencode({ Version = "2012-10-17", Statement = each.value })
}

# --- The deploy workflow (GitHub Actions, through OIDC) ---------------------------------------------

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.github != null && try(var.github.create_provider, false) ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

resource "aws_iam_role" "deploy" {
  count                = var.github == null ? 0 : 1
  name                 = "${local.name}-deploy"
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = "arn:aws:iam::${local.account}:oidc-provider/token.actions.githubusercontent.com" }
      Action    = "sts:AssumeRoleWithWebIdentity"
      # Only jobs in this environment of this repository, and that environment waits for a person.
      Condition = { StringEquals = {
        "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
        "token.actions.githubusercontent.com:sub" = "repo:${var.github.repository}:environment:${var.github.environment}"
      } }
    }]
  })
}

resource "aws_iam_role_policy" "deploy" {
  count = var.github == null ? 0 : 1
  name  = "deploy"
  role  = aws_iam_role.deploy[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "RegistryLogin", Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      { Sid = "PushImages", Effect = "Allow", Action = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload", "ecr:DescribeImages", "ecr:GetDownloadUrlForLayer", "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart"], Resource = [for r in aws_ecr_repository.this : r.arn] },
      # These two do not support narrower resources.
      { Sid = "NewVersionsOfTasks", Effect = "Allow", Action = ["ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition"], Resource = "*" },
      { Sid = "UpdateServices", Effect = "Allow", Action = ["ecs:DescribeServices", "ecs:UpdateService"], Resource = "arn:aws:ecs:${var.region}:${local.account}:service/${local.name}/*" },
      { Sid = "RunTheMigration", Effect = "Allow", Action = "ecs:RunTask", Resource = "arn:aws:ecs:${var.region}:${local.account}:task-definition/${local.name}-migrate:*", Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.main.arn } } },
      { Sid = "WatchTheMigration", Effect = "Allow", Action = "ecs:DescribeTasks", Resource = "arn:aws:ecs:${var.region}:${local.account}:task/${local.name}/*" },
      { Sid = "HandTheTasksTheirRoles", Effect = "Allow", Action = "iam:PassRole", Resource = concat([for r in aws_iam_role.execution : r.arn], [for r in aws_iam_role.task : r.arn]), Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } } },
      { Sid = "ReadTheMigrationLog", Effect = "Allow", Action = "logs:GetLogEvents", Resource = "${aws_cloudwatch_log_group.this["migrate"].arn}:*" },
      { Sid = "PublishTheWebApp", Effect = "Allow", Action = ["s3:PutObject", "s3:DeleteObject", "s3:GetObject"], Resource = "${aws_s3_bucket.web.arn}/*" },
      { Sid = "ListTheWebApp", Effect = "Allow", Action = "s3:ListBucket", Resource = aws_s3_bucket.web.arn },
      { Sid = "RefreshTheSite", Effect = "Allow", Action = "cloudfront:CreateInvalidation", Resource = aws_cloudfront_distribution.site.arn },
    ]
  })
}
