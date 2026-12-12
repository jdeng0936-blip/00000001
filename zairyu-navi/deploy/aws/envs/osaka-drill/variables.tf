variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id 是 12 位数字。"
  }
}

variable "osaka_replica_key_arn" {
  description = "正式环境的输出 kms_replica_key_arn（大阪的副本密钥）"
  type        = string
  validation {
    condition     = can(regex("^arn:aws:kms:ap-northeast-3:", var.osaka_replica_key_arn))
    error_message = "要大阪（ap-northeast-3）的副本密钥。"
  }
}

variable "source_automated_backups_arn" {
  description = "复制到大阪的自动备份（正式环境的输出 db_backup_replication_arn，或 aws rds describe-db-instance-automated-backups --region ap-northeast-3）"
  type        = string
}

variable "restore_time" {
  description = "恢复到的时刻（RFC3339，UTC，例如 2027-03-01T05:00:00Z）；空串用最新能恢复到的时刻"
  type        = string
  default     = ""
}

variable "image_repository_url" {
  description = "复制到大阪的镜像仓库（<账号>.dkr.ecr.ap-northeast-3.amazonaws.com/zairyu-prod）"
  type        = string
}

variable "service_image_tag" {
  description = "web、worker 的镜像 tag；空串时和 image_tag 一样（发布的两步见 docs/ops.md 12.3）"
  type        = string
  default     = ""
}

variable "image_tag" {
  type = string
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "web_desired_count" {
  description = "核对时 1"
  type        = number
  default     = 0
}

variable "domain_name" {
  description = "演练留空（只在 VPC 里，走 80）；真的切到大阪时填正式的域名"
  type        = string
  default     = ""
}
