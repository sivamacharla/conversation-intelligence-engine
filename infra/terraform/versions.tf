terraform {
  # Write-only arguments, which keep passwords out of the state, need 1.11.
  required_version = ">= 1.11"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
  }
  # Filled in at `terraform init -backend-config=envs/<name>.backend.hcl` (see README.md).
  backend "s3" {}
}

provider "aws" {
  region = var.region
  default_tags {
    tags = {
      Project     = "conversation-intelligence-engine"
      Environment = var.environment
      ManagedBy   = "terraform"
    }
  }
}
