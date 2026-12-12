# ECS on Fargate（没有要打补丁的主机）。两个常驻的服务：
#   web     node src/server.js，在 ALB 后面，JOBS_IN_WEB=0（不当 pg-boss 的工作者）
#   worker  node src/jobs.js，常驻的 pg-boss 工作者，没有 HTTP
# 一次性的任务定义（aws ecs run-task 起，跑完就停）：db-bootstrap（建账号和库，第一次）、db-migrate（每次发布先跑）、
#   loadtest（只在压测环境：灌合成数据、看语句、发压，deploy/aws/loadtest.sh）。
# 容器的加固和 compose.yaml 对应：非 root（uid 1000，镜像里的 node 用户）、根目录只读、/tmp 是任务自己的临时卷（Fargate 没有 tmpfs）、
# 去掉全部 Linux capabilities、不是特权容器、有 init 进程（相当于 init: true）。Fargate 不支持 no-new-privileges 这一项
# （已确认：ECS API 的 dockerSecurityOptions 写明 Fargate 上不能用），进程本来就不是 root、没有 capabilities。stopTimeout 比 SHUTDOWN_TIMEOUT_MS 多 10 秒（相当于 stop_grace_period）。

# ==== 日志：CloudWatch Logs，保留 log_retention_days（默认 60 天，见 variables.tf），KMS 加密 ====
resource "aws_cloudwatch_log_group" "ecs" {
  #checkov:skip=CKV_AWS_338:隐私政策第 2 条：请求日志最多留 90 天，这里 60 天（到期后删除还有延迟）
  for_each          = toset(["web", "worker", "tasks"])
  name              = "/zairyu/${var.name}/${each.key}"
  retention_in_days = var.log_retention_days
  kms_key_id        = local.kms_key_arn
  tags              = local.common_tags
}

# Container Insights 的性能日志（任务个数、CPU、内存；没有请求内容）：先自己建，带期限和加密
resource "aws_cloudwatch_log_group" "insights" {
  #checkov:skip=CKV_AWS_338:Container Insights 的性能数据只用来看任务个数和用量，7 天够
  name              = "/aws/ecs/containerinsights/${var.name}/performance"
  retention_in_days = 7
  kms_key_id        = local.kms_key_arn
  tags              = local.common_tags
}

resource "aws_ecs_cluster" "main" {
  name = var.name
  # 服务里跑着几个任务（RunningTaskCount）要靠 Container Insights 才有指标，告警用
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
  tags       = local.common_tags
  depends_on = [aws_cloudwatch_log_group.insights]
}

locals {
  db_host = aws_db_instance.main.address

  # web 和 worker 共用的环境变量（所有进程的定时设置要一样，docs/ops.md 第 2 节）。app_env 在前，部署方式决定的几项在后，不会被覆盖
  app_environment = merge(var.app_env, {
    DEPLOY_ENV           = var.environment
    PORT                 = tostring(local.port)
    TRUST_PROXY          = "1"
    PROXY_REQUEST_ID     = "0"
    KEEPALIVE_TIMEOUT_MS = tostring(local.keepalive)
    SHUTDOWN_TIMEOUT_MS  = tostring(var.shutdown_timeout_ms)
    JOBS_IN_WEB          = "0"
    PG_MIGRATE           = "0"
    MAIL_SENDER          = var.mail_sender
    LOG_REQUESTS         = "1"
    }, var.fake_llm ? {
    LOADTEST_FAKE_LLM = "1"
  } : {})

  # 密钥：环境变量名 → Secrets Manager 的 ARN
  web_secrets = merge(
    { DATABASE_URL = local.secret_arn.app_database_url, ADMIN_TOKENS = local.secret_arn.admin_tokens },
    var.assistant_enabled ? { ANTHROPIC_API_KEY = local.secret_arn.anthropic_api_key } : {},
    var.mail_sender == "http" ? { MAIL_HTTP_KEY = local.secret_arn.mail_http_key } : {},
    var.mail_sender == "smtp" ? { SMTP_PASS = local.secret_arn.smtp_pass } : {},
  )
  worker_secrets = merge(
    { DATABASE_URL = local.secret_arn.app_database_url },
    var.mail_sender == "http" ? { MAIL_HTTP_KEY = local.secret_arn.mail_http_key } : {},
    var.mail_sender == "smtp" ? { SMTP_PASS = local.secret_arn.smtp_pass } : {},
  )

  # 管理员账号的连接串（不带密码，密码从 PGPASSWORD 来，pg 在连接串里没有密码时读它）
  admin_url = "postgres://${local.db_admin}@${local.db_host}:5432/postgres?${local.tls_params}"

  # 建账号的任务的环境变量。压测环境另外给 migrator 看统计的权限（压测工具用 migrator 连库，tools/db-bootstrap.js 第 6 步）；正式环境没有这两项
  bootstrap_env = concat([{ name = "ADMIN_URL", value = local.admin_url }], local.loadtest ? [{ name = "DEPLOY_ENV", value = var.environment }, { name = "LOADTEST_STATS_GRANTS", value = "1" }] : [])
  # 压测工具只有 migrator 的连接串（不给主账号的密码）
  loadtest_secrets = [{ name = "DATABASE_URL", valueFrom = local.secret_arn.migrator_url }]

  # 容器定义的公共部分（加固）
  hardening = {
    essential              = true
    user                   = "1000:1000"
    readonlyRootFilesystem = true
    privileged             = false
    linuxParameters = {
      initProcessEnabled = true
      capabilities       = { drop = ["ALL"], add = [] }
    }
    mountPoints = [{ sourceVolume = "tmp", containerPath = "/tmp", readOnly = false }]
    stopTimeout = local.stop_secs
  }
  log_opts = {
    for k in ["web", "worker", "tasks"] : k => {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.ecs[k].name
        awslogs-region        = local.region
        awslogs-stream-prefix = k
        # 写日志慢的时候先放进缓冲，不让应用卡住（缓冲满了会丢行）
        mode            = "non-blocking"
        max-buffer-size = "25m"
      }
    }
  }
  env_list    = { for k, v in local.app_environment : k => { name = k, value = v } }
  sec_list    = { for k, v in local.web_secrets : k => { name = k, valueFrom = v } }
  wsec_list   = { for k, v in local.worker_secrets : k => { name = k, valueFrom = v } }
  runtime_arm = var.cpu_architecture
}

# ==== web ====
resource "aws_ecs_task_definition" "web" {
  family                   = "${var.name}-web"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.web_cpu
  memory                   = var.web_memory
  execution_role_arn       = aws_iam_role.exec["service"].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = local.runtime_arm
  }
  volume {
    name = "tmp"
  }
  container_definitions = jsonencode([merge(local.hardening, {
    name             = "web"
    image            = local.svc_image
    portMappings     = [{ containerPort = local.port, protocol = "tcp" }]
    environment      = values(local.env_list)
    secrets          = values(local.sec_list)
    logConfiguration = local.log_opts.web
    # 和 Dockerfile 的 HEALTHCHECK 一样：进程还能回答就算活着（不碰数据库）；ALB 另外看 /api/ready
    healthCheck = {
      command     = ["CMD", "node", "-e", "fetch('http://127.0.0.1:${local.port}/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 15
    }
  })])
  tags = local.common_tags
}

# ==== worker ====
resource "aws_ecs_task_definition" "worker" {
  family                   = "${var.name}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.worker_cpu
  memory                   = var.worker_memory
  execution_role_arn       = aws_iam_role.exec["service"].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = local.runtime_arm
  }
  volume {
    name = "tmp"
  }
  # 没有 HTTP，不设存活检查（工作者在不在看 pgboss.instance 的心跳和 RunningTaskCount 的告警，docs/ops.md 11.3）
  container_definitions = jsonencode([merge(local.hardening, {
    name             = "worker"
    image            = local.svc_image
    command          = ["node", "src/jobs.js"]
    environment      = values(local.env_list)
    secrets          = values(local.wsec_list)
    logConfiguration = local.log_opts.worker
  })])
  tags = local.common_tags
}

# ==== 一次性：建账号和库（tools/db-bootstrap.js，第一次和换数据库密码时） ====
resource "aws_ecs_task_definition" "bootstrap" {
  family                   = "${var.name}-db-bootstrap"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.exec["bootstrap"].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = local.runtime_arm
  }
  volume {
    name = "tmp"
  }
  container_definitions = jsonencode([merge(local.hardening, {
    name             = "db-bootstrap"
    image            = local.image
    command          = ["node", "tools/db-bootstrap.js"]
    environment      = local.bootstrap_env
    secrets          = [{ name = "PGPASSWORD", valueFrom = "${local.master_secret}:password::" }, { name = "MIGRATOR_URL", valueFrom = local.secret_arn.migrator_url }, { name = "APP_DATABASE_URL", valueFrom = local.secret_arn.app_database_url }]
    logConfiguration = local.log_opts.tasks
  })])
  tags = local.common_tags
}

# ==== 一次性：迁移（每次发布先跑，docs/ops.md 11.4） ====
resource "aws_ecs_task_definition" "migrate" {
  family                   = "${var.name}-db-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.exec["migrate"].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = local.runtime_arm
  }
  volume {
    name = "tmp"
  }
  container_definitions = jsonencode([merge(local.hardening, {
    name             = "db-migrate"
    image            = local.image
    command          = ["node", "tools/db-migrate.js"]
    secrets          = [{ name = "DATABASE_URL", valueFrom = local.secret_arn.migrator_url }, { name = "PGBOSS_MIGRATE_URL", valueFrom = local.secret_arn.app_database_url }]
    logConfiguration = local.log_opts.tasks
  })])
  tags = local.common_tags
}

# ==== 一次性：压测工具（只在压测环境；镜像是 --target loadtest 的） ====
# DATABASE_URL 是 migrator 的连接串（应用的表归它：灌数据要删建索引，explain、jobs、发压要读写这些表；
# RDS 的主账号不是真正的超级用户，读不了归 migrator 的表）。看 pg_stat_activity、清 pg_stat_statements 的权限
# 由建账号的任务在压测环境另外给 migrator（tools/db-bootstrap.js 第 6 步）。不给主账号的密码。BASE 是 ALB 的地址。
resource "aws_ecs_task_definition" "loadtest" {
  count                    = local.loadtest ? 1 : 0
  family                   = "${var.name}-loadtest"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 4096
  memory                   = 8192
  execution_role_arn       = aws_iam_role.exec["loadtest"].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = local.runtime_arm
  }
  volume {
    name = "tmp"
  }
  container_definitions = jsonencode([merge(local.hardening, {
    name    = "loadtest"
    image   = local.lt_image
    command = ["node", "tools/loadtest.js"]
    environment = [
      { name = "BASE", value = "${local.https ? "https" : "http"}://${aws_lb.main.dns_name}" },
      { name = "JSON", value = "1" },
    ]
    secrets          = local.loadtest_secrets
    logConfiguration = local.log_opts.tasks
  })])
  tags = local.common_tags
}

# ==== 服务 ====
resource "aws_ecs_service" "web" {
  name                              = "web"
  cluster                           = aws_ecs_cluster.main.id
  task_definition                   = aws_ecs_task_definition.web.arn
  desired_count                     = var.web_desired_count
  launch_type                       = "FARGATE"
  platform_version                  = "LATEST"
  health_check_grace_period_seconds = 60
  # 滚动发布：先起新的、/api/ready 过了再摘旧的；新版本起不来自动回到上一版
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  availability_zone_rebalancing = "ENABLED"
  enable_execute_command        = false
  propagate_tags                = "SERVICE"
  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.web.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.web.arn
    container_name   = "web"
    container_port   = local.port
  }
  tags       = local.common_tags
  depends_on = [aws_lb_listener.http, aws_lb_listener.https]
}

resource "aws_ecs_service" "worker" {
  name                               = "worker"
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.worker.arn
  desired_count                      = var.worker_desired_count
  launch_type                        = "FARGATE"
  platform_version                   = "LATEST"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  enable_execute_command = false
  propagate_tags         = "SERVICE"
  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }
  tags = local.common_tags
}
