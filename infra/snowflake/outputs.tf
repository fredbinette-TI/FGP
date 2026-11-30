output "database" {
  value = snowflake_database.fgp.name
}

output "schema" {
  value = snowflake_schema.raw.name
}

output "roles" {
  value = [for r in snowflake_account_role.role : r.name]
}

output "service_users" {
  value = [snowflake_service_user.firehose.name, snowflake_service_user.dashboard.name]
}

output "warehouses" {
  value = [snowflake_warehouse.dashboard.name, snowflake_warehouse.rollup.name]
}
