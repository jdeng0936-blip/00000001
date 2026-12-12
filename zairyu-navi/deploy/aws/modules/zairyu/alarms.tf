# 告警分两级（docs/tech-stack-options.md 第六部分、docs/ops.md 11.1、11.3）：
#   P1（要叫醒人）：网站打不开（ALB 后面没有健康的任务、web 一个都没在跑）、数据库出事（RDS 的 failure、failover 等事件）、存储快满
#   P2（第二天早上看）：5xx 多、慢、CPU 和连接数高、死锁、worker 没在跑、job.failed、助手全站限额或花费上限到了
# 两个 SNS 主题（KMS 加密），邮箱订阅要收件人点确认。以后接电话或 PagerDuty 一类时只改 P1 的订阅。
# 没有做到的（docs/ops.md 第 12 节）：外部拨测（从外网看首页）、PITR 最新可恢复时间落后 15 分钟以上（CloudWatch 没有这个指标，要定时查 DescribeDBInstances 的 LatestRestorableTime）、
# 快照超过 14 天的周检（这里不建手动快照）、pg-boss 的心跳（worker 卡住但进程还在时 RunningTaskCount 看不出来，按 job.failed 和 11.3 的查询补）。

resource "aws_sns_topic" "alarm" {
  for_each          = toset(["p1", "p2"])
  name              = "${var.name}-alarm-${each.key}"
  kms_master_key_id = local.kms_key_arn
  tags              = local.common_tags
}

# CloudWatch 告警、RDS 事件往这两个主题发（预算的通知直接发邮件，不经这里）
data "aws_iam_policy_document" "alarm_topic" {
  for_each = aws_sns_topic.alarm
  statement {
    sid       = "PublishFromAwsServices"
    actions   = ["sns:Publish"]
    resources = [each.value.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com", "events.rds.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
  statement {
    sid       = "AccountOwner"
    actions   = ["sns:Publish", "sns:Subscribe", "sns:GetTopicAttributes", "sns:SetTopicAttributes", "sns:ListSubscriptionsByTopic"]
    resources = [each.value.arn]
    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account_id}:root"]
    }
  }
}

resource "aws_sns_topic_policy" "alarm" {
  for_each = aws_sns_topic.alarm
  arn      = each.value.arn
  policy   = data.aws_iam_policy_document.alarm_topic[each.key].json
}

resource "aws_sns_topic_subscription" "p1" {
  for_each  = toset(var.alarm_emails_p1)
  topic_arn = aws_sns_topic.alarm["p1"].arn
  protocol  = "email"
  endpoint  = each.value
}

resource "aws_sns_topic_subscription" "p2" {
  for_each  = toset(var.alarm_emails_p2)
  topic_arn = aws_sns_topic.alarm["p2"].arn
  protocol  = "email"
  endpoint  = each.value
}

locals {
  p1      = [aws_sns_topic.alarm["p1"].arn]
  p2      = [aws_sns_topic.alarm["p2"].arn]
  db_dim  = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  alb_dim = { LoadBalancer = aws_lb.main.arn_suffix }
  tg_dim  = { LoadBalancer = aws_lb.main.arn_suffix, TargetGroup = aws_lb_target_group.web.arn_suffix }

  # 名字 = [级别, 命名空间, 指标, 维度, 统计, 周期秒, 连续几个周期, 比较, 阈值, 缺数据时, 说明]
  metric_alarms = {
    "web-no-healthy-target" = ["p1", "AWS/ApplicationELB", "HealthyHostCount", local.tg_dim, "Minimum", 60, 3, "LessThanThreshold", 1, var.web_desired_count > 0 ? "breaching" : "notBreaching", "ALB 后面没有健康的 web 任务（/api/ready 不是 200）：网站打不开"]
    "web-unhealthy-target"  = ["p2", "AWS/ApplicationELB", "UnHealthyHostCount", local.tg_dim, "Maximum", 60, 5, "GreaterThanThreshold", 0, "notBreaching", "有 web 任务 /api/ready 不是 200"]
    "alb-5xx"               = ["p2", "AWS/ApplicationELB", "HTTPCode_ELB_5XX_Count", local.alb_dim, "Sum", 300, 1, "GreaterThanThreshold", 20, "notBreaching", "ALB 自己返回的 5xx（502/503/504）5 分钟超过 20 个"]
    "target-5xx"            = ["p2", "AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", local.alb_dim, "Sum", 300, 1, "GreaterThanThreshold", 20, "notBreaching", "应用返回的 5xx 5 分钟超过 20 个（看 web 的日志）"]
    "target-p95-slow"       = ["p2", "AWS/ApplicationELB", "TargetResponseTime", local.alb_dim, "p95", 300, 3, "GreaterThanThreshold", 1, "notBreaching", "请求的 p95 连续 15 分钟超过 1 秒（助手的请求本来就慢，按情况调）"]
    "db-cpu"                = ["p2", "AWS/RDS", "CPUUtilization", local.db_dim, "Average", 300, 3, "GreaterThanThreshold", 80, "notBreaching", "数据库 CPU 连续 15 分钟超过 80%"]
    "db-connections"        = ["p2", "AWS/RDS", "DatabaseConnections", local.db_dim, "Maximum", 300, 2, "GreaterThanThreshold", floor(var.db_max_connections * 0.8), "notBreaching", "数据库连接数超过 max_connections 的 80%（docs/ops.md 11.2）"]
    "db-storage-low"        = ["p1", "AWS/RDS", "FreeStorageSpace", local.db_dim, "Minimum", 300, 1, "LessThanThreshold", 5 * 1024 * 1024 * 1024, "notBreaching", "数据库剩余存储不到 5 GB（自动扩容到上限了？）"]
    "db-memory-low"         = ["p2", "AWS/RDS", "FreeableMemory", local.db_dim, "Minimum", 300, 3, "LessThanThreshold", 256 * 1024 * 1024, "notBreaching", "数据库可用内存不到 256 MB"]
    "db-read-latency"       = ["p2", "AWS/RDS", "ReadLatency", local.db_dim, "Average", 300, 3, "GreaterThanThreshold", 0.02, "notBreaching", "数据库读延迟连续 15 分钟超过 20 毫秒"]
    "web-not-running"       = ["p1", "ECS/ContainerInsights", "RunningTaskCount", { ClusterName = aws_ecs_cluster.main.name, ServiceName = "web" }, "Minimum", 60, 3, "LessThanThreshold", var.web_desired_count > 0 ? 1 : 0, var.web_desired_count > 0 ? "breaching" : "notBreaching", "web 一个任务都没在跑"]
    "worker-not-running"    = ["p2", "ECS/ContainerInsights", "RunningTaskCount", { ClusterName = aws_ecs_cluster.main.name, ServiceName = "worker" }, "Minimum", 300, 2, "LessThanThreshold", var.worker_desired_count > 0 ? 1 : 0, var.worker_desired_count > 0 ? "breaching" : "notBreaching", "worker（pg-boss 的工作者）10 分钟没在跑：提醒、发件箱、保存期限都停了"]
  }

  # 日志里的固定说法 → 指标（数次数）→ 告警
  log_alarms = {
    "chat-daily-cap"   = ["p2", "web", "\"助手全站限额已用完\"", "助手全站限额已用完（CHAT_DAILY_MAX）：今天的助手都答 429 了"]
    "ai-cost-cap"      = ["p2", "web", "\"助手全站花费上限已到\"", "助手全站花费上限已到（AI_DAILY_USD 或 AI_MONTHLY_USD）"]
    "job-failed-web"   = ["p2", "web", "{ $.msg = \"job.failed\" }", "定时任务失败（job.failed，网页进程里）"]
    "job-failed"       = ["p2", "worker", "{ $.msg = \"job.failed\" }", "定时任务失败（job.failed；按退避重试 3 次，docs/ops.md 11.3）"]
    "app-start-failed" = ["p1", "web", "\"没有启动\"", "web 启动时报“没有启动”（设置不对，任务在反复重启）"]
  }
}

resource "aws_cloudwatch_metric_alarm" "metric" {
  for_each            = local.metric_alarms
  alarm_name          = "${var.name}-${each.key}-${each.value[0]}"
  alarm_description   = "[${upper(each.value[0])}] ${each.value[10]}"
  namespace           = each.value[1]
  metric_name         = each.value[2]
  dimensions          = each.value[3]
  statistic           = contains(["Minimum", "Maximum", "Average", "Sum", "SampleCount"], each.value[4]) ? each.value[4] : null
  extended_statistic  = contains(["Minimum", "Maximum", "Average", "Sum", "SampleCount"], each.value[4]) ? null : each.value[4]
  period              = each.value[5]
  evaluation_periods  = each.value[6]
  comparison_operator = each.value[7]
  threshold           = each.value[8]
  treat_missing_data  = each.value[9]
  alarm_actions       = each.value[0] == "p1" ? local.p1 : local.p2
  ok_actions          = each.value[0] == "p1" ? local.p1 : local.p2
  tags                = local.common_tags
}

# 突发型（db.t4g 一类）在 RDS 上是 Unlimited 模式：24 小时平均 CPU 超过基线（t4g.medium 每个 vCPU 20%）的部分另外按 vCPU 小时收钱，
# db-cpu 的 80% 告警之下也会悄悄多花。开始收这笔钱就告警：该换 db.m7g.large 了（docs/ops.md 12.8）。不是突发型的规格不建
resource "aws_cloudwatch_metric_alarm" "db_cpu_credits" {
  count               = startswith(var.db_instance_class, "db.t") ? 1 : 0
  alarm_name          = "${var.name}-db-cpu-credits-charged-p2"
  alarm_description   = "[P2] 数据库（突发型）开始为超出基线的 CPU 另外付钱（CPU 积分不够了）：长期如此就换 db.m7g.large"
  namespace           = "AWS/RDS"
  metric_name         = "CPUSurplusCreditsCharged"
  dimensions          = local.db_dim
  statistic           = "Maximum"
  period              = 3600
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.p2
  ok_actions          = local.p2
  tags                = local.common_tags
}

resource "aws_cloudwatch_log_metric_filter" "app" {
  for_each       = local.log_alarms
  name           = "${var.name}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.ecs[each.value[1]].name
  pattern        = each.value[2]
  metric_transformation {
    name          = "${var.name}-${each.key}"
    namespace     = "ZairyuNavi"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "log" {
  for_each            = local.log_alarms
  alarm_name          = "${var.name}-${each.key}-${each.value[0]}"
  alarm_description   = "[${upper(each.value[0])}] ${each.value[3]}"
  namespace           = "ZairyuNavi"
  metric_name         = aws_cloudwatch_log_metric_filter.app[each.key].metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = each.value[0] == "p1" ? local.p1 : local.p2
  tags                = local.common_tags
}

# 死锁：PostgreSQL 的日志里 “deadlock detected”（RDS 导出到 CloudWatch 的 postgresql 日志）
resource "aws_cloudwatch_log_metric_filter" "deadlock" {
  name           = "${var.name}-db-deadlock"
  log_group_name = aws_cloudwatch_log_group.rds["postgresql"].name
  pattern        = "\"deadlock detected\""
  metric_transformation {
    name          = "${var.name}-db-deadlock"
    namespace     = "ZairyuNavi"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "deadlock" {
  alarm_name          = "${var.name}-db-deadlock-p2"
  alarm_description   = "[P2] 数据库出现死锁（deadlock detected）"
  namespace           = "ZairyuNavi"
  metric_name         = aws_cloudwatch_log_metric_filter.deadlock.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.p2
  tags                = local.common_tags
}

# RDS 的事件：故障、切换、备份失败、存储满、维护（P1：故障类；P2：其余）
resource "aws_db_event_subscription" "p1" {
  name             = "${var.name}-db-p1"
  sns_topic        = aws_sns_topic.alarm["p1"].arn
  source_type      = "db-instance"
  source_ids       = [aws_db_instance.main.identifier]
  event_categories = ["failure", "failover", "low storage", "recovery"]
  tags             = local.common_tags
}

resource "aws_db_event_subscription" "p2" {
  name             = "${var.name}-db-p2"
  sns_topic        = aws_sns_topic.alarm["p2"].arn
  source_type      = "db-instance"
  source_ids       = [aws_db_instance.main.identifier]
  event_categories = ["backup", "maintenance", "notification", "configuration change", "availability"]
  tags             = local.common_tags
}

# ==== 预算（整个账号的 AWS 花费；Anthropic 的另在它的控制台设。压测环境在同一个账号时也算在里面） ====
resource "aws_budgets_budget" "monthly" {
  count        = var.monthly_budget_usd > 0 ? 1 : 0
  name         = "${var.name}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = var.budget_emails
  }
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = var.budget_emails
  }
  tags = local.common_tags
}
