terraform {
  required_version = ">= 1.6.0"

  required_providers {
    snowflake = {
      source  = "snowflakedb/snowflake"
      version = "~> 1.0"
    }
  }

  # Local state by default (this root is applied by a Snowflake admin, not CI).
  # To share state, add an S3 backend and pass -backend-config at init.
}

# Two connections with different roles, following Snowflake's role split:
#   sysadmin  — creates the database, schema and warehouses (owned by SYSADMIN);
#   security  — creates FGP roles + service users and grants privileges.
# Credentials come from the environment (never from files in git):
#   SNOWFLAKE_ORGANIZATION_NAME, SNOWFLAKE_ACCOUNT_NAME, SNOWFLAKE_USER,
#   SNOWFLAKE_AUTHENTICATOR=SNOWFLAKE_JWT, SNOWFLAKE_PRIVATE_KEY (or
#   SNOWFLAKE_PRIVATE_KEY_PATH) — or EXTERNALBROWSER for an interactive admin.
provider "snowflake" {
  alias = "sysadmin"
  role  = var.sysadmin_role
}

provider "snowflake" {
  alias = "security"
  role  = var.security_role
}
