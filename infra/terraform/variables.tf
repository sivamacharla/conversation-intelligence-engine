variable "environment" {
  description = "Name of this installation, for example portfolio or production. Part of every resource name."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.environment))
    error_message = "Use 3 to 20 lower-case letters, digits and hyphens."
  }
}

variable "region" {
  description = "AWS region. Another region also needs its database certificate in infra/aws/certs."
  type        = string
  default     = "us-east-1"
}

variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "high_availability" {
  description = "A standby database, a Redis replica and a NAT gateway per zone. About doubles the fixed cost."
  type        = bool
  default     = false
}

variable "private_tasks" {
  description = "Run the containers in private subnets behind NAT gateways. Without it they have public addresses for outgoing traffic, and still accept no connection from outside."
  type        = bool
  default     = false
}

variable "image_tag" {
  description = "Tag of the images a new task definition starts from: the commit that is running, or the first one to deploy."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-f]{7,40}$", var.image_tag))
    error_message = "Images are tagged with the commit they were built from."
  }
}

variable "api" {
  type = object({ cpu = number, memory = number, min = number, max = number })
}

variable "worker" {
  type = object({ cpu = number, memory = number, min = number, max = number, concurrency = number })
}

variable "transcriber" {
  description = "A separate service for recordings. Without it the worker transcribes them too."
  type        = object({ cpu = number, memory = number, count = number })
  default     = null
}

variable "database" {
  type = object({ instance_class = string, storage_gb = number, max_storage_gb = number, backup_days = number, max_connections = number })
}

variable "redis_node_type" {
  type = string
}

variable "protect_data" {
  description = "Refuse to delete the database, keep a last snapshot, and keep secrets recoverable for 30 days. Turn it off only for an installation that is meant to be torn down."
  type        = bool
  default     = true
}

variable "upload_expiry_days" {
  description = "Uploads are removed as soon as they are processed. Whatever is still there after this many days is deleted by S3."
  type        = number
  default     = 7
}

variable "log_retention_days" {
  type    = number
  default = 30
}

variable "domain" {
  description = "Your own name for the site and the Route 53 zone it is in. Without it the site has a cloudfront.net name."
  type        = object({ name = string, zone_id = string })
  default     = null
}

variable "web_firewall" {
  description = "AWS WAF in front of the site: known bad requests and a request rate limit."
  type        = bool
  default     = false
}

variable "model" {
  description = "Language model. The default is the built-in mock, which calls nothing and costs nothing."
  type = object({
    provider = string
    model_id = optional(string, "")
    # Models of LLM_ROUTES and LLM_FALLBACKS, which need permission as well.
    other_model_ids = optional(list(string), [])
    prices          = optional(map(object({ inputPerMTok = number, outputPerMTok = number })), {})
    routes          = optional(map(string), {})
    fallbacks       = optional(map(string), {})
    # LLM_MODEL_SETTINGS as JSON.
    settings_json   = optional(string, "")
    daily_alarm_usd = optional(number, 5)
  })
  default = { provider = "mock" }
  validation {
    condition     = contains(["mock", "openai", "bedrock"], var.model.provider)
    error_message = "provider is mock, openai or bedrock."
  }
  validation {
    condition     = var.model.provider == "mock" || (var.model.model_id != "" && length(setsubtract(concat([var.model.model_id], var.model.other_model_ids), keys(var.model.prices))) == 0)
    error_message = "A paid provider needs a model_id, and a price for every model, or no cost limit could be enforced."
  }
}

variable "alert_email" {
  description = "Receives alarms and budget warnings. AWS asks this address to confirm."
  type        = string
  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.alert_email))
    error_message = "An e-mail address is needed: an alarm nobody receives is none."
  }
}

variable "monthly_budget_usd" {
  description = "AWS warns at 50%, 80% and 100% of this, and when the forecast passes it. It does not stop anything."
  type        = number
}

variable "github" {
  description = "The repository whose deploy workflow may push images and update the services, through OIDC. No access key exists."
  type        = object({ repository = string, environment = string, create_provider = bool })
  default     = null
  validation {
    condition     = var.github == null || can(regex("^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$", var.github.repository))
    error_message = "repository is owner/name."
  }
}
