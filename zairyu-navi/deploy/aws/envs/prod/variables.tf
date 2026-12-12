variable "account_id" {
  description = "AWS 账号（12 位数字）：provider 只在这个账号里动，配错账号时直接报错"
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id 是 12 位数字。"
  }
}

variable "domain_name" {
  description = "对外的域名（例如 navi.example.jp）。正式环境必填：没有域名就没有证书，不让 apply"
  type        = string
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$", var.domain_name))
    error_message = "domain_name 必填（正式环境只走 HTTPS），写小写的域名，例如 navi.example.jp。"
  }
}

variable "route53_zone_id" {
  description = "域名在 Route 53 时的托管区编号；在别家时留空，按输出手动加验证记录"
  type        = string
  default     = ""
}

variable "service_image_tag" {
  description = "web、worker 的镜像 tag；空串时和 image_tag 一样（发布的两步见 docs/ops.md 12.3）"
  type        = string
  default     = ""
}

variable "image_tag" {
  description = "镜像的 tag（git rev-parse --short=12 HEAD）"
  type        = string
}

variable "web_desired_count" {
  description = "第一次 apply 用 0；迁移做完后 2（两个可用区各一个）"
  type        = number
  default     = 0
}

variable "worker_desired_count" {
  description = "第一次 apply 用 0；迁移做完后 1"
  type        = number
  default     = 0
}

variable "db_instance_class" {
  description = "限量公开 db.t4g.medium；1b（约 10 万用户）db.m7g.large（价格见 docs/ops.md 第 12 节的表）"
  type        = string
  default     = "db.t4g.medium"
}

variable "nat_gateway_count" {
  description = "2：每个可用区一个（一个可用区出事另一个还能出网）；限量公开想省钱时可以 1"
  type        = number
  default     = 2
}

variable "mail_sender" {
  description = "邮件服务商定了以前是 outbox（邮件只留在库里，docs/handoff/owner-inputs.md 第 4 项）"
  type        = string
  default     = "outbox"
}

variable "app_env" {
  description = "非机密的环境变量（照 deploy/env.example：APP_URL、MAIL_FROM、MAIL_HTTP_URL、BILLING_PLANS、BILLING_BANK_TEXT、REMINDERS_ENABLED、AI_DAILY_USD 等）"
  type        = map(string)
  default     = {}
}

variable "alarm_emails_p1" {
  type    = list(string)
  default = []
}

variable "alarm_emails_p2" {
  type    = list(string)
  default = []
}

variable "monthly_budget_usd" {
  description = "AWS 每月花费的预算（美元），负责人定"
  type        = number
  default     = 0
}

variable "budget_emails" {
  type    = list(string)
  default = []
}

variable "github_repository" {
  description = "用 GitHub Actions 推镜像时的仓库（owner/name）；空串不建 OIDC 的角色"
  type        = string
  default     = ""
}
