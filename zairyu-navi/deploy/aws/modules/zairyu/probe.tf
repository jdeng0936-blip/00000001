# 外部拨测（docs/ops.md 12.7 的“外部拨测”、12.8 的费用）：uptime_probe = true 时建（正式环境必须开，压测、演练不开）。
# 在 aws.backup 的区域（正式环境是大阪）放一个小 Lambda（deploy/aws/lambda/uptime-probe），EventBridge 每分钟叫一次，
# 不在 VPC 里、经公网像访问者一样打 https://<domain_name>/api/ready 和 /api/health：DNS、证书、ALB 的监听、东京整个区域的路坏了都算失败。
# 结果写成大阪的指标 ZairyuNavi/Probe（ProbeOk、ProbeLatencyMs），连续 3 分钟 /api/ready 不通（或函数自己没跑、缺数据）就发 P1。
# CloudWatch 的告警只能发给同一区域的 SNS 主题，所以大阪另有一个 P1 主题（大阪的副本密钥加密），订阅和东京的 P1 一样（alarm_emails_p1，各自要点确认）。
# 为什么不用别的（docs/ops.md 12.7）：Route 53 的健康检查最便宜，但它的指标只在 us-east-1，告警、SNS 主题、订阅的邮箱和加密的密钥都得放在 us-east-1，
# 和“数据都在日本”的做法不合；CloudWatch Synthetics 每分钟跑一次每月约 50 美元以上，另要放截图和 HAR 的 S3 桶、要跟着换运行时版本。
# 证书快到期另看 ACM 自己的指标 DaysToExpiry（东京，P2）：ACM 在到期前 60 天开始自动续期，剩不到 30 天说明续期卡住了（DNS 验证记录被删一类）。

locals {
  probe_on   = var.uptime_probe
  probe_name = "${var.name}-uptime-probe"
}

resource "aws_cloudwatch_log_group" "probe" {
  #checkov:skip=CKV_AWS_338:日志最多 60 天（docs/ops.md 12.7），拨测的结果只用来查问题
  count             = local.probe_on ? 1 : 0
  provider          = aws.backup
  name              = "/aws/lambda/${local.probe_name}"
  retention_in_days = var.log_retention_days
  kms_key_id        = local.backup_kms_key_arn
  tags              = local.common_tags
}

# Lambda 的执行角色。信任关系不加 aws:SourceAccount 的条件：Lambda 代入执行角色时带不带这个键没有核对到（带不上的话函数建不起来），
# 别的账号的函数本来就用不了这个账号的角色（要这个账号的 iam:PassRole）
resource "aws_iam_role" "probe" {
  count = local.probe_on ? 1 : 0
  name  = local.probe_name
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

# 只能写自己的日志组、只能往 ZairyuNavi/Probe 写指标（PutMetricData 不分资源，按命名空间限定）
data "aws_iam_policy_document" "probe" {
  #checkov:skip=CKV_AWS_356:PutMetricData 没有资源级的权限（只能写 *），按 cloudwatch:namespace 限定
  count = local.probe_on ? 1 : 0
  statement {
    sid       = "OwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.probe[0].arn}:*"]
  }
  statement {
    sid       = "OwnMetrics"
    actions   = ["cloudwatch:PutMetricData"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["ZairyuNavi/Probe"]
    }
  }
}

resource "aws_iam_role_policy" "probe" {
  count  = local.probe_on ? 1 : 0
  name   = "probe"
  role   = aws_iam_role.probe[0].id
  policy = data.aws_iam_policy_document.probe[0].json
}

resource "aws_lambda_function" "probe" {
  #checkov:skip=CKV_AWS_117:不放进 VPC：要从外面经公网打网站（放进 VPC 就要经 NAT，测不到“外面看得见”），也不碰任何内部的东西
  #checkov:skip=CKV_AWS_116:不要死信队列：没跑成就是缺数据，告警按缺数据算（treat_missing_data = breaching）；过期的事件不重跑（event_invoke_config）
  #checkov:skip=CKV_AWS_173:环境变量里只有网站的地址和超时，没有机密（默认已由 AWS 的密钥加密）
  #checkov:skip=CKV_AWS_272:代码签名：包由仓库里的 build.mjs 打、和源码一起提交（test/deploy-aws-lambda.test.js 查一致），这么小的函数不另建签名的配置
  #checkov:skip=CKV_AWS_50:不开 X-Ray：一次两个 HTTP 请求，结果已经在日志和指标里
  count                          = local.probe_on ? 1 : 0
  provider                       = aws.backup
  function_name                  = local.probe_name
  description                    = "zairyu-navi: outside-in check of /api/ready and /api/health (docs/ops.md 12.7)"
  role                           = aws_iam_role.probe[0].arn
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  handler                        = "index.handler"
  filename                       = local.lambda_zip["uptime-probe"]
  source_code_hash               = filebase64sha256(local.lambda_zip["uptime-probe"])
  memory_size                    = 128
  timeout                        = 30
  reserved_concurrent_executions = var.monitor_reserved_concurrency
  environment {
    variables = {
      PROBE_BASE_URL   = "https://${var.domain_name}"
      PROBE_TIMEOUT_MS = "10000"
    }
  }
  logging_config {
    log_format            = "JSON"
    log_group             = aws_cloudwatch_log_group.probe[0].name
    application_log_level = "INFO"
    system_log_level      = "WARN"
  }
  tags       = local.common_tags
  depends_on = [aws_iam_role_policy.probe]
}

# 没跑成不重跑、排久了的不跑（每分钟本来就有下一次；叠起来跑只会让指标的时间乱）
resource "aws_lambda_function_event_invoke_config" "probe" {
  count                        = local.probe_on ? 1 : 0
  provider                     = aws.backup
  function_name                = aws_lambda_function.probe[0].function_name
  maximum_event_age_in_seconds = 60
  maximum_retry_attempts       = 0
}

resource "aws_cloudwatch_event_rule" "probe" {
  count               = local.probe_on ? 1 : 0
  provider            = aws.backup
  name                = local.probe_name
  description         = "zairyu-navi uptime probe, every minute"
  schedule_expression = "rate(1 minute)"
  tags                = local.common_tags
}

resource "aws_cloudwatch_event_target" "probe" {
  count    = local.probe_on ? 1 : 0
  provider = aws.backup
  rule     = aws_cloudwatch_event_rule.probe[0].name
  arn      = aws_lambda_function.probe[0].arn
}

# 只让这一条定时规则叫这个函数
resource "aws_lambda_permission" "probe" {
  count          = local.probe_on ? 1 : 0
  provider       = aws.backup
  statement_id   = "ScheduleOnly"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.probe[0].function_name
  principal      = "events.amazonaws.com"
  source_arn     = aws_cloudwatch_event_rule.probe[0].arn
  source_account = local.account_id
}

# ==== 大阪的 P1 主题（告警只能发给同一区域的主题） ====
resource "aws_sns_topic" "probe_p1" {
  count             = local.probe_on ? 1 : 0
  provider          = aws.backup
  name              = "${var.name}-alarm-p1-probe"
  kms_master_key_id = local.backup_kms_key_arn
  tags              = local.common_tags
}

data "aws_iam_policy_document" "probe_topic" {
  count = local.probe_on ? 1 : 0
  statement {
    sid       = "PublishFromCloudWatch"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.probe_p1[0].arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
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
    resources = [aws_sns_topic.probe_p1[0].arn]
    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account_id}:root"]
    }
  }
}

resource "aws_sns_topic_policy" "probe_p1" {
  count    = local.probe_on ? 1 : 0
  provider = aws.backup
  arn      = aws_sns_topic.probe_p1[0].arn
  policy   = data.aws_iam_policy_document.probe_topic[0].json
}

resource "aws_sns_topic_subscription" "probe_p1" {
  for_each  = toset(local.probe_on ? var.alarm_emails_p1 : [])
  provider  = aws.backup
  topic_arn = aws_sns_topic.probe_p1[0].arn
  protocol  = "email"
  endpoint  = each.value
}

# 连续 3 分钟 /api/ready 不是 200 且 { ok: true }（或拨测自己没跑：缺数据算失败）→ P1。
# web 的个数是 0（第一次 apply、还没上线）时只变状态、不发通知（那时本来就打不开）
resource "aws_cloudwatch_metric_alarm" "probe_ready" {
  count               = local.probe_on ? 1 : 0
  provider            = aws.backup
  alarm_name          = "${var.name}-probe-ready-p1"
  alarm_description   = "[P1] 从外面（大阪）连续 3 分钟打不开 https://${var.domain_name}/api/ready：网站对访问者是停的（DNS、证书、ALB、东京的路或应用）。先看拨测的日志里每一项的状态码和出错的类别（docs/ops.md 12.7）"
  namespace           = "ZairyuNavi/Probe"
  metric_name         = "ProbeOk"
  dimensions          = { Site = var.domain_name, Check = "ready" }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  actions_enabled     = var.web_desired_count > 0
  alarm_actions       = [aws_sns_topic.probe_p1[0].arn]
  ok_actions          = [aws_sns_topic.probe_p1[0].arn]
  tags                = local.common_tags
}

# 证书剩不到 30 天（ACM 在到期前 60 天开始自动续期；还剩 30 天说明续期没成，通常是 DNS 验证记录被删了）→ P2（东京，ACM 每天给一个数）
resource "aws_cloudwatch_metric_alarm" "cert_expiry" {
  count               = local.probe_on ? 1 : 0
  alarm_name          = "${var.name}-cert-expiry-p2"
  alarm_description   = "[P2] ${var.domain_name} 的证书剩不到 30 天：ACM 的自动续期没成。看 ACM 控制台里证书的续期状态和 DNS 的验证记录（docs/ops.md 12.7）"
  namespace           = "AWS/CertificateManager"
  metric_name         = "DaysToExpiry"
  dimensions          = { CertificateArn = local.cert_arn }
  statistic           = "Minimum"
  period              = 86400
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = 30
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.p2
  ok_actions          = local.p2
  tags                = local.common_tags
}
