# 一把客户管理的多区域密钥加密这一套的全部数据：RDS 的存储和自动备份、Performance Insights、Secrets Manager、CloudWatch Logs、SNS、ECR。
# 正式环境在大阪建它的副本（aws_kms_replica_key）：复制到大阪的自动备份用副本加密，大阪那边不依赖东京就能解开（docs/ops.md 11.1、11.5）。
# 删除密钥要等 30 天（deletion_window_in_days）；正式环境不要删，删了备份就再也解不开。

# 密钥策略：账号（经 IAM 授权）可以管；CloudWatch Logs 可以加密本账号、本区域的日志组；CloudWatch 告警和 RDS 的事件能往加密的 SNS 主题发。
# 只写真的在用的服务：预算的通知直接发邮件（不经 SNS）；EventBridge 的定时规则只叫两个检查用的 Lambda（probe.tf、backup_lag.tf，
# 不往 SNS 发、不碰加密的东西），所以 budgets、events.amazonaws.com 不在这里（test/deploy-aws.test.js 查）
data "aws_iam_policy_document" "kms" {
  #checkov:skip=CKV_AWS_356:这是密钥策略，Resource 的 * 指这把密钥自己
  #checkov:skip=CKV_AWS_111:同上（密钥策略），服务的权限按 SourceAccount 和加密上下文限定
  #checkov:skip=CKV_AWS_109:同上（密钥策略的账号管理员一条是 AWS 的默认写法）
  for_each = toset([local.region, data.aws_region.backup.region])

  statement {
    sid       = "AccountAdmin"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account_id}:root"]
    }
  }

  statement {
    sid       = "CloudWatchLogs"
    actions   = ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["logs.${each.key}.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "kms:EncryptionContext:aws:logs:arn"
      values   = ["arn:${local.partition}:logs:${each.key}:${local.account_id}:log-group:*"]
    }
  }

  statement {
    sid       = "AlarmsAndRdsEventsToSns"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey*"]
    resources = ["*"]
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
}

resource "aws_kms_key" "main" {
  count                   = var.create_kms_key ? 1 : 0
  description             = "${var.name}: RDS, backups, secrets, logs (multi-region primary)"
  multi_region            = true
  enable_key_rotation     = true
  rotation_period_in_days = 365
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.kms[local.region].json
  tags                    = local.common_tags
}

resource "aws_kms_alias" "main" {
  count         = var.create_kms_key ? 1 : 0
  name          = "alias/${var.name}"
  target_key_id = aws_kms_key.main[0].key_id
}

# 大阪的副本密钥（只在复制备份时建）
resource "aws_kms_replica_key" "backup" {
  count                   = var.create_kms_key && var.backup_replication ? 1 : 0
  provider                = aws.backup
  description             = "${var.name}: replica for cross-region RDS automated backups"
  primary_key_arn         = aws_kms_key.main[0].arn
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.kms[data.aws_region.backup.region].json
  tags                    = local.common_tags
}

resource "aws_kms_alias" "backup" {
  count         = var.create_kms_key && var.backup_replication ? 1 : 0
  provider      = aws.backup
  name          = "alias/${var.name}"
  target_key_id = aws_kms_replica_key.backup[0].key_id
}
