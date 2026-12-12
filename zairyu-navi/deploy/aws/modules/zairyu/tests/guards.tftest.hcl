# 离线的检查（terraform test，用假的 AWS provider，不连 AWS、不要账号）：模块的变量校验和 guards 里的前置条件
# 在 plan 时把不合规的组合挡住。跑法见 docs/ops.md 第 12 节“验证过的”。
mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}

mock_provider "aws" {
  alias = "backup"
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-3" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}

# 正式环境的样子（和 envs/prod 一样）
variables {
  environment              = "prod"
  name                     = "zairyu-prod"
  availability_zones       = ["ap-northeast-1a", "ap-northeast-1c"]
  db_instance_class        = "db.t4g.medium"
  db_multi_az              = true
  db_backup_retention_days = 14
  backup_replication       = true
  db_deletion_protection   = true
  image_tag                = "0123456789ab"
  domain_name              = "navi.example.jp"
  alb_internal             = false
  allow_plain_http         = false
  alb_xff_mode             = "append"
}

run "prod_ok" {
  command = plan
  assert {
    condition     = aws_db_instance.main.backup_retention_period == 14 && aws_db_instance.main.skip_final_snapshot && aws_db_instance.main.delete_automated_backups && aws_db_instance.main.storage_encrypted && aws_db_instance.main.deletion_protection && aws_db_instance.main.multi_az
    error_message = "正式环境的库：14 天、不留最终快照、删实例时删自动备份、加密、删除保护、多可用区"
  }
  assert {
    condition     = aws_db_instance_automated_backups_replication.backup[0].retention_period == 14
    error_message = "复制到大阪的备份也是 14 天"
  }
  assert {
    condition     = aws_kms_key.main[0].multi_region && length(aws_kms_replica_key.backup) == 1
    error_message = "多区域密钥，大阪有副本"
  }
  assert {
    condition     = alltrue([for g in aws_cloudwatch_log_group.ecs : g.retention_in_days <= 60]) && alltrue([for g in aws_cloudwatch_log_group.rds : g.retention_in_days <= 60])
    error_message = "日志最多 60 天"
  }
  assert {
    condition     = aws_lb.main.xff_header_processing_mode == "append" && !aws_lb.main.enable_xff_client_port && aws_lb.main.drop_invalid_header_fields && aws_lb.main.idle_timeout == 150
    error_message = "ALB：X-Forwarded-For 追加、不带端口、丢掉不合规的头、空闲 150 秒"
  }
  assert {
    condition     = length(aws_lb_listener.https) == 1 && aws_lb_listener.http.default_action[0].type == "redirect"
    error_message = "有 HTTPS，80 只跳 443"
  }
  assert {
    condition     = aws_lb_target_group.web.health_check[0].path == "/api/ready" && aws_lb_target_group.web.deregistration_delay == "100"
    error_message = "健康检查 /api/ready，摘下后等 100 秒"
  }
  assert {
    condition     = local.app_environment.TRUST_PROXY == "1" && local.app_environment.PROXY_REQUEST_ID == "0" && local.app_environment.KEEPALIVE_TIMEOUT_MS == "160000" && local.app_environment.DEPLOY_ENV == "prod" && !contains(keys(local.app_environment), "LOADTEST_FAKE_LLM")
    error_message = "web 的环境变量：TRUST_PROXY=1、PROXY_REQUEST_ID=0、KEEPALIVE_TIMEOUT_MS 比 ALB 长 10 秒、没有假模型"
  }
  assert {
    condition     = contains(keys(local.web_secrets), "ANTHROPIC_API_KEY") && !contains(keys(local.worker_secrets), "ADMIN_TOKENS")
    error_message = "web 有 Anthropic 的 key，worker 没有管理员令牌"
  }
  assert {
    condition     = aws_db_instance.main.engine_lifecycle_support == "open-source-rds-extended-support-disabled" && aws_db_instance.main.monitoring_interval == 60 && length(aws_cloudwatch_log_group.rds_os_metrics) == 1 && aws_cloudwatch_log_group.rds_os_metrics[0].retention_in_days <= 60
    error_message = "不进延长支持；增强监控开着，它的日志组 RDSOSMetrics 自己建（加密、有期限）"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.db_cpu_credits) == 1
    error_message = "突发型的库（db.t4g）有 CPU 积分另收费的告警"
  }
  assert {
    condition     = !contains(local.bootstrap_env[*].name, "LOADTEST_STATS_GRANTS")
    error_message = "正式环境建账号时不给 migrator 看统计的权限"
  }
}

run "prod_without_certificate_refused" {
  command = plan
  variables {
    domain_name = ""
  }
  # 两处都挡：guards 和 80 端口的监听
  expect_failures = [terraform_data.guards, aws_lb_listener.http]
}

run "prod_single_az_refused" {
  command = plan
  variables {
    db_multi_az = false
  }
  expect_failures = [terraform_data.guards]
}

run "prod_short_backup_refused" {
  command = plan
  variables {
    db_backup_retention_days = 7
  }
  expect_failures = [terraform_data.guards]
}

run "prod_without_osaka_copy_refused" {
  command = plan
  variables {
    backup_replication = false
  }
  expect_failures = [terraform_data.guards]
}

run "prod_preserve_xff_refused" {
  command = plan
  variables {
    alb_xff_mode = "preserve"
  }
  expect_failures = [terraform_data.guards]
}

run "prod_fake_llm_refused" {
  command = plan
  variables {
    fake_llm = true
  }
  expect_failures = [terraform_data.guards]
}

run "backup_over_14_days_refused" {
  command = plan
  variables {
    db_backup_retention_days = 15
  }
  expect_failures = [var.db_backup_retention_days]
}

run "log_retention_90_refused" {
  command = plan
  variables {
    log_retention_days = 90
  }
  expect_failures = [var.log_retention_days]
}

run "secret_in_app_env_refused" {
  command = plan
  variables {
    app_env = { ANTHROPIC_API_KEY = "x" }
  }
  expect_failures = [var.app_env]
}

# 绕过 verify-full 的环境变量（Node 不校验证书、换掉 NODE_OPTIONS、libpq 的 PGSSLMODE 一类）不收
run "tls_bypass_in_app_env_refused" {
  command = plan
  variables {
    app_env = { NODE_TLS_REJECT_UNAUTHORIZED = "0", NODE_OPTIONS = "--require /tmp/x.js", PGSSLMODE = "disable" }
  }
  expect_failures = [var.app_env]
}

# 应用自己的 PG_* 设置照样能放（PG_POOL_MAX、PGBOSS_SCHEMA 不是 libpq 的变量）
run "app_pg_settings_allowed" {
  command = plan
  variables {
    app_env = { PG_POOL_MAX = "10", PGBOSS_SCHEMA = "pgboss", APP_URL = "https://navi.example.jp" }
  }
  assert {
    condition     = local.app_environment.PG_POOL_MAX == "10" && local.app_environment.APP_URL == "https://navi.example.jp"
    error_message = "应用自己的设置照样进 web 和 worker 的环境变量"
  }
}

# 压测环境的样子（和 envs/loadtest 一样）：能过，假模型和 preserve 只在这里能开
run "loadtest_ok" {
  command = plan
  variables {
    environment              = "loadtest"
    name                     = "zairyu-lt"
    db_instance_class        = "db.m7g.large"
    db_multi_az              = false
    db_backup_retention_days = 1
    backup_replication       = false
    db_deletion_protection   = false
    domain_name              = ""
    alb_internal             = true
    allow_plain_http         = true
    alb_xff_mode             = "preserve"
    assistant_enabled        = false
    fake_llm                 = true
    loadtest_image_tag       = "lt-0123456789ab"
  }
  assert {
    condition     = local.app_environment.LOADTEST_FAKE_LLM == "1" && local.app_environment.DEPLOY_ENV == "loadtest" && !contains(keys(local.web_secrets), "ANTHROPIC_API_KEY")
    error_message = "压测：假模型、DEPLOY_ENV=loadtest、没有 Anthropic 的 key"
  }
  assert {
    condition     = aws_lb.main.internal && length(aws_lb_listener.https) == 0 && aws_lb_listener.http.default_action[0].type == "forward" && length(aws_ecs_task_definition.loadtest) == 1
    error_message = "压测：内部 ALB、80 直接转、有压测工具的任务定义"
  }
  # 压测工具用 migrator 连库（表归它），没有主账号的密码；建账号的任务给 migrator 看统计的权限
  assert {
    condition     = local.loadtest_secrets[*].name == ["DATABASE_URL"] && length(local.exec_roles.loadtest) == 1
    error_message = "压测工具的 DATABASE_URL 是 migrator 的连接串，不带主账号的密码"
  }
  assert {
    condition     = contains(local.bootstrap_env, { name = "LOADTEST_STATS_GRANTS", value = "1" }) && contains(local.bootstrap_env, { name = "DEPLOY_ENV", value = "loadtest" })
    error_message = "压测环境建账号时给 migrator 看统计的权限"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.db_cpu_credits) == 0
    error_message = "db.m7g 不是突发型，没有 CPU 积分的告警"
  }
}

run "loadtest_fake_llm_with_real_key_refused" {
  command = plan
  variables {
    environment              = "loadtest"
    name                     = "zairyu-lt"
    db_multi_az              = false
    db_backup_retention_days = 1
    backup_replication       = false
    db_deletion_protection   = false
    domain_name              = ""
    alb_internal             = true
    allow_plain_http         = true
    fake_llm                 = true
    assistant_enabled        = true
  }
  expect_failures = [terraform_data.guards]
}

run "public_plain_http_refused" {
  command = plan
  variables {
    environment              = "loadtest"
    name                     = "zairyu-lt"
    db_multi_az              = false
    db_backup_retention_days = 1
    backup_replication       = false
    db_deletion_protection   = false
    domain_name              = ""
    alb_internal             = false
    allow_plain_http         = true
  }
  expect_failures = [terraform_data.guards, aws_lb_listener.http]
}
