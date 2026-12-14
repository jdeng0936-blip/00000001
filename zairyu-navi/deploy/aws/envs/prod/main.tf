# 正式环境：东京（ap-northeast-1）。大阪（ap-northeast-3）只放 KMS 的副本密钥、自动备份的复制和镜像的复制。
# 步骤见 docs/ops.md 第 12 节。状态放在 deploy/aws/bootstrap 建的 S3 桶里（backend.hcl，照 backend.hcl.example 写）：
#   terraform init -backend-config=backend.hcl
#   terraform apply -var-file=prod.tfvars
terraform {
  required_version = ">= 1.11.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.74.0"
    }
  }
  # 桶名、密钥等写在 backend.hcl（不进仓库也行，里面没有机密）
  backend "s3" {}
}

locals {
  tags = { Project = "zairyu-navi", Environment = "prod", ManagedBy = "terraform" }
}

provider "aws" {
  region              = "ap-northeast-1"
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = local.tags
  }
}

provider "aws" {
  alias               = "osaka"
  region              = "ap-northeast-3"
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = local.tags
  }
}

module "zairyu" {
  source = "../../modules/zairyu"
  providers = {
    aws        = aws
    aws.backup = aws.osaka
  }

  environment = "prod"
  name        = "zairyu-prod"

  availability_zones = ["ap-northeast-1a", "ap-northeast-1c"]
  nat_gateway_count  = var.nat_gateway_count

  # 数据库：多可用区、14 天、复制到大阪 14 天、删除保护（隐私政策第 8 条、docs/ops.md 11.1）
  db_instance_class        = var.db_instance_class
  db_multi_az              = true
  db_allocated_storage     = 50
  db_max_allocated_storage = 200
  db_max_connections       = 200
  db_backup_retention_days = 14
  backup_replication       = true
  db_deletion_protection   = true
  db_apply_immediately     = false

  service_image_tag      = var.service_image_tag
  image_tag              = var.image_tag
  ecr_replication_region = "ap-northeast-3"

  web_cpu              = 1024
  web_memory           = 2048
  web_desired_count    = var.web_desired_count
  worker_desired_count = var.worker_desired_count

  app_env           = var.app_env
  assistant_enabled = true
  mail_sender       = var.mail_sender

  # 对外：必须有证书（没有就 apply 不过去），80 只跳 443
  domain_name             = var.domain_name
  route53_zone_id         = var.route53_zone_id
  alb_internal            = false
  allow_plain_http        = false
  alb_xff_mode            = "append"
  alb_deletion_protection = true

  # 外部拨测（大阪）、PITR 落后、worker 卡住（docs/ops.md 12.7；正式环境必须开，guards 查）
  uptime_probe     = true
  backup_lag_check = true
  job_stall_alarms = true

  alarm_emails_p1    = var.alarm_emails_p1
  alarm_emails_p2    = var.alarm_emails_p2
  monthly_budget_usd = var.monthly_budget_usd
  budget_emails      = var.budget_emails

  github_repository = var.github_repository
}
