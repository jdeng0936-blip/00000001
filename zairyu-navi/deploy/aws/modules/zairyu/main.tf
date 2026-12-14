data "aws_region" "current" {}
data "aws_region" "backup" {
  provider = aws.backup
}
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  azs        = var.availability_zones
  # 所有数据都留在日本：这一套和备份只能在东京、大阪
  japan = ["ap-northeast-1", "ap-northeast-3"]

  kms_key_arn = var.create_kms_key ? aws_kms_key.main[0].arn : var.kms_key_arn
  image_repo  = var.create_ecr ? aws_ecr_repository.app[0].repository_url : var.image_repository_url
  image       = "${local.image_repo}:${var.image_tag}"
  svc_image   = "${local.image_repo}:${var.service_image_tag != "" ? var.service_image_tag : var.image_tag}"
  lt_image    = "${local.image_repo}:${var.loadtest_image_tag}"
  loadtest    = var.loadtest_image_tag != ""

  # 证书：给了 certificate_arn 用它；给了 domain_name 建一张（DNS 验证）；都没给时没有 HTTPS（只有 allow_plain_http 的压测、演练能这样）
  https    = var.certificate_arn != "" || var.domain_name != ""
  cert_arn = var.certificate_arn != "" ? var.certificate_arn : (var.domain_name != "" ? aws_acm_certificate_validation.main[0].certificate_arn : "")

  port       = 8787
  stop_secs  = ceil(var.shutdown_timeout_ms / 1000) + 10
  keepalive  = (var.alb_idle_timeout + 10) * 1000
  db_name    = "zairyu"
  db_admin   = "zairyu_admin"
  ca_path    = "/etc/zairyu/rds-ca.pem"
  tls_params = "sslmode=verify-full&sslrootcert=${local.ca_path}"

  common_tags = merge(var.tags, { Project = "zairyu-navi", Environment = var.environment, ManagedBy = "terraform" })

  # 大阪（aws.backup 的区域）的副本密钥：拨测在大阪的日志组、P1 主题用它加密（只有建了副本时有）
  backup_kms_key_arn = length(aws_kms_replica_key.backup) > 0 ? aws_kms_replica_key.backup[0].arn : ""
  # 两个检查用的 Lambda 的包（deploy/aws/lambda/build.mjs 打的，和源码一起提交）
  lambda_zip = { for f in ["backup-lag", "uptime-probe"] : f => "${path.module}/../../lambda/${f}.zip" }
}

# 写错了的组合在 plan 时就停下（不等 apply 到一半）
check "placement" {
  assert {
    condition     = contains(local.japan, local.region) && contains(local.japan, data.aws_region.backup.region)
    error_message = "这一套和备份都只能在东京（ap-northeast-1）或大阪（ap-northeast-3）：数据不出日本。"
  }
}

resource "terraform_data" "guards" {
  input = var.environment
  lifecycle {
    precondition {
      condition     = contains(local.japan, local.region) && contains(local.japan, data.aws_region.backup.region)
      error_message = "这一套和备份都只能在东京（ap-northeast-1）或大阪（ap-northeast-3）：数据不出日本。"
    }
    precondition {
      condition     = !var.backup_replication || data.aws_region.backup.region != local.region
      error_message = "备份要复制到另一个区域（aws.backup 不能和这一套在同一个区域）。"
    }
    precondition {
      condition     = var.environment != "prod" || (var.db_multi_az && var.db_deletion_protection && var.backup_replication && var.db_backup_retention_days == 14 && !var.allow_plain_http && !var.alb_internal && var.alb_xff_mode == "append" && !var.fake_llm && local.https)
      error_message = "正式环境（prod）必须：多可用区、删除保护、备份保留 14 天并复制到大阪、对外的 ALB 有证书（domain_name 或 certificate_arn）、80 只跳 443、X-Forwarded-For 用 append、不用假模型。"
    }
    precondition {
      condition     = !var.fake_llm || (var.environment == "loadtest" && !var.assistant_enabled && var.mail_sender == "outbox")
      error_message = "fake_llm（压测用的假模型）只能在 environment=loadtest、assistant_enabled=false、mail_sender=outbox 时开（src/fake-llm.js 也会拒绝）。"
    }
    precondition {
      condition     = local.https || (var.allow_plain_http && var.alb_internal)
      error_message = "没有证书（domain_name、certificate_arn 都没给）时只能是只在 VPC 里的 ALB（alb_internal=true）并且 allow_plain_http=true（压测、演练）。"
    }
    precondition {
      condition     = alltrue([for z in var.availability_zones : startswith(z, local.region)])
      error_message = "availability_zones 要是这一套所在区域的可用区。"
    }
    precondition {
      condition     = var.create_kms_key || var.kms_key_arn != ""
      error_message = "create_kms_key=false 时要给 kms_key_arn。"
    }
    precondition {
      condition     = var.create_ecr || var.image_repository_url != ""
      error_message = "create_ecr=false 时要给 image_repository_url。"
    }
    precondition {
      condition     = var.alb_xff_mode == "append" || var.environment == "loadtest"
      error_message = "alb_xff_mode=preserve 只给压测环境（客户端带的 X-Forwarded-For 原样转给应用，限流的地址可以伪造）。"
    }
    precondition {
      condition     = var.environment != "prod" || (var.uptime_probe && var.backup_lag_check && var.job_stall_alarms)
      error_message = "正式环境（prod）必须开外部拨测（uptime_probe）、PITR 落后的检查（backup_lag_check）和 worker 卡住的告警（job_stall_alarms）。"
    }
    precondition {
      condition     = !var.uptime_probe || (var.domain_name != "" && local.https && var.backup_replication && var.create_kms_key)
      error_message = "uptime_probe 要 domain_name（拨测打 https://<domain_name>/api/ready）和大阪的副本密钥（backup_replication=true、create_kms_key=true）：拨测放在另一个区域跑，东京整个出事时也叫得出来。"
    }
    precondition {
      condition     = var.deregistration_delay + var.shutdown_timeout_ms / 1000 >= 120 || var.environment != "prod"
      error_message = "正式环境：deregistration_delay 加 SHUTDOWN_TIMEOUT_MS 要不短于助手一轮的最长时间 120 秒。"
    }
  }
}
