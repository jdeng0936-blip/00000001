# 离线的检查（假的 AWS provider，不连 AWS）：压测环境的根配置能 plan
mock_provider "aws" {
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

mock_provider "aws" {
  alias = "osaka"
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

variables {
  account_id         = "123456789012"
  image_tag          = "0123456789ab"
  loadtest_image_tag = "lt-0123456789ab"
}

run "plan_ok" {
  command = plan
  assert {
    condition     = module.zairyu.monitor_functions.uptime_probe == "" && module.zairyu.monitor_functions.backup_lag == "" && module.zairyu.alarm_topics.p1_probe == ""
    error_message = "压测环境没有外部拨测、PITR 落后的检查（也没有 worker 卡住的告警，docs/ops.md 12.7）"
  }
}
