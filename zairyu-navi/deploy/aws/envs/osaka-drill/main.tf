# 大阪完整恢复演练（docs/ops.md 11.5“大阪完整恢复”）：用复制到大阪的自动备份，在大阪（ap-northeast-3）用同一个模块起一套。
# 密钥用正式环境在大阪的副本密钥（不依赖东京），镜像用复制到大阪的仓库。网页机、worker 先不起（个数 0），
# 按 11.5 第 3 步核对：不发信（outbox）、不跑定时任务（不起 worker，REMINDERS_ENABLED=0）。演练完 terraform destroy（不留最终快照）。
# 真的出事要在大阪恢复时也是这一份：把 web、worker 的个数改上去、配域名和证书（domain_name），DNS 指过来。
terraform {
  required_version = ">= 1.11.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.74.0"
    }
  }
  backend "s3" {}
}

locals {
  tags = { Project = "zairyu-navi", Environment = "drill", ManagedBy = "terraform", Ephemeral = "destroy-after-drill" }
}

provider "aws" {
  region              = "ap-northeast-3"
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = local.tags
  }
}

# 恢复出来的这一套不再往别处复制备份；模块要求有这个 provider，不在那边建东西
provider "aws" {
  alias               = "tokyo"
  region              = "ap-northeast-1"
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = local.tags
  }
}

module "zairyu" {
  source = "../../modules/zairyu"
  providers = {
    aws        = aws
    aws.backup = aws.tokyo
  }

  environment = "drill"
  name        = "zairyu-drill"
  vpc_cidr    = "10.42.0.0/16"

  availability_zones = ["ap-northeast-3a", "ap-northeast-3b"]
  nat_gateway_count  = 1

  create_kms_key = false
  kms_key_arn    = var.osaka_replica_key_arn

  db_instance_class        = var.db_instance_class
  db_multi_az              = false
  db_backup_retention_days = 1
  backup_replication       = false
  db_deletion_protection   = false
  db_apply_immediately     = true
  # 演练不开增强监控（不在大阪建区域共用的日志组 RDSOSMetrics）
  db_enhanced_monitoring = false
  db_restore_from = {
    source_automated_backups_arn = var.source_automated_backups_arn
    restore_time                 = var.restore_time
  }

  create_ecr           = false
  image_repository_url = var.image_repository_url
  service_image_tag    = var.service_image_tag
  image_tag            = var.image_tag

  web_desired_count    = var.web_desired_count
  worker_desired_count = 0

  assistant_enabled = false
  mail_sender       = "outbox"
  app_env = {
    REMINDERS_ENABLED = "0"
  }

  domain_name      = var.domain_name
  alb_internal     = var.domain_name == ""
  allow_plain_http = var.domain_name == ""
}
