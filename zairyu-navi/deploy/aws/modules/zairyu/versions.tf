# 在留导航的一整套 AWS 环境（docs/ops.md 第 12 节）。同一个模块给三个根配置用：
#   envs/prod        正式环境（东京；KMS 副本密钥和备份复制在大阪）
#   envs/loadtest    云上压测用的一次性环境（docs/loadtest-2026-12.md 第 7 节，用完 destroy）
#   envs/osaka-drill 大阪完整恢复演练（docs/ops.md 11.5：从复制到大阪的自动备份恢复一套）
# 两个 provider：aws（这一套所在的区域）和 aws.backup（备份复制的目标区域：正式环境是大阪；不复制时不在那边建任何东西）。
terraform {
  required_version = ">= 1.11.0"
  required_providers {
    aws = {
      source                = "hashicorp/aws"
      version               = "6.74.0"
      configuration_aliases = [aws.backup]
    }
  }
}
