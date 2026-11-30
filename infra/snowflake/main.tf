# Snowflake account objects for FGP. Strictly additive and isolated: one
# dedicated database, FGP_-prefixed warehouses/roles/users, and grants that only
# reference those objects. Tables, views and tasks are created by the SQL in
# warehouse/snowflake/ (see README), and pick up the FUTURE grants below.

locals {
  schema_fqn = "\"${snowflake_database.fgp.name}\".\"${snowflake_schema.raw.name}\""
}

# ------------------------------------------------------------- containers ---

resource "snowflake_database" "fgp" {
  provider = snowflake.sysadmin
  name     = var.database
  comment  = "FGP (TI Fingerprint) pixel warehouse. Managed by infra/snowflake."
}

resource "snowflake_schema" "raw" {
  provider = snowflake.sysadmin
  database = snowflake_database.fgp.name
  name     = var.schema
  comment  = "FGP landing tables, identity views and rollups."
}

resource "snowflake_warehouse" "dashboard" {
  provider                     = snowflake.sysadmin
  name                         = "FGP_DASHBOARD_WH"
  warehouse_size               = "XSMALL"
  auto_suspend                 = 60
  auto_resume                  = "true"
  initially_suspended          = true
  statement_timeout_in_seconds = var.dashboard_statement_timeout_seconds
  resource_monitor             = var.resource_monitor_name != "" ? var.resource_monitor_name : null
  comment                      = "FGP dashboard-api reads. The dashboard cost cap."
}

resource "snowflake_warehouse" "rollup" {
  provider                     = snowflake.sysadmin
  name                         = "FGP_ROLLUP_WH"
  warehouse_size               = "XSMALL"
  auto_suspend                 = 60
  auto_resume                  = "true"
  initially_suspended          = true
  statement_timeout_in_seconds = 3600
  resource_monitor             = var.resource_monitor_name != "" ? var.resource_monitor_name : null
  comment                      = "FGP rollup + retention tasks."
}

# ------------------------------------------------------------------ roles ---

resource "snowflake_account_role" "role" {
  provider = snowflake.security
  for_each = {
    FGP_LOADER = "Amazon Data Firehose: INSERT into the FGP landing tables."
    FGP_READER = "dashboard-api: SELECT only."
    FGP_ROLLUP = "Rollup + retention tasks."
  }
  name    = each.key
  comment = each.value
}

resource "snowflake_grant_account_role" "to_parent" {
  provider         = snowflake.security
  for_each         = var.parent_role != "" ? snowflake_account_role.role : {}
  role_name        = each.value.name
  parent_role_name = var.parent_role
}

# ------------------------------------------------------- service users ---

resource "snowflake_service_user" "firehose" {
  provider       = snowflake.security
  name           = "FGP_FIREHOSE"
  default_role   = snowflake_account_role.role["FGP_LOADER"].name
  rsa_public_key = var.loader_public_key
  comment        = "Amazon Data Firehose loader for FGP (key-pair only)."
}

resource "snowflake_service_user" "dashboard" {
  provider          = snowflake.security
  name              = "FGP_DASHBOARD"
  default_role      = snowflake_account_role.role["FGP_READER"].name
  default_warehouse = snowflake_warehouse.dashboard.name
  rsa_public_key    = var.dashboard_public_key
  comment           = "FGP dashboard-api reader (key-pair only)."
}

resource "snowflake_grant_account_role" "firehose_loader" {
  provider  = snowflake.security
  role_name = snowflake_account_role.role["FGP_LOADER"].name
  user_name = snowflake_service_user.firehose.name
}

resource "snowflake_grant_account_role" "dashboard_reader" {
  provider  = snowflake.security
  role_name = snowflake_account_role.role["FGP_READER"].name
  user_name = snowflake_service_user.dashboard.name
}

# ----------------------------------------------- database/schema usage ---

resource "snowflake_grant_privileges_to_account_role" "database_usage" {
  provider          = snowflake.security
  for_each          = snowflake_account_role.role
  account_role_name = each.value.name
  privileges        = ["USAGE"]

  on_account_object {
    object_type = "DATABASE"
    object_name = snowflake_database.fgp.name
  }
}

resource "snowflake_grant_privileges_to_account_role" "schema_usage" {
  provider          = snowflake.security
  for_each          = snowflake_account_role.role
  account_role_name = each.value.name
  privileges        = ["USAGE"]

  on_schema {
    schema_name = local.schema_fqn
  }
}

resource "snowflake_grant_privileges_to_account_role" "warehouse_usage" {
  provider = snowflake.security
  for_each = {
    FGP_READER = snowflake_warehouse.dashboard.name
    FGP_ROLLUP = snowflake_warehouse.rollup.name
  }
  account_role_name = snowflake_account_role.role[each.key].name
  privileges        = ["USAGE"]

  on_account_object {
    object_type = "WAREHOUSE"
    object_name = each.value
  }
}

# ------------------------------------------- object grants (future) ---
# Future grants apply to the tables/views the warehouse/snowflake SQL creates
# later in this schema only.

resource "snowflake_grant_privileges_to_account_role" "loader_tables" {
  provider          = snowflake.security
  account_role_name = snowflake_account_role.role["FGP_LOADER"].name
  privileges        = ["INSERT", "SELECT"]

  on_schema_object {
    future {
      object_type_plural = "TABLES"
      in_schema          = local.schema_fqn
    }
  }
}

resource "snowflake_grant_privileges_to_account_role" "reader_tables" {
  provider          = snowflake.security
  account_role_name = snowflake_account_role.role["FGP_READER"].name
  privileges        = ["SELECT"]

  on_schema_object {
    future {
      object_type_plural = "TABLES"
      in_schema          = local.schema_fqn
    }
  }
}

resource "snowflake_grant_privileges_to_account_role" "reader_views" {
  provider          = snowflake.security
  account_role_name = snowflake_account_role.role["FGP_READER"].name
  privileges        = ["SELECT"]

  on_schema_object {
    future {
      object_type_plural = "VIEWS"
      in_schema          = local.schema_fqn
    }
  }
}

resource "snowflake_grant_privileges_to_account_role" "rollup_tables" {
  provider          = snowflake.security
  account_role_name = snowflake_account_role.role["FGP_ROLLUP"].name
  privileges        = ["SELECT", "INSERT", "DELETE", "TRUNCATE"]

  on_schema_object {
    future {
      object_type_plural = "TABLES"
      in_schema          = local.schema_fqn
    }
  }
}

resource "snowflake_grant_privileges_to_account_role" "rollup_views" {
  provider          = snowflake.security
  account_role_name = snowflake_account_role.role["FGP_ROLLUP"].name
  privileges        = ["SELECT"]

  on_schema_object {
    future {
      object_type_plural = "VIEWS"
      in_schema          = local.schema_fqn
    }
  }
}

resource "snowflake_grant_privileges_to_account_role" "rollup_create_task" {
  provider          = snowflake.security
  account_role_name = snowflake_account_role.role["FGP_ROLLUP"].name
  privileges        = ["CREATE TASK"]

  on_schema {
    schema_name = local.schema_fqn
  }
}

# EXECUTE TASK is an account-level privilege, but granting it to FGP_ROLLUP only
# lets that role run its own tasks; it gives no access to anything else.
resource "snowflake_grant_privileges_to_account_role" "rollup_execute_task" {
  provider          = snowflake.security
  account_role_name = snowflake_account_role.role["FGP_ROLLUP"].name
  privileges        = ["EXECUTE TASK"]
  on_account        = true
}
