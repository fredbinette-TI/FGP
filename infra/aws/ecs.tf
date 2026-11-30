# Fargate services (replaces Cloud Run). Tasks run in private subnets behind
# the ALB; only the ALB security group can reach them.

resource "aws_ecs_cluster" "main" {
  name = var.name_prefix

  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_cloudwatch_log_group" "service" {
  for_each          = local.services
  name              = "/ecs/${var.name_prefix}/${each.key}"
  retention_in_days = 30
}

locals {
  image = { for k, r in aws_ecr_repository.service : k => "${r.repository_url}:${var.image_tag}" }

  log_config = {
    for k in local.services : k => {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service[k].name
        awslogs-region        = var.region
        awslogs-stream-prefix = k
      }
    }
  }
}

# ---------------------------------------------------------------- collector --

resource "aws_ecs_task_definition" "collector" {
  family                   = "${var.name_prefix}-collector"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.collector_cpu
  memory                   = var.collector_memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.collector.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name         = "collector"
    image        = local.image["collector"]
    essential    = true
    portMappings = [{ containerPort = 8080, protocol = "tcp" }]
    environment = [
      { name = "PORT", value = "8080" },
      { name = "AWS_REGION", value = var.region },
      { name = "FGP_FIREHOSE_STREAM", value = aws_kinesis_firehose_delivery_stream.stream["events"].name },
      { name = "FGP_FIREHOSE_DEADLETTER_STREAM", value = aws_kinesis_firehose_delivery_stream.stream["deadletter"].name },
      { name = "FGP_CORS_ALLOWED_ORIGINS", value = join(",", var.cors_allowed_origins) },
    ]
    secrets = [
      { name = "FGP_PEPPER", valueFrom = aws_secretsmanager_secret.pepper.arn },
    ]
    logConfiguration = local.log_config["collector"]
  }])
}

resource "aws_ecs_service" "collector" {
  name            = "${var.name_prefix}-collector"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.collector.arn
  desired_count   = var.collector_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.service["collector"].arn
    container_name   = "collector"
    container_port   = 8080
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [aws_lb_listener.https]
}

# ---------------------------------------------------------------- dashboard --

resource "aws_ecs_task_definition" "dashboard_api" {
  count                    = var.enable_dashboard ? 1 : 0
  family                   = "${var.name_prefix}-dashboard-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.dashboard.arn

  container_definitions = jsonencode([{
    name         = "dashboard-api"
    image        = local.image["dashboard-api"]
    essential    = true
    portMappings = [{ containerPort = 8080, protocol = "tcp" }]
    environment = [
      { name = "PORT", value = "8080" },
      { name = "FGP_WAREHOUSE", value = "snowflake" },
      { name = "SNOWFLAKE_ACCOUNT", value = var.snowflake_account_identifier },
      { name = "SNOWFLAKE_USER", value = var.snowflake_dashboard_user },
      { name = "SNOWFLAKE_ROLE", value = var.snowflake_reader_role },
      { name = "SNOWFLAKE_WAREHOUSE", value = var.snowflake_dashboard_warehouse },
      { name = "SNOWFLAKE_DATABASE", value = var.snowflake_database },
      { name = "SNOWFLAKE_SCHEMA", value = var.snowflake_schema },
    ]
    secrets = [
      { name = "SNOWFLAKE_PRIVATE_KEY", valueFrom = aws_secretsmanager_secret.snowflake_dashboard_key.arn },
    ]
    logConfiguration = local.log_config["dashboard-api"]
  }])
}

resource "aws_ecs_service" "dashboard_api" {
  count           = var.enable_dashboard ? 1 : 0
  name            = "${var.name_prefix}-dashboard-api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.dashboard_api[0].arn
  desired_count   = 1
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.service["dashboard-api"].arn
    container_name   = "dashboard-api"
    container_port   = 8080
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [aws_lb_listener.https]
}

resource "aws_ecs_task_definition" "dashboard" {
  count                    = var.enable_dashboard ? 1 : 0
  family                   = "${var.name_prefix}-dashboard"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.dashboard.arn

  container_definitions = jsonencode([{
    name             = "dashboard"
    image            = local.image["dashboard"]
    essential        = true
    portMappings     = [{ containerPort = 8080, protocol = "tcp" }]
    environment      = [{ name = "PORT", value = "8080" }]
    logConfiguration = local.log_config["dashboard"]
  }])
}

resource "aws_ecs_service" "dashboard" {
  count           = var.enable_dashboard ? 1 : 0
  name            = "${var.name_prefix}-dashboard"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.dashboard[0].arn
  desired_count   = 1
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.service["dashboard"].arn
    container_name   = "dashboard"
    container_port   = 8080
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [aws_lb_listener.https]
}
