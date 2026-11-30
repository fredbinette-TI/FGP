# Amazon Data Firehose → Snowflake (Snowpipe Streaming). Replaces the Pub/Sub
# topic + BigQuery subscription (events) and the DLQ topic (dead letters).
# Records Firehose cannot deliver are written to the S3 error bucket.

locals {
  firehose_streams = {
    events = {
      name  = "${var.name_prefix}-pixel-events"
      table = "RAW_PIXEL_EVENTS"
    }
    deadletter = {
      name  = "${var.name_prefix}-pixel-events-deadletter"
      table = "DEAD_LETTER_EVENTS"
    }
  }
}

resource "aws_s3_bucket" "firehose_errors" {
  bucket_prefix = "${var.name_prefix}-firehose-errors-"
  force_destroy = false
}

resource "aws_s3_bucket_public_access_block" "firehose_errors" {
  bucket                  = aws_s3_bucket.firehose_errors.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "firehose_errors" {
  bucket = aws_s3_bucket.firehose_errors.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.secrets.arn
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "firehose_errors" {
  bucket = aws_s3_bucket.firehose_errors.id

  rule {
    id     = "expire-failed-records"
    status = "Enabled"

    filter {}

    expiration {
      days = var.failed_records_retention_days
    }
  }
}

resource "aws_cloudwatch_log_group" "firehose" {
  name              = "/aws/kinesisfirehose/${var.name_prefix}"
  retention_in_days = 30
}

resource "aws_cloudwatch_log_stream" "firehose" {
  for_each       = local.firehose_streams
  name           = each.key
  log_group_name = aws_cloudwatch_log_group.firehose.name
}

resource "aws_kinesis_firehose_delivery_stream" "stream" {
  for_each    = local.firehose_streams
  name        = each.value.name
  destination = "snowflake"

  server_side_encryption {
    enabled  = true
    key_type = "AWS_OWNED_CMK"
  }

  snowflake_configuration {
    account_url         = var.snowflake_account_url
    database            = var.snowflake_database
    schema              = var.snowflake_schema
    table               = each.value.table
    role_arn            = aws_iam_role.firehose.arn
    data_loading_option = "JSON_MAPPING"
    s3_backup_mode      = "FailedDataOnly"
    buffering_interval  = var.firehose_buffering_interval_seconds

    snowflake_role_configuration {
      enabled        = true
      snowflake_role = var.snowflake_loader_role
    }

    secrets_manager_configuration {
      enabled    = true
      secret_arn = aws_secretsmanager_secret.snowflake_loader.arn
      role_arn   = aws_iam_role.firehose.arn
    }

    cloudwatch_logging_options {
      enabled         = true
      log_group_name  = aws_cloudwatch_log_group.firehose.name
      log_stream_name = aws_cloudwatch_log_stream.firehose[each.key].name
    }

    s3_configuration {
      role_arn            = aws_iam_role.firehose.arn
      bucket_arn          = aws_s3_bucket.firehose_errors.arn
      prefix              = "${each.key}/"
      error_output_prefix = "${each.key}-errors/!{firehose:error-output-type}/"
      compression_format  = "GZIP"
    }
  }
}
