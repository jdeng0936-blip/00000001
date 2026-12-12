# 离线的检查（假的 AWS provider，不连 AWS）：正式环境的根配置能 plan；没有域名不让过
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
  account_id  = "123456789012"
  domain_name = "navi.example.jp"
  image_tag   = "0123456789ab"
}

run "plan_ok" {
  command = plan
  assert {
    condition     = module.zairyu.region == "ap-northeast-1"
    error_message = "正式环境在东京"
  }
}

run "no_domain_refused" {
  command = plan
  variables {
    domain_name = ""
  }
  expect_failures = [var.domain_name]
}
