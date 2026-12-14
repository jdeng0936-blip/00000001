# PITR 落后的检查（docs/ops.md 11.1“PITR 最新可恢复时间落后 15 分钟以上时 P1”、12.7、12.8 的费用）：backup_lag_check = true 时建
# （正式环境必须开，压测、演练不开）。CloudWatch 没有现成的指标（RDS 的指标里没有可恢复时间），所以东京放一个小 Lambda
# （deploy/aws/lambda/backup-lag），EventBridge 每 5 分钟叫一次：读主库的 LatestRestorableTime 和大阪的备份（复制的自动备份）
# 的 RestoreWindow.LatestTime，把“现在减去它”的秒数写成指标 ZairyuNavi/Backup（PrimaryRestoreLagSeconds、ReplicaRestoreLagSeconds）。
#   主库落后 15 分钟以上（3 次里有 2 次，或缺数据）→ P1：现在出事最多丢 15 分钟以上的数据（平常 5 分钟以内：事务日志每 5 分钟传一次）
#   大阪的落后 replica_lag_alarm_minutes（默认 60）以上（连续 3 次，或缺数据）→ P2：东京整个用不了时能恢复到的时刻变旧了
# 缺数据算告警（treat_missing_data = breaching）：函数自己出错、没权限、被删了也会叫。
# 只读这两个时间，不碰库里的数据；权限只到这一个实例、这一份复制的备份、这一个命名空间。

locals {
  lag_on   = var.backup_lag_check
  lag_name = "${var.name}-backup-lag"
  # 11.1 的要求：主库落后 15 分钟以上 P1（写死，不做成变量）
  pitr_lag_p1_seconds = 15 * 60
}

resource "aws_cloudwatch_log_group" "backup_lag" {
  #checkov:skip=CKV_AWS_338:日志最多 60 天（docs/ops.md 12.7），检查的结果只用来查问题
  count             = local.lag_on ? 1 : 0
  name              = "/aws/lambda/${local.lag_name}"
  retention_in_days = var.log_retention_days
  kms_key_id        = local.kms_key_arn
  tags              = local.common_tags
}

# Lambda 的执行角色。信任关系不加 aws:SourceAccount 的条件：Lambda 代入执行角色时带不带这个键没有核对到（带不上的话函数建不起来），
# 别的账号的函数本来就用不了这个账号的角色（要这个账号的 iam:PassRole）
resource "aws_iam_role" "backup_lag" {
  count = local.lag_on ? 1 : 0
  name  = local.lag_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
  tags = local.common_tags
}

data "aws_iam_policy_document" "backup_lag" {
  #checkov:skip=CKV_AWS_356:PutMetricData 没有资源级的权限（只能写 *），按 cloudwatch:namespace 限定
  count = local.lag_on ? 1 : 0
  statement {
    sid       = "OwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.backup_lag[0].arn}:*"]
  }
  statement {
    sid       = "ReadPrimary"
    actions   = ["rds:DescribeDBInstances"]
    resources = [aws_db_instance.main.arn]
  }
  # 大阪那份复制的备份（auto-backup 的 ARN）；授权时也可能对照来源实例，所以一起列上（都是只读）
  dynamic "statement" {
    for_each = var.backup_replication ? [1] : []
    content {
      sid       = "ReadReplicatedBackup"
      actions   = ["rds:DescribeDBInstanceAutomatedBackups"]
      resources = [aws_db_instance_automated_backups_replication.backup[0].id, aws_db_instance.main.arn]
    }
  }
  statement {
    sid       = "OwnMetrics"
    actions   = ["cloudwatch:PutMetricData"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["ZairyuNavi/Backup"]
    }
  }
}

resource "aws_iam_role_policy" "backup_lag" {
  count  = local.lag_on ? 1 : 0
  name   = "backup-lag"
  role   = aws_iam_role.backup_lag[0].id
  policy = data.aws_iam_policy_document.backup_lag[0].json
}

resource "aws_lambda_function" "backup_lag" {
  #checkov:skip=CKV_AWS_117:不放进 VPC：只调 RDS 和 CloudWatch 的 API（不连数据库），放进 VPC 反而要经 NAT
  #checkov:skip=CKV_AWS_116:不要死信队列：没跑成就是缺数据，告警按缺数据算（treat_missing_data = breaching）；过期的事件不重跑（event_invoke_config）
  #checkov:skip=CKV_AWS_173:环境变量里只有实例名、复制的备份的 ARN 和区域，没有机密（默认已由 AWS 的密钥加密）
  #checkov:skip=CKV_AWS_272:代码签名：包由仓库里的 build.mjs 打、和源码一起提交（test/deploy-aws-lambda.test.js 查一致），这么小的函数不另建签名的配置
  #checkov:skip=CKV_AWS_50:不开 X-Ray：一次两三个 API 调用，结果已经在日志和指标里
  count                          = local.lag_on ? 1 : 0
  function_name                  = local.lag_name
  description                    = "zairyu-navi: PITR lag of the primary and the Osaka replicated backup (docs/ops.md 12.7)"
  role                           = aws_iam_role.backup_lag[0].arn
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.handler"
  filename                       = local.lambda_zip["backup-lag"]
  source_code_hash               = filebase64sha256(local.lambda_zip["backup-lag"])
  memory_size                    = 128
  timeout                        = 30
  reserved_concurrent_executions = var.monitor_reserved_concurrency
  environment {
    variables = {
      DB_INSTANCE_ID     = aws_db_instance.main.identifier
      REPLICA_BACKUP_ARN = var.backup_replication ? aws_db_instance_automated_backups_replication.backup[0].id : ""
      REPLICA_REGION     = data.aws_region.backup.region
    }
  }
  logging_config {
    log_format            = "JSON"
    log_group             = aws_cloudwatch_log_group.backup_lag[0].name
    application_log_level = "INFO"
    system_log_level      = "WARN"
  }
  tags       = local.common_tags
  depends_on = [aws_iam_role_policy.backup_lag]
}

resource "aws_lambda_function_event_invoke_config" "backup_lag" {
  count                        = local.lag_on ? 1 : 0
  function_name                = aws_lambda_function.backup_lag[0].function_name
  maximum_event_age_in_seconds = 300
  maximum_retry_attempts       = 0
}

resource "aws_cloudwatch_event_rule" "backup_lag" {
  count               = local.lag_on ? 1 : 0
  name                = local.lag_name
  description         = "zairyu-navi PITR lag check, every 5 minutes"
  schedule_expression = "rate(5 minutes)"
  tags                = local.common_tags
}

resource "aws_cloudwatch_event_target" "backup_lag" {
  count = local.lag_on ? 1 : 0
  rule  = aws_cloudwatch_event_rule.backup_lag[0].name
  arn   = aws_lambda_function.backup_lag[0].arn
}

resource "aws_lambda_permission" "backup_lag" {
  count          = local.lag_on ? 1 : 0
  statement_id   = "ScheduleOnly"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.backup_lag[0].function_name
  principal      = "events.amazonaws.com"
  source_arn     = aws_cloudwatch_event_rule.backup_lag[0].arn
  source_account = local.account_id
}

# web 的个数是 0（第一次 apply、还没上线、库里还没有用户的数据）时两个告警只变状态、不发通知：刚建的库要等第一份备份才有可恢复时间
resource "aws_cloudwatch_metric_alarm" "pitr_lag" {
  count               = local.lag_on ? 1 : 0
  alarm_name          = "${var.name}-pitr-lag-p1"
  alarm_description   = "[P1] 数据库的时间点恢复落后 15 分钟以上（或检查没跑）：现在出事会丢 15 分钟以上的数据。先看检查的日志（/aws/lambda/${local.lag_name}），再看 RDS 的事件和 LatestRestorableTime（docs/ops.md 12.7）"
  namespace           = "ZairyuNavi/Backup"
  metric_name         = "PrimaryRestoreLagSeconds"
  dimensions          = local.db_dim
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.pitr_lag_p1_seconds
  treat_missing_data  = "breaching"
  actions_enabled     = var.web_desired_count > 0
  alarm_actions       = local.p1
  ok_actions          = local.p1
  tags                = local.common_tags
}

resource "aws_cloudwatch_metric_alarm" "replica_lag" {
  count               = local.lag_on && var.backup_replication ? 1 : 0
  alarm_name          = "${var.name}-osaka-backup-lag-p2"
  alarm_description   = "[P2] 复制到大阪的备份能恢复到的时刻落后 ${var.replica_lag_alarm_minutes} 分钟以上（或检查没跑）：东京整个用不了时会多丢数据。看检查的日志和大阪的 describe-db-instance-automated-backups（docs/ops.md 12.7）"
  namespace           = "ZairyuNavi/Backup"
  metric_name         = "ReplicaRestoreLagSeconds"
  dimensions          = local.db_dim
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.replica_lag_alarm_minutes * 60
  treat_missing_data  = "breaching"
  actions_enabled     = var.web_desired_count > 0
  alarm_actions       = local.p2
  ok_actions          = local.p2
  tags                = local.common_tags
}
