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
  uptime_probe             = true
  backup_lag_check         = true
  job_stall_alarms         = true
  alarm_emails_p1          = ["ops-p1@example.jp"]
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
  # 外部拨测：大阪的 Lambda 每分钟打 https://域名/api/ready，连续 3 分钟不通（或缺数据）发大阪的 P1 主题；服务个数是 0 时不发通知
  assert {
    condition     = length(aws_lambda_function.probe) == 1 && aws_lambda_function.probe[0].runtime == "nodejs24.x" && aws_lambda_function.probe[0].environment[0].variables.PROBE_BASE_URL == "https://navi.example.jp" && aws_lambda_function.probe[0].reserved_concurrent_executions == 1 && aws_lambda_function.probe[0].timeout == 30
    error_message = "拨测的函数：Node.js 24、打正式的域名、同一时间最多一个、30 秒超时"
  }
  assert {
    condition     = aws_cloudwatch_event_rule.probe[0].schedule_expression == "rate(1 minute)" && aws_lambda_function_event_invoke_config.probe[0].maximum_retry_attempts == 0 && aws_lambda_permission.probe[0].principal == "events.amazonaws.com"
    error_message = "拨测每分钟一次，没跑成不重跑，只让定时规则叫"
  }
  assert {
    condition     = aws_cloudwatch_metric_alarm.probe_ready[0].metric_name == "ProbeOk" && aws_cloudwatch_metric_alarm.probe_ready[0].dimensions.Check == "ready" && aws_cloudwatch_metric_alarm.probe_ready[0].period == 60 && aws_cloudwatch_metric_alarm.probe_ready[0].evaluation_periods == 3 && aws_cloudwatch_metric_alarm.probe_ready[0].datapoints_to_alarm == 3 && aws_cloudwatch_metric_alarm.probe_ready[0].treat_missing_data == "breaching" && !aws_cloudwatch_metric_alarm.probe_ready[0].actions_enabled
    error_message = "拨测的告警：/api/ready 连续 3 分钟不通或缺数据；web 个数是 0 时不发通知"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.probe_ready[0].alarm_actions) == 1 && length(aws_sns_topic_subscription.probe_p1) == 1 && aws_cloudwatch_log_group.probe[0].retention_in_days <= 60
    error_message = "拨测的告警发大阪的 P1 主题（订阅 P1 的邮箱），日志最多 60 天（发哪个主题由 test/deploy-aws.test.js 按文字查）"
  }
  assert {
    condition     = aws_cloudwatch_metric_alarm.cert_expiry[0].namespace == "AWS/CertificateManager" && aws_cloudwatch_metric_alarm.cert_expiry[0].threshold == 30
    error_message = "证书剩不到 30 天 P2"
  }
  # PITR 落后：主库 15 分钟 P1、大阪 60 分钟 P2，缺数据都算
  assert {
    condition     = aws_cloudwatch_metric_alarm.pitr_lag[0].threshold == 900 && aws_cloudwatch_metric_alarm.pitr_lag[0].treat_missing_data == "breaching" && aws_cloudwatch_metric_alarm.pitr_lag[0].metric_name == "PrimaryRestoreLagSeconds"
    error_message = "主库的 PITR 落后 15 分钟以上（或缺数据）P1"
  }
  assert {
    condition     = aws_cloudwatch_metric_alarm.replica_lag[0].threshold == 3600 && aws_cloudwatch_metric_alarm.replica_lag[0].treat_missing_data == "breaching"
    error_message = "大阪的备份落后 60 分钟以上（或缺数据）P2"
  }
  assert {
    condition     = aws_lambda_function.backup_lag[0].environment[0].variables.DB_INSTANCE_ID == "zairyu-prod" && aws_lambda_function.backup_lag[0].environment[0].variables.REPLICA_REGION == "ap-northeast-3" && aws_cloudwatch_event_rule.backup_lag[0].schedule_expression == "rate(5 minutes)" && aws_cloudwatch_log_group.backup_lag[0].retention_in_days <= 60
    error_message = "PITR 的检查：看正式的库和大阪的备份，每 5 分钟，日志最多 60 天"
  }
  # worker 卡住：四个定时的队列各一条（每分钟的 10 分钟，展示费 2 小时），一轮太久、事件循环被堵各一条；worker 个数是 0 时缺数据不算
  assert {
    condition     = keys(aws_cloudwatch_metric_alarm.job_stalled) == ["zn-billing", "zn-maintain", "zn-notify", "zn-outbox"] && aws_cloudwatch_metric_alarm.job_stalled["zn-notify"].period * aws_cloudwatch_metric_alarm.job_stalled["zn-notify"].evaluation_periods == 600 && aws_cloudwatch_metric_alarm.job_stalled["zn-billing"].period == 3600 && aws_cloudwatch_metric_alarm.job_stalled["zn-outbox"].treat_missing_data == "notBreaching"
    error_message = "每个定时的队列一条“多久没做完”的告警"
  }
  assert {
    condition     = aws_cloudwatch_log_metric_filter.job_done["zn-outbox"].pattern == "{ ($.msg = \"job.done\") && ($.queue = \"zn-outbox\") }" && aws_cloudwatch_log_metric_filter.job_done["zn-outbox"].log_group_name == "/zairyu/zairyu-prod/worker"
    error_message = "按 worker 日志里的 job.done 数"
  }
  assert {
    condition     = keys(aws_cloudwatch_metric_alarm.hang) == ["eventloop-stall", "job-slow"] && length(aws_cloudwatch_metric_alarm.remind_stalled) == 0
    error_message = "job.slow、eventloop.stall 各一条；没开提醒时没有 zn-remind 的告警"
  }
}

# 上线以后（web、worker 都在跑）：拨测和 PITR 的告警发通知，worker 卡住的告警缺数据也算；提醒每小时一次时有 zn-remind 的告警
run "prod_live_monitors" {
  command = plan
  variables {
    web_desired_count    = 2
    worker_desired_count = 1
    app_env              = { REMINDERS_ENABLED = "1" }
  }
  assert {
    condition     = aws_cloudwatch_metric_alarm.probe_ready[0].actions_enabled && aws_cloudwatch_metric_alarm.pitr_lag[0].actions_enabled && aws_cloudwatch_metric_alarm.replica_lag[0].actions_enabled
    error_message = "上线以后拨测和 PITR 的告警发通知"
  }
  assert {
    condition     = alltrue([for a in aws_cloudwatch_metric_alarm.job_stalled : a.treat_missing_data == "breaching"]) && aws_cloudwatch_metric_alarm.remind_stalled[0].treat_missing_data == "breaching"
    error_message = "worker 在跑时一行日志都没有也算卡住"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.remind_stalled) == 1 && aws_cloudwatch_metric_alarm.remind_stalled[0].period * aws_cloudwatch_metric_alarm.remind_stalled[0].evaluation_periods == 86400
    error_message = "提醒（日本时间 9 点到 23 点每小时）24 小时没做完一轮就告警"
  }
}

# 提醒一天只跑一个小时（每天一次）时不建 zn-remind 的告警（24 个整点小时的窗口会在那一刻前后误报）
run "remind_once_a_day_no_alarm" {
  command = plan
  variables {
    app_env = { REMINDERS_ENABLED = "1", REMINDER_INTERVAL_MIN = "1440" }
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.remind_stalled) == 0
    error_message = "一天只跑一次的提醒不建告警"
  }
}

run "prod_without_monitors_refused" {
  command = plan
  variables {
    uptime_probe = false
  }
  expect_failures = [terraform_data.guards]
}

run "prod_without_job_alarms_refused" {
  command = plan
  variables {
    job_stall_alarms = false
  }
  expect_failures = [terraform_data.guards]
}

# 拨测要在另一个区域跑（大阪的副本密钥加密它的日志和主题）：不复制备份的环境开不了
run "probe_without_osaka_refused" {
  command = plan
  variables {
    environment              = "drill"
    name                     = "zairyu-drill"
    db_multi_az              = false
    db_backup_retention_days = 1
    backup_replication       = false
    db_deletion_protection   = false
  }
  expect_failures = [terraform_data.guards]
}

run "replica_lag_threshold_out_of_range_refused" {
  command = plan
  variables {
    replica_lag_alarm_minutes    = 5
    monitor_reserved_concurrency = 0
  }
  expect_failures = [var.replica_lag_alarm_minutes, var.monitor_reserved_concurrency]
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
    uptime_probe             = false
    backup_lag_check         = false
    job_stall_alarms         = false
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
  assert {
    condition     = length(aws_lambda_function.probe) == 0 && length(aws_lambda_function.backup_lag) == 0 && length(aws_cloudwatch_metric_alarm.job_stalled) == 0 && length(aws_cloudwatch_metric_alarm.hang) == 0 && length(aws_sns_topic.probe_p1) == 0
    error_message = "压测环境没有拨测、PITR 的检查和 worker 卡住的告警"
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
    uptime_probe             = false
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
    uptime_probe             = false
  }
  expect_failures = [terraform_data.guards, aws_lb_listener.http]
}
