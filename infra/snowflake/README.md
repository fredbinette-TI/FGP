# FGP on Snowflake — account objects (Terraform)

Creates only FGP's own objects; it never reads, alters or drops anything else:

- database `FGP`, schema `FGP_RAW`
- warehouses `FGP_DASHBOARD_WH`, `FGP_ROLLUP_WH` (XSMALL, auto-suspend 60s)
- roles `FGP_LOADER`, `FGP_READER`, `FGP_ROLLUP`
- key-pair service users `FGP_FIREHOSE`, `FGP_DASHBOARD`
- grants that reference only the objects above (future grants scoped to `FGP.FGP_RAW`)

Applied by a Snowflake admin (needs a role able to create databases/warehouses
and one able to create roles/users — `SYSADMIN` / `SECURITYADMIN` by default).
It is not run by CI, so no Snowflake admin credentials live in GitHub.

```bash
# Key pairs for the two service users (private keys go to AWS Secrets Manager).
openssl genrsa 2048 | openssl pkcs8 -topk8 -inform PEM -out loader_key.p8 -nocrypt
openssl rsa -in loader_key.p8 -pubout -out loader_key.pub
# (repeat for dashboard_key)

export SNOWFLAKE_ORGANIZATION_NAME=CARSALESLTD SNOWFLAKE_ACCOUNT_NAME=TRADERINTERACTIVE
export SNOWFLAKE_USER=<you> SNOWFLAKE_AUTHENTICATOR=EXTERNALBROWSER
terraform -chdir=infra/snowflake init
terraform -chdir=infra/snowflake apply \
  -var "loader_public_key=$(grep -v -- ----- loader_key.pub | tr -d '\n')" \
  -var "dashboard_public_key=$(grep -v -- ----- dashboard_key.pub | tr -d '\n')"
```

Then create the tables, views and tasks with `warehouse/snowflake/` (run order in
its README). A resource monitor needs `ACCOUNTADMIN`; create one separately and
pass `resource_monitor_name` to cap credits.
