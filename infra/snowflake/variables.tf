variable "sysadmin_role" {
  type        = string
  description = "Role that creates (and owns) the FGP database, schema and warehouses."
  default     = "SYSADMIN"
}

variable "security_role" {
  type        = string
  description = "Role that creates the FGP roles and service users and grants privileges."
  default     = "SECURITYADMIN"
}

variable "database" {
  type        = string
  description = "Dedicated FGP database. Everything this root creates lives in it or is FGP_-prefixed; nothing else in the account is touched."
  default     = "FGP"
}

variable "schema" {
  type    = string
  default = "FGP_RAW"
}

variable "loader_public_key" {
  type        = string
  description = "RSA public key (PEM body, no header/footer) for FGP_FIREHOSE. Its private key goes into the AWS <prefix>/snowflake-loader secret."
}

variable "dashboard_public_key" {
  type        = string
  description = "RSA public key (PEM body, no header/footer) for FGP_DASHBOARD. Its private key goes into the AWS <prefix>/snowflake-dashboard-key secret."
}

variable "dashboard_statement_timeout_seconds" {
  type        = number
  description = "Hard per-statement ceiling on the dashboard warehouse (runaway-query guard)."
  default     = 120
}

variable "resource_monitor_name" {
  type        = string
  description = "Optional EXISTING resource monitor to attach both FGP warehouses to (creating one needs ACCOUNTADMIN; see README). Empty => none."
  default     = ""
}

variable "parent_role" {
  type        = string
  description = "Optional existing role to grant the FGP roles to (e.g. SYSADMIN, so admins can manage FGP objects). Empty => FGP roles stand alone."
  default     = ""
}
