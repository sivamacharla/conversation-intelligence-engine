# Passwords that exist in Secrets Manager and nowhere else. `ephemeral` values and `_wo` arguments live
# only while Terraform runs, so neither the state nor a plan contains them.

terraform {
  required_providers {
    aws    = { source = "hashicorp/aws" }
    random = { source = "hashicorp/random" }
  }
}

variable "name" {
  type = string
}

variable "users" {
  type = set(string)
}

variable "password_version" {
  description = "Raise it to make new passwords."
  type        = number
}

variable "recovery_days" {
  type = number
}

ephemeral "random_password" "this" {
  for_each = var.users
  length   = 40
  special  = false
}

resource "aws_secretsmanager_secret" "this" {
  name                    = var.name
  description             = "Generated passwords: ${join(", ", sort(var.users))}"
  recovery_window_in_days = var.recovery_days
}

resource "aws_secretsmanager_secret_version" "this" {
  secret_id                = aws_secretsmanager_secret.this.id
  secret_string_wo         = jsonencode({ for k, p in ephemeral.random_password.this : k => p.result })
  secret_string_wo_version = var.password_version
}

# Read back, and not taken from the generator: it makes new values on every run, and only those that
# were stored are the passwords. An interrupted run can therefore be repeated.
ephemeral "aws_secretsmanager_secret_version" "stored" {
  secret_id  = aws_secretsmanager_secret.this.id
  depends_on = [aws_secretsmanager_secret_version.this]
}

output "values" {
  value     = jsondecode(ephemeral.aws_secretsmanager_secret_version.stored.secret_string)
  ephemeral = true
}
