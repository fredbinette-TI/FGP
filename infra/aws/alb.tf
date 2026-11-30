# Public ALB (replaces the GCP global HTTPS LB). Host-based routing:
#   collector_domain            → collector (/e, /optout, /healthz)
#   dashboard_domain  /api/*    → dashboard-api   } both behind OIDC sign-in
#   dashboard_domain  /*        → dashboard SPA   } (replaces IAP)
# Same-origin /api keeps the SPA free of CORS, exactly as on GCP.

locals {
  enabled_services = {
    for k, hc in {
      collector       = "/healthz"
      "dashboard-api" = "/healthz"
      dashboard       = "/"
    } : k => hc if k == "collector" || var.enable_dashboard
  }
}

resource "aws_s3_bucket" "alb_logs" {
  bucket_prefix = "${var.name_prefix}-alb-logs-"
}

resource "aws_s3_bucket_public_access_block" "alb_logs" {
  bucket                  = aws_s3_bucket.alb_logs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id

  rule {
    id     = "expire"
    status = "Enabled"

    filter {}

    expiration {
      days = 30
    }
  }
}

data "aws_elb_service_account" "main" {}

data "aws_iam_policy_document" "alb_logs" {
  statement {
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.alb_logs.arn}/*"]
    principals {
      type        = "AWS"
      identifiers = [data.aws_elb_service_account.main.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id
  policy = data.aws_iam_policy_document.alb_logs.json
}

resource "aws_lb" "main" {
  name                       = "${var.name_prefix}-alb"
  load_balancer_type         = "application"
  internal                   = false
  security_groups            = [aws_security_group.alb.id]
  subnets                    = aws_subnet.public[*].id
  drop_invalid_header_fields = true
  enable_deletion_protection = false

  access_logs {
    bucket  = aws_s3_bucket.alb_logs.id
    enabled = true
  }

  depends_on = [aws_s3_bucket_policy.alb_logs]
}

resource "aws_lb_target_group" "service" {
  for_each    = local.enabled_services
  name        = "${var.name_prefix}-${each.key}"
  port        = 8080
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id

  # In-flight /e publishes get time to finish on scale-in / redeploy (the
  # collector drains on SIGTERM).
  deregistration_delay = 30

  health_check {
    path                = each.value
    matcher             = "200"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Not found"
      status_code  = "404"
    }
  }
}

resource "aws_lb_listener_rule" "collector" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10

  condition {
    host_header {
      values = [var.collector_domain]
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.service["collector"].arn
  }
}

locals {
  dashboard_rules = var.enable_dashboard ? {
    api = { priority = 20, paths = ["/api/*"], target = "dashboard-api" }
    spa = { priority = 30, paths = ["/*"], target = "dashboard" }
  } : {}
}

resource "aws_lb_listener_rule" "dashboard" {
  for_each     = local.dashboard_rules
  listener_arn = aws_lb_listener.https.arn
  priority     = each.value.priority

  condition {
    host_header {
      values = [var.dashboard_domain]
    }
  }

  condition {
    path_pattern {
      values = each.value.paths
    }
  }

  # Sign in first (replaces IAP), then forward.
  action {
    type = "authenticate-oidc"
    authenticate_oidc {
      issuer                     = try(var.dashboard_oidc.issuer, "")
      authorization_endpoint     = try(var.dashboard_oidc.authorization_endpoint, "")
      token_endpoint             = try(var.dashboard_oidc.token_endpoint, "")
      user_info_endpoint         = try(var.dashboard_oidc.user_info_endpoint, "")
      client_id                  = try(var.dashboard_oidc.client_id, "")
      client_secret              = data.aws_secretsmanager_secret_version.dashboard_oidc_client_secret[0].secret_string
      on_unauthenticated_request = "authenticate"
      session_timeout            = 28800
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.service[each.value.target].arn
  }

  lifecycle {
    precondition {
      condition     = var.dashboard_oidc != null && var.dashboard_domain != ""
      error_message = "enable_dashboard requires dashboard_domain and dashboard_oidc: the dashboard is never exposed without sign-in."
    }
  }
}
