output "alb_dns_name" {
  description = "Point collector_domain (and dashboard_domain) DNS at this (CNAME/alias)."
  value       = aws_lb.main.dns_name
}

output "ecr_repositories" {
  value = { for k, r in aws_ecr_repository.service : k => r.repository_url }
}

output "ecs_cluster" {
  value = aws_ecs_cluster.main.name
}

output "firehose_streams" {
  value = { for k, s in aws_kinesis_firehose_delivery_stream.stream : k => s.name }
}

output "firehose_errors_bucket" {
  value = aws_s3_bucket.firehose_errors.bucket
}

output "github_deploy_role_arn" {
  description = "Set as the AWS_DEPLOY_ROLE_ARN GitHub Actions variable."
  value       = aws_iam_role.github_deploy.arn
}

output "secrets_to_populate" {
  description = "Secrets Manager secrets that must be given values before services start."
  value = compact([
    aws_secretsmanager_secret.pepper.name,
    aws_secretsmanager_secret.snowflake_loader.name,
    aws_secretsmanager_secret.snowflake_dashboard_key.name,
    var.enable_dashboard ? aws_secretsmanager_secret.dashboard_oidc_client_secret[0].name : "",
  ])
}
