# Secrets are created EMPTY here and their values set out-of-band
# (`aws secretsmanager put-secret-value`), so no secret ever lands in Terraform
# state or in git. See README.md for the exact commands.

resource "aws_kms_key" "secrets" {
  description             = "${var.name_prefix} secrets + Firehose error bucket"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}

resource "aws_kms_alias" "secrets" {
  name          = "alias/${var.name_prefix}"
  target_key_id = aws_kms_key.secrets.key_id
}

# Collector HMAC pepper (FGP_PEPPER) — the collector refuses to boot without it.
resource "aws_secretsmanager_secret" "pepper" {
  name       = "${var.name_prefix}/pepper"
  kms_key_id = aws_kms_key.secrets.arn
}

# Firehose → Snowflake credentials, JSON: {"user": "FGP_FIREHOSE", "private_key": "<PEM body>"}.
resource "aws_secretsmanager_secret" "snowflake_loader" {
  name       = "${var.name_prefix}/snowflake-loader"
  kms_key_id = aws_kms_key.secrets.arn
}

# dashboard-api → Snowflake private key (PEM), injected as SNOWFLAKE_PRIVATE_KEY.
resource "aws_secretsmanager_secret" "snowflake_dashboard_key" {
  name       = "${var.name_prefix}/snowflake-dashboard-key"
  kms_key_id = aws_kms_key.secrets.arn
}

# OIDC client secret for the ALB sign-in in front of the dashboard.
resource "aws_secretsmanager_secret" "dashboard_oidc_client_secret" {
  count      = var.enable_dashboard ? 1 : 0
  name       = "${var.name_prefix}/dashboard-oidc-client-secret"
  kms_key_id = aws_kms_key.secrets.arn
}

# The ALB needs the OIDC client secret as a plain value at apply time, so it is
# read from the secret (set beforehand); it is stored in state, so the state
# bucket must stay private and encrypted.
data "aws_secretsmanager_secret_version" "dashboard_oidc_client_secret" {
  count     = var.enable_dashboard ? 1 : 0
  secret_id = aws_secretsmanager_secret.dashboard_oidc_client_secret[0].id
}
