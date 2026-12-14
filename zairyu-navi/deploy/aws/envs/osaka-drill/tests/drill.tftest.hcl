# 离线的检查（假的 AWS provider，不连 AWS）：大阪恢复演练的根配置能 plan（大阪，用副本密钥、复制过来的镜像和备份）
mock_provider "aws" {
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

mock_provider "aws" {
  alias = "tokyo"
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

variables {
  account_id                   = "123456789012"
  osaka_replica_key_arn        = "arn:aws:kms:ap-northeast-3:123456789012:key/mrk-00000000000000000000000000000000"
  source_automated_backups_arn = "arn:aws:rds:ap-northeast-3:123456789012:auto-backup:ab-example"
  image_repository_url         = "123456789012.dkr.ecr.ap-northeast-3.amazonaws.com/zairyu-prod"
  image_tag                    = "0123456789ab"
  restore_time                 = "2027-03-01T05:00:00Z"
}

run "plan_ok" {
  command = plan
  assert {
    condition     = module.zairyu.region == "ap-northeast-3" && module.zairyu.kms_key_arn == var.osaka_replica_key_arn
    error_message = "演练在大阪，用大阪的副本密钥"
  }
  assert {
    condition     = module.zairyu.monitor_functions.uptime_probe == "" && module.zairyu.monitor_functions.backup_lag == "" && module.zairyu.alarm_topics.p1_probe == ""
    error_message = "演练环境没有外部拨测、PITR 落后的检查（也没有 worker 卡住的告警）"
  }
}
