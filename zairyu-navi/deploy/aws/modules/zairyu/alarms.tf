# 告警分两级（docs/tech-stack-options.md 第六部分、docs/ops.md 11.1、11.3）：
#   P1（要叫醒人）：网站打不开（ALB 后面没有健康的任务、web 一个都没在跑）、数据库出事（RDS 的 failure、failover 等事件）、存储快满
#   P2（第二天早上看）：5xx 多、慢、CPU 和连接数高、死锁、worker 没在跑、job.failed、发信商限流、提醒发不完、助手全站限额或花费上限到了
# 两个 SNS 主题（KMS 加密），邮箱订阅要收件人点确认。以后接电话或 PagerDuty 一类时只改 P1 的订阅。
# 另外三样只在正式环境开（main.tf 的 guards；每条告警是什么意思、先看哪里见 docs/ops.md 12.7）：
#   外部拨测（probe.tf，大阪，另有一个大阪的 P1 主题）、PITR 落后（backup_lag.tf）、worker 卡住（这个文件后面的 job_queues，按 worker 日志里的 job.done 数）。
# 没有做到的：快照超过 14 天的周检（这里不建手动快照；有人手动做了的要 14 天内删，docs/ops.md 11.1）。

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
    "chat-daily-cap" = ["p2", "web", "\"助手全站限额已用完\"", "助手全站限额已用完（CHAT_DAILY_MAX）：今天的助手都答 429 了"]
    "ai-cost-cap"    = ["p2", "web", "\"助手全站花费上限已到\"", "助手全站花费上限已到（AI_DAILY_USD 或 AI_MONTHLY_USD）"]
    "job-failed-web" = ["p2", "web", "{ $.msg = \"job.failed\" }", "定时任务失败（job.failed，网页进程里）"]
    "job-failed"     = ["p2", "worker", "{ $.msg = \"job.failed\" }", "定时任务失败（job.failed；按退避重试 3 次，docs/ops.md 11.3）"]
    # 发信商嫌太快（429 等；src/mailer.js）：偶尔一次会自己停几秒再发，不告警；连着 3 次以上、或对方要求停 5 分钟以上才 P2（docs/ops.md 12.10）
    "mail-throttled-web" = ["p2", "web", "{ ($.msg = \"mail.throttled\") && (($.streak >= 3) || ($.pauseMs >= 300000)) }", "发信商一直限流（mail.throttled，网页进程里）：验证码等所有邮件都停着，docs/ops.md 12.10"]
    "mail-throttled"     = ["p2", "worker", "{ ($.msg = \"mail.throttled\") && (($.streak >= 3) || ($.pauseMs >= 300000)) }", "发信商一直限流（mail.throttled）：验证码、提醒等所有邮件都停着，docs/ops.md 12.10"]
    # 发得出去、但隔几分钟就被限一次：MAIL_RATE_PER_SEC 设得比对方的限额高（程序会自己降速，streak 一直是 1，上面两条不会响）。30 分钟里超过 3 次才算（下面的 log_alarm_windows）
    "mail-throttled-often-web" = ["p2", "web", "{ $.msg = \"mail.throttled\" }", "30 分钟里被发信商限流超过 3 次（网页进程里）：MAIL_RATE_PER_SEC 设高了，docs/ops.md 12.10"]
    "mail-throttled-often"     = ["p2", "worker", "{ $.msg = \"mail.throttled\" }", "30 分钟里被发信商限流超过 3 次：MAIL_RATE_PER_SEC 设高了，docs/ops.md 12.10"]
    # 今天、明天到期的提醒过了日本时间半夜就不发：按这会儿的快慢发不完时当天就响（src/jobs.js），真的有人没收到时也响（src/mailer.js；零星几封多半是对方的服务器一直拒收，不算）
    "mail-behind"      = ["p2", "worker", "{ $.msg = \"mail.behind\" }", "今天、明天到期的提醒半夜之前发不完（mail.behind）：在发信商的限额以内调高 MAIL_RATE_PER_SEC，docs/ops.md 12.10"]
    "mail-late"        = ["p2", "worker", "{ ($.msg = \"mail.late\") && ($.n >= 10) }", "有提醒排得太久、过了日子没有发（mail.late），docs/ops.md 12.10"]
    "app-start-failed" = ["p1", "web", "\"没有启动\"", "web 启动时报“没有启动”（设置不对，任务在反复重启）"]
  }
  # 默认 5 分钟里出现一次就告警；这里的几条另定：[多长时间（秒）, 超过几次]
  log_alarm_windows = {
    "mail-throttled-often-web" = [1800, 3]
    "mail-throttled-often"     = [1800, 3]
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
  period              = lookup(local.log_alarm_windows, each.key, [300, 0])[0]
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = lookup(local.log_alarm_windows, each.key, [300, 0])[1]
  treat_missing_data  = "notBreaching"
  alarm_actions       = each.value[0] == "p1" ? local.p1 : local.p2
  tags                = local.common_tags
}

# ==== worker 还活着但卡住了（docs/ops.md 11.3、12.7；job_stall_alarms = true 时建，正式环境必须开） ====
# 进程在、pg-boss 的心跳也在（RunningTaskCount 的告警不响），但一轮任务一直不完、事件循环被堵住、队列没人领时，
# 只有 job.failed 的话要等它失败才知道。src/queue.js 每做完一轮在 worker 的日志里写一行 job.done（只有队列名和毫秒数），
# 这里按队列数行数：在应该至少做完一轮的时间里一行都没有就 P2。缺数据（worker 一行日志都没有）也算；worker 的个数是 0 时不算。
# 另外两行：job.slow（一轮跑了 src/queue.js 的 SLOW 秒还没完）、eventloop.stall（事件循环被堵住 5 秒以上），出现就 P2。
# AWS 上 JOBS_IN_WEB=0，任务都在 worker 里跑，所以只看 worker 的日志组。
locals {
  # 队列 = [周期秒, 连续几个周期, 说明]。每分钟的三个：两个 5 分钟都没有（11.3 的“10 分钟没有一个 completed”）；
  # zn-billing 每小时第 7 分：两个整点小时都没有（只看一个小时的话，整点到第 7 分之间那个小时的数还是 0）
  job_queues = {
    "zn-notify"   = [300, 2, "新咨询通知（zn-notify，每分钟一轮）10 分钟没有做完一轮：服务商收不到新咨询的通知"]
    "zn-outbox"   = [300, 2, "发件箱（zn-outbox，每分钟一轮）10 分钟没有做完一轮：验证码、提醒等邮件发不出去"]
    "zn-maintain" = [300, 2, "清理和保存期限（zn-maintain，每分钟一轮）10 分钟没有做完一轮：过期的数据不删了"]
    "zn-billing"  = [3600, 2, "展示费（zn-billing，每小时第 7 分）2 小时没有做完一轮"]
  }
  job_watch = var.job_stall_alarms ? local.job_queues : {}
  hang_alarms = var.job_stall_alarms ? {
    "job-slow"        = ["{ $.msg = \"job.slow\" }", "定时任务的一轮跑得太久还没完（job.slow；不打断它，到了 pg-boss 的超时会交给别人重做）"]
    "eventloop-stall" = ["{ $.msg = \"eventloop.stall\" }", "worker 的事件循环被堵住 5 秒以上（eventloop.stall；同步的计算或超大的数据把进程卡住了）"]
  } : {}

  # zn-remind（REMINDERS_ENABLED=1 时）：日本时间 REMINDER_HOUR 点到 23 点按 REMINDER_INTERVAL_MIN 跑（src/queue.js 的 remindCron）。
  # 一天里至少在两个不同的整点小时各跑一次时，“24 个整点小时一轮都没做完”才不会误报（只在一个小时里跑的话，
  # 到了那个小时、这一轮还没做完的那几十秒里，最近 24 个小时的数都是 0）。只跑一个小时的设置不建这条告警
  remind_on    = lookup(var.app_env, "REMINDERS_ENABLED", "0") == "1"
  remind_min   = try(tonumber(lookup(var.app_env, "REMINDER_INTERVAL_MIN", "60")), 60)
  remind_hour  = try(tonumber(lookup(var.app_env, "REMINDER_HOUR", "9")), 9)
  remind_watch = var.job_stall_alarms && local.remind_on && (local.remind_min < 60 ? local.remind_hour < 23 : local.remind_hour + floor(local.remind_min / 60) <= 23)
  job_missing  = var.worker_desired_count > 0 ? "breaching" : "notBreaching"
}

resource "aws_cloudwatch_log_metric_filter" "job_done" {
  for_each       = local.job_watch
  name           = "${var.name}-job-done-${each.key}"
  log_group_name = aws_cloudwatch_log_group.ecs["worker"].name
  pattern        = "{ ($.msg = \"job.done\") && ($.queue = \"${each.key}\") }"
  metric_transformation {
    name          = "${var.name}-job-done-${each.key}"
    namespace     = "ZairyuNavi"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "job_stalled" {
  for_each            = local.job_watch
  alarm_name          = "${var.name}-job-stalled-${each.key}-p2"
  alarm_description   = "[P2] ${each.value[2]}（worker 卡住了，或没在跑；docs/ops.md 12.7）"
  namespace           = "ZairyuNavi"
  metric_name         = aws_cloudwatch_log_metric_filter.job_done[each.key].metric_transformation[0].name
  statistic           = "Sum"
  period              = each.value[0]
  evaluation_periods  = each.value[1]
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = local.job_missing
  alarm_actions       = local.p2
  ok_actions          = local.p2
  tags                = local.common_tags
}

resource "aws_cloudwatch_log_metric_filter" "remind_done" {
  count          = local.remind_watch ? 1 : 0
  name           = "${var.name}-job-done-zn-remind"
  log_group_name = aws_cloudwatch_log_group.ecs["worker"].name
  pattern        = "{ ($.msg = \"job.done\") && ($.queue = \"zn-remind\") }"
  metric_transformation {
    name          = "${var.name}-job-done-zn-remind"
    namespace     = "ZairyuNavi"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "remind_stalled" {
  count               = local.remind_watch ? 1 : 0
  alarm_name          = "${var.name}-job-stalled-zn-remind-p2"
  alarm_description   = "[P2] 期限提醒（zn-remind）24 小时没有做完一轮：提醒邮件没在排（worker 卡住了，或没在跑；docs/ops.md 12.7）"
  namespace           = "ZairyuNavi"
  metric_name         = aws_cloudwatch_log_metric_filter.remind_done[0].metric_transformation[0].name
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 24
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = local.job_missing
  alarm_actions       = local.p2
  ok_actions          = local.p2
  tags                = local.common_tags
}

resource "aws_cloudwatch_log_metric_filter" "hang" {
  for_each       = local.hang_alarms
  name           = "${var.name}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.ecs["worker"].name
  pattern        = each.value[0]
  metric_transformation {
    name          = "${var.name}-${each.key}"
    namespace     = "ZairyuNavi"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "hang" {
  for_each            = local.hang_alarms
  alarm_name          = "${var.name}-${each.key}-p2"
  alarm_description   = "[P2] ${each.value[1]}（docs/ops.md 12.7）"
  namespace           = "ZairyuNavi"
  metric_name         = aws_cloudwatch_log_metric_filter.hang[each.key].metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.p2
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
