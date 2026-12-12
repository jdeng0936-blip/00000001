variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id 是 12 位数字。"
  }
}

variable "service_image_tag" {
  description = "web、worker 的镜像 tag；空串时和 image_tag 一样（发布的两步见 docs/ops.md 12.3）"
  type        = string
  default     = ""
}

variable "image_tag" {
  description = "web、worker 的镜像（和正式环境同一个构建，推到压测环境自己的仓库）"
  type        = string
}

variable "loadtest_image_tag" {
  description = "压测工具的镜像（docker buildx build --target loadtest）"
  type        = string
}

variable "db_instance_class" {
  description = "按正式 1b 的规格；第 7 节第 4 步要内存比合成库（约 12 GB）小"
  type        = string
  default     = "db.m7g.large"
}

variable "web_desired_count" {
  description = "loadtest.sh 按步骤改（2 到 4）"
  type        = number
  default     = 0
}

variable "worker_desired_count" {
  type    = number
  default = 0
}
