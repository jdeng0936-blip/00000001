# 云上压测用的一次性环境（docs/loadtest-2026-12.md 第 7 节；步骤是 deploy/aws/loadtest.sh）：和正式环境同一个模块，
# 规格按“正式的样子”（数据库 db.m7g.large，内存比 100 万用户的合成库小），但单可用区、备份 1 天不复制、没有删除保护、
# ALB 只在 VPC 里（发压的任务在同一个 VPC，不对外、不经 NAT）、没有证书走 80。
# 助手用假模型（LOADTEST_FAKE_LLM=1，不调用真实的模型，没有 ANTHROPIC_API_KEY），邮件只进库里的发件箱。
# 用完：./loadtest.sh teardown（terraform destroy，库、日志、镜像一起删）。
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
  tags = { Project = "zairyu-navi", Environment = "loadtest", ManagedBy = "terraform", Ephemeral = "destroy-after-loadtest" }
}

provider "aws" {
  region              = "ap-northeast-1"
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = local.tags
  }
}

# 不复制备份，模块里不会在大阪建任何东西；只是模块要求有这个 provider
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

  environment        = "loadtest"
  name               = "zairyu-lt"
  vpc_cidr           = "10.41.0.0/16"
  availability_zones = ["ap-northeast-1a", "ap-northeast-1c"]
  nat_gateway_count  = 1

  db_instance_class        = var.db_instance_class
  db_multi_az              = false
  db_allocated_storage     = 100
  db_max_allocated_storage = 200
  db_max_connections       = 400
  db_backup_retention_days = 1
  backup_replication       = false
  db_deletion_protection   = false
  db_apply_immediately     = true
  # 增强监控的日志组 RDSOSMetrics 一个区域只有一个，归正式环境（压测看 CloudWatch 的 RDS 指标就够）
  db_enhanced_monitoring = false

  service_image_tag  = var.service_image_tag
  image_tag          = var.image_tag
  loadtest_image_tag = var.loadtest_image_tag

  web_cpu              = 1024
  web_memory           = 2048
  web_desired_count    = var.web_desired_count
  worker_desired_count = var.worker_desired_count

  assistant_enabled = false
  fake_llm          = true
  mail_sender       = "outbox"
  app_env = {
    # 假模型不花钱：全站每天的句数和金额上限放到最大，不然连着跑几轮以后助手全是 429（量不到），和 tools/loadtest.js --serve 一样
    CHAT_DAILY_MAX = "1000000"
    AI_DAILY_USD   = "1000000"
    AI_MONTHLY_USD = "10000000"
    FAKE_LLM_MS    = "800"
    # 第 7 节第 5 步：提醒那一小时的样子（pg-boss 的 zn-remind 队列）
    REMINDERS_ENABLED = "1"
  }

  alb_internal     = true
  allow_plain_http = true
  # 发压的程序给每个请求带一个假的来源地址（X-Forwarded-For: 10.x.x.x），ALB 原样转过去，按来源地址的限流才和真实的多用户一样分散
  alb_xff_mode = "preserve"
}
