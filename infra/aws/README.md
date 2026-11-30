# FGP on AWS (Terraform)

Self-contained root for the AWS migration target. Everything is `fgp`-prefixed
in its own VPC, so it shares nothing with other workloads in the account. The
GCP root (`infra/terraform`) is untouched.

| File | What (GCP equivalent) |
|---|---|
| `network.tf` | Dedicated VPC, public/private subnets, NAT, security groups |
| `ecr.tf` | Image repositories (Artifact Registry) |
| `ecs.tf` | Fargate cluster + collector, dashboard-api, dashboard services (Cloud Run) |
| `alb.tf` | HTTPS ALB, host routing, OIDC sign-in for the dashboard (LB + IAP) |
| `waf.tf` | Per-IP rate limit (Cloud Armor) |
| `firehose.tf` | Firehose → Snowflake, S3 bucket for failed records (Pub/Sub + DLQ) |
| `secrets.tf` | KMS + Secrets Manager (Secret Manager) — created empty |
| `iam.tf`, `github.tf` | Least-privilege roles, GitHub OIDC deploy role (WIF) |

## First apply (once, by an admin)

```bash
# 1. State bucket (any private, versioned, encrypted bucket).
terraform -chdir=infra/aws init \
  -backend-config="bucket=<state-bucket>" -backend-config="key=fgp/aws.tfstate" \
  -backend-config="region=us-east-2"

# 2. Apply with the required variables (see terraform.tfvars.example).
terraform -chdir=infra/aws apply

# 3. Populate the secrets (values never go through Terraform or git).
aws secretsmanager put-secret-value --secret-id fgp/pepper --secret-string "<random 32+ bytes>"
aws secretsmanager put-secret-value --secret-id fgp/snowflake-loader \
  --secret-string '{"user":"FGP_FIREHOSE","private_key":"<PEM body, no header/footer>"}'
aws secretsmanager put-secret-value --secret-id fgp/snowflake-dashboard-key --secret-string "$(cat dashboard_key.p8)"

# 4. Point collector_domain DNS at output alb_dns_name.
# 5. Set the GitHub Actions variables listed in .github/workflows/deploy-aws.yml;
#    from then on every push to main deploys.
```

Services fail their health checks until images exist and secrets are set; the
deploy workflow builds and pushes the images.

## Before production

- Scope down the deploy role (`github.tf` uses `PowerUserAccess` + FGP-only IAM).
- One NAT gateway is used to save cost; add one per AZ for HA.
- If Snowflake has a network policy, allow Firehose and the NAT gateway's IP.
