variable "region" {
  type        = string
  description = "AWS region for every FGP resource."
  default     = "us-east-2"
}

variable "name_prefix" {
  type        = string
  description = "Prefix for every resource name, so FGP stays isolated from anything else in the account."
  default     = "fgp"
}

variable "image_tag" {
  type        = string
  description = "Container image tag (the git SHA) deployed for all three services."
  default     = "latest"
}

# ---------------------------------------------------------------- network ----

variable "vpc_cidr" {
  type        = string
  description = "CIDR for the dedicated FGP VPC."
  default     = "10.60.0.0/16"
}

variable "az_count" {
  type        = number
  description = "Availability zones to spread subnets across (ALB needs >= 2)."
  default     = 2

  validation {
    condition     = var.az_count >= 2 && var.az_count <= 4
    error_message = "az_count must be between 2 and 4."
  }
}

# ------------------------------------------------------------------- edge ----

variable "collector_domain" {
  type        = string
  description = "Hostname the pixel collector is served on (e.g. px.example.com). DNS is managed outside this module: point it at the ALB."
}

variable "certificate_arn" {
  type        = string
  description = "ACM certificate ARN (in var.region) covering collector_domain (and dashboard_domain when the dashboard is enabled)."
}

variable "cors_allowed_origins" {
  type        = list(string)
  description = "FGP_CORS_ALLOWED_ORIGINS for the collector. Empty => reflect any origin (the documented default)."
  default     = []
}

variable "waf_rate_limit_per_5min" {
  type        = number
  description = "Per-source-IP request ceiling per 5 minutes before WAF blocks (the Cloud Armor rate_based_ban analog)."
  default     = 2000
}

# ------------------------------------------------------------- collector ----

variable "collector_desired_count" {
  type    = number
  default = 2
}

variable "collector_cpu" {
  type    = number
  default = 256
}

variable "collector_memory" {
  type    = number
  default = 512
}

# ------------------------------------------------------------- dashboard ----

variable "enable_dashboard" {
  type        = bool
  description = "Deploy the dashboard SPA + dashboard-api behind the ALB. Requires the OIDC settings below: the dashboard is never exposed without sign-in."
  default     = false
}

variable "dashboard_domain" {
  type        = string
  description = "Hostname for the dashboard (SPA at /*, API at /api/*)."
  default     = ""
}

variable "dashboard_oidc" {
  type = object({
    issuer                 = string
    authorization_endpoint = string
    token_endpoint         = string
    user_info_endpoint     = string
    client_id              = string
  })
  description = "OIDC identity provider (e.g. TI's Okta/Entra app) the ALB uses to sign users in before the dashboard. The client secret is read from the <prefix>/dashboard-oidc-client-secret Secrets Manager secret."
  default     = null
}

# ------------------------------------------------------------- snowflake ----

variable "snowflake_account_url" {
  type        = string
  description = "Snowflake account URL Firehose loads into, e.g. https://<org>-<account>.snowflakecomputing.com."
}

variable "snowflake_account_identifier" {
  type        = string
  description = "Snowflake account identifier for the dashboard-api driver, e.g. <org>-<account>."
}

variable "snowflake_database" {
  type    = string
  default = "FGP"
}

variable "snowflake_schema" {
  type    = string
  default = "FGP_RAW"
}

variable "snowflake_loader_role" {
  type    = string
  default = "FGP_LOADER"
}

variable "snowflake_dashboard_user" {
  type    = string
  default = "FGP_DASHBOARD"
}

variable "snowflake_reader_role" {
  type    = string
  default = "FGP_READER"
}

variable "snowflake_dashboard_warehouse" {
  type    = string
  default = "FGP_DASHBOARD_WH"
}

variable "firehose_buffering_interval_seconds" {
  type        = number
  description = "Max seconds Firehose buffers before flushing to Snowflake (lower = fresher Realtime page)."
  default     = 0
}

variable "failed_records_retention_days" {
  type        = number
  description = "Days to keep records Firehose could not deliver (the S3 error bucket; the Pub/Sub DLQ analog)."
  default     = 30
}

# ---------------------------------------------------------------- github ----

variable "github_repository" {
  type        = string
  description = "owner/repo allowed to deploy via GitHub OIDC."
  default     = "fredbinette-TI/FGP"
}

variable "github_oidc_provider_arn" {
  type        = string
  description = "ARN of an existing token.actions.githubusercontent.com OIDC provider in the account. Empty => this module creates one (an account can only have one)."
  default     = ""
}

variable "terraform_state_bucket" {
  type        = string
  description = "S3 bucket holding this module's state; the deploy role is granted access to it."
}
