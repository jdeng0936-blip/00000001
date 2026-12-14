# ==== 这一套是什么 ====

variable "environment" {
  description = "环境：prod（正式）、loadtest（压测，用完删）、drill（恢复演练，用完删）。任务里的 DEPLOY_ENV 就是它"
  type        = string
  validation {
    condition     = contains(["prod", "loadtest", "drill"], var.environment)
    error_message = "environment 只能是 prod、loadtest、drill。"
  }
}

variable "name" {
  description = "资源名字的前缀（例如 zairyu-prod）：小写字母、数字、横线，3 到 24 个字符"
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,23}$", var.name))
    error_message = "name 只能是小写字母开头的 3 到 24 个小写字母、数字、横线。"
  }
}

# ==== 网络 ====

variable "vpc_cidr" {
  description = "VPC 的地址段（/16）。三种子网各两个可用区，从里面按 /20 切"
  type        = string
  default     = "10.40.0.0/16"
}

variable "availability_zones" {
  description = "用哪两个可用区（写死，不随 AWS 加可用区而变，免得子网被重建）。东京 [\"ap-northeast-1a\", \"ap-northeast-1c\"]，大阪 [\"ap-northeast-3a\", \"ap-northeast-3b\"]（待核实账号里能用哪几个）"
  type        = list(string)
  validation {
    condition     = length(var.availability_zones) == 2 && length(distinct(var.availability_zones)) == 2
    error_message = "availability_zones 要两个不同的可用区。"
  }
}

variable "nat_gateway_count" {
  description = "NAT 网关几个：每个可用区一个（2，一个可用区出事另一个还能出网）或只要一个（1，省钱）。任务在私有子网，取镜像、读密钥、调 Anthropic、写日志都经它出去"
  type        = number
  default     = 2
  validation {
    condition     = contains([1, 2], var.nat_gateway_count)
    error_message = "nat_gateway_count 只能是 1 或 2。"
  }
}

# ==== 密钥（KMS） ====

variable "create_kms_key" {
  description = "true：建一把多区域的客户管理密钥（这一套所在区域是主密钥），backup_replication 打开时在备份区域建它的副本。false：用 kms_key_arn 给的（大阪演练用正式环境在大阪的副本密钥）"
  type        = bool
  default     = true
}

variable "kms_key_arn" {
  description = "create_kms_key=false 时用的密钥（必须在这一套所在的区域）"
  type        = string
  default     = ""
}

# ==== 数据库（RDS PostgreSQL 16，docs/ops.md 11.1） ====

variable "db_instance_class" {
  description = "数据库实例的规格（例如限量公开 db.t4g.medium，1b db.m7g.large）"
  type        = string
}

variable "db_multi_az" {
  description = "多可用区（主备自动切换）。正式环境必须开"
  type        = bool
}

variable "db_allocated_storage" {
  description = "存储（GB，gp3）"
  type        = number
  default     = 50
}

variable "db_max_allocated_storage" {
  description = "存储自动扩容的上限（GB）"
  type        = number
  default     = 200
}

variable "db_max_connections" {
  description = "max_connections（参数组里写死，告警的 80% 按它算；docs/ops.md 11.2 的公式算出的合计要不超过它的 0.8）"
  type        = number
  default     = 200
}

variable "db_backup_retention_days" {
  description = "自动备份和时间点恢复保留几天。隐私政策第 8 条“备份最长保留 14 天”：1 到 14"
  type        = number
  validation {
    condition     = var.db_backup_retention_days >= 1 && var.db_backup_retention_days <= 14
    error_message = "db_backup_retention_days 只能是 1 到 14（隐私政策第 8 条：备份最长保留 14 天）。"
  }
}

variable "backup_replication" {
  description = "把自动备份复制到 aws.backup 的区域（正式环境：大阪），保留天数和 db_backup_retention_days 一样"
  type        = bool
  default     = false
}

variable "db_deletion_protection" {
  description = "删除保护（正式环境必须开；压测和演练关，用完能删）"
  type        = bool
}

variable "db_apply_immediately" {
  description = "改数据库的设置时马上生效（false：等维护窗口）"
  type        = bool
  default     = false
}

variable "db_backup_window" {
  description = "每天自动备份的时间（UTC）。默认 16:30-17:00 UTC = 日本时间 1:30-2:00"
  type        = string
  default     = "16:30-17:00"
}

variable "db_maintenance_window" {
  description = "维护窗口（UTC）。默认周一 18:00-19:00 UTC = 日本时间周二 3:00-4:00（docs/ops.md 11.1）"
  type        = string
  default     = "mon:18:00-mon:19:00"
}

variable "db_enhanced_monitoring" {
  description = "RDS 增强监控（每 60 秒的操作系统指标）。开的环境同时建区域共用的日志组 RDSOSMetrics（加密、14 天）：同一个账号、同一个区域只能有一个环境开（正式环境开；压测、演练关）"
  type        = bool
  default     = true
}

variable "db_extended_support" {
  description = "标准支持结束后进 RDS 的延长支持（另收费）。默认 false：不进，标准支持结束前自己升大版本（docs/ops.md 12.7）"
  type        = bool
  default     = false
}

variable "db_restore_from" {
  description = "从自动备份做时间点恢复（大阪演练、同区 PITR 演练）：source_automated_backups_arn（复制到这一区域的自动备份）或 source_db_identifier（同区的实例），restore_time（RFC3339，空串用最新能恢复到的时刻）。null：建新的空库"
  type = object({
    source_automated_backups_arn = optional(string, "")
    source_db_identifier         = optional(string, "")
    restore_time                 = optional(string, "")
  })
  default = null
}

# ==== 镜像（ECR） ====

variable "create_ecr" {
  description = "建这一套自己的镜像仓库。false：用 image_repository_url 给的（大阪演练用正式环境复制到大阪的仓库）"
  type        = bool
  default     = true
}

variable "image_repository_url" {
  description = "create_ecr=false 时的镜像仓库地址（<账号>.dkr.ecr.<区域>.amazonaws.com/<名字>）"
  type        = string
  default     = ""
}

variable "ecr_replication_region" {
  description = "镜像复制到哪个区域（正式环境：ap-northeast-3，大阪恢复时有镜像可用）。空串不复制。这是整个账号的设置，一个账号只能有一处设"
  type        = string
  default     = ""
}

variable "image_tag" {
  description = "一次性任务（迁移、建账号）用的镜像 tag，也是 web、worker 的默认（git 的前 12 位提交号；仓库的 tag 不可改写）。第一次 apply 时还没有镜像也可以，服务的个数先是 0"
  type        = string
}

variable "service_image_tag" {
  description = "web、worker 用的镜像 tag；空串时和 image_tag 一样。发布时先只改 image_tag（迁移的任务定义换成新镜像）、跑迁移，再改这个（服务滚动换新），docs/ops.md 12.3"
  type        = string
  default     = ""
}

variable "loadtest_image_tag" {
  description = "压测工具的镜像 tag（docker buildx build --target loadtest 推的）。空串不建压测用的任务定义"
  type        = string
  default     = ""
}

# ==== 计算（ECS Fargate） ====

variable "cpu_architecture" {
  description = "ARM64（Graviton，同样的规格比 X86_64 便宜约两成；依赖 pg、pg-boss 都是纯 JS）或 X86_64。镜像要按它构建（docker buildx --platform linux/arm64）"
  type        = string
  default     = "ARM64"
  validation {
    condition     = contains(["ARM64", "X86_64"], var.cpu_architecture)
    error_message = "cpu_architecture 只能是 ARM64 或 X86_64。"
  }
}

variable "web_cpu" {
  description = "每个 web 任务的 CPU（1024 = 1 vCPU）。Node 是单线程，1 vCPU 够一个进程用满"
  type        = number
  default     = 1024
}

variable "web_memory" {
  description = "每个 web 任务的内存（MiB）"
  type        = number
  default     = 2048
}

variable "web_desired_count" {
  description = "web 任务几个。第一次 apply 设 0（还没有镜像、密钥还没填），迁移做完再改成 2（两个可用区各一个）"
  type        = number
  default     = 0
}

variable "worker_cpu" {
  type    = number
  default = 512
}

variable "worker_memory" {
  type    = number
  default = 1024
}

variable "worker_desired_count" {
  description = "worker（pg-boss 的工作者，node src/jobs.js）几个。0 或 1 起（多个也只跑一次，docs/ops.md 11.3）"
  type        = number
  default     = 0
}

variable "shutdown_timeout_ms" {
  description = "SHUTDOWN_TIMEOUT_MS：收到 SIGTERM 后最多等手上的请求多久。容器的 stopTimeout 比它多 10 秒"
  type        = number
  default     = 25000
  validation {
    condition     = var.shutdown_timeout_ms >= 1000 && var.shutdown_timeout_ms <= 110000
    error_message = "shutdown_timeout_ms 要在 1000 到 110000 之间（Fargate 的 stopTimeout 最多 120 秒，要留 10 秒）。"
  }
}

variable "deregistration_delay" {
  description = "ALB 摘下一个任务后等多少秒再让 ECS 发 SIGTERM。加上 SHUTDOWN_TIMEOUT_MS 要不短于助手一轮的最长时间（src/assistant.js 的 CHAT_DEADLINE_MS，120 秒），发版时正在答的那一句才答得完"
  type        = number
  default     = 100
}

variable "app_env" {
  description = "给 web 和 worker 的非机密环境变量（照 deploy/env.example，例如 APP_URL、MAIL_FROM、MAIL_HTTP_URL、BILLING_*、REMINDERS_ENABLED、AI_*）。机密的（连接串、令牌、key、发信密码）不能放这里，放 Secrets Manager"
  type        = map(string)
  default     = {}
  validation {
    condition = length(setintersection(keys(var.app_env), [
      "DATABASE_URL", "MIGRATOR_URL", "PGBOSS_MIGRATE_URL", "APP_DATABASE_URL", "ADMIN_URL", "PGPASSWORD", "ANTHROPIC_API_KEY", "ADMIN_TOKENS", "ADMIN_TOKEN", "MAIL_HTTP_KEY", "SMTP_PASS",
      "DEPLOY_ENV", "TRUST_PROXY", "PROXY_REQUEST_ID", "PORT", "JOBS_IN_WEB", "PG_MIGRATE", "SHUTDOWN_TIMEOUT_MS", "KEEPALIVE_TIMEOUT_MS", "PG_ALLOW_INSECURE", "LOADTEST_FAKE_LLM", "NODE_ENV", "MAIL_SENDER", "LOG_REQUESTS",
    ])) == 0
    error_message = "app_env 里不能有机密（连接串、令牌、key、发信密码：放 Secrets Manager），也不能改由部署方式决定的那几项（DEPLOY_ENV、TRUST_PROXY、PORT、JOBS_IN_WEB、PG_MIGRATE、SHUTDOWN_TIMEOUT_MS、KEEPALIVE_TIMEOUT_MS、LOADTEST_FAKE_LLM、MAIL_SENDER、LOG_REQUESTS 等，用模块的变量）。"
  }
  # 能绕过“连数据库一律 verify-full”的：NODE_TLS_REJECT_UNAUTHORIZED=0（Node 不再校验证书，应用的检查只看连接串，看不出来）、
  # NODE_OPTIONS（换掉镜像里的设置、预先加载别的代码）、NODE_EXTRA_CA_CERTS 一类的 NODE_*；libpq 风格的 PGHOST、PGSSLMODE、PGSSLROOTCERT 等
  # （PG 后面直接跟大写字母、没有下划线的；应用自己的 PG_POOL_MAX、PG_SCHEMA、PGBOSS_SCHEMA 不受影响）；OpenSSL 的 OPENSSL_*、SSL_CERT_*
  validation {
    condition     = alltrue([for k in keys(var.app_env) : !can(regex("^(NODE_.*|PG[A-Z]+|OPENSSL_.*|SSL_CERT_.*)$", k))])
    error_message = "app_env 里不能有 NODE_*（例如 NODE_TLS_REJECT_UNAUTHORIZED、NODE_OPTIONS、NODE_EXTRA_CA_CERTS）、PGHOST、PGSSLMODE 一类的 PG 变量、OPENSSL_*、SSL_CERT_*：它们能绕过连数据库的 verify-full。"
  }
}

variable "assistant_enabled" {
  description = "建 ANTHROPIC_API_KEY 的密钥并交给 web（正式环境 true；压测环境 false，用假模型）"
  type        = bool
  default     = true
}

variable "fake_llm" {
  description = "压测用的假模型（LOADTEST_FAKE_LLM=1，src/fake-llm.js）。只有 environment=loadtest 能开"
  type        = bool
  default     = false
}

variable "mail_sender" {
  description = "MAIL_SENDER：outbox（不发信，邮件只留在库里；服务商还没选定时）、http、smtp。http 时建 MAIL_HTTP_KEY 的密钥，smtp 时建 SMTP_PASS 的"
  type        = string
  default     = "outbox"
  validation {
    condition     = contains(["outbox", "http", "smtp"], var.mail_sender)
    error_message = "mail_sender 只能是 outbox、http、smtp。"
  }
}

variable "smtp_port" {
  description = "mail_sender=smtp 时任务出网要放行的端口（465 或 587）"
  type        = number
  default     = 465
}

# ==== 负载均衡（ALB） ====

variable "alb_internal" {
  description = "ALB 只在 VPC 里（压测、演练：发压的任务在同一个 VPC 里，不对外，不经 NAT）。正式环境 false"
  type        = bool
  default     = false
}

variable "allow_plain_http" {
  description = "没有证书时 80 端口直接转给应用（只给压测、演练的内部 ALB）。正式环境必须 false：80 只跳到 443，没有证书不让 apply"
  type        = bool
  default     = false
}

variable "domain_name" {
  description = "对外的域名（例如 navi.example.jp）：建 ACM 证书（DNS 验证）。和 certificate_arn 二选一"
  type        = string
  default     = ""
}

variable "route53_zone_id" {
  description = "域名在 Route 53 时给它的托管区编号：验证证书的 CNAME 和指向 ALB 的记录自动建。空串：DNS 在别家，按输出的验证记录手动加"
  type        = string
  default     = ""
}

variable "certificate_arn" {
  description = "已经有的 ACM 证书（同一区域）。和 domain_name 二选一"
  type        = string
  default     = ""
}

variable "alb_deletion_protection" {
  type    = bool
  default = false
}

variable "alb_xff_mode" {
  description = "ALB 怎么处理 X-Forwarded-For。append（正式环境必须）：把连接的对端地址追加在最后，应用（TRUST_PROXY=1）取最后一段，客户端伪造不了。preserve：原样转（只给压测：发压的程序按假的来源地址分散限流）"
  type        = string
  default     = "append"
  validation {
    condition     = contains(["append", "preserve"], var.alb_xff_mode)
    error_message = "alb_xff_mode 只能是 append 或 preserve。"
  }
}

variable "alb_idle_timeout" {
  description = "ALB 的空闲超时（秒）。助手一轮最长 120 秒、中间不发字节，要比它长；应用的 KEEPALIVE_TIMEOUT_MS 再比这个长 10 秒"
  type        = number
  default     = 150
}

# ==== 日志 ====

variable "log_retention_days" {
  description = "CloudWatch Logs 保留天数。请求日志里有截短的来源地址，隐私政策第 2 条写的是 90 天；CloudWatch 到期后最多还要约 3 天才删（待核实），所以取 60（再长一档就是 90，会超）"
  type        = number
  default     = 60
  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60], var.log_retention_days)
    error_message = "log_retention_days 只能取 CloudWatch 允许的值里不超过 60 的（1、3、5、7、14、30、60）：90 加上删除的延迟会超过隐私政策的 90 天。"
  }
}

# ==== 告警和预算 ====

variable "alarm_emails_p1" {
  description = "P1 告警（网站打不开、数据可能丢失）发到的邮箱。订阅要对方点确认邮件"
  type        = list(string)
  default     = []
}

variable "alarm_emails_p2" {
  description = "P2 告警（队列、慢、快满了）发到的邮箱"
  type        = list(string)
  default     = []
}

# 下面三样（docs/ops.md 12.7 的“外部拨测”“PITR 落后”“worker 卡住”）只给正式环境开（main.tf 的 guards：prod 必须都开）；
# 压测、演练不开（不建这些资源和告警，也就不会半夜叫人）

variable "uptime_probe" {
  description = "外部拨测：在 aws.backup 的区域（正式环境是大阪，和网站不在同一个区域）每分钟经公网打 https://<domain_name>/api/ready 和 /api/health，连续 3 分钟不通叫 P1（大阪另有一个 P1 主题，订阅 alarm_emails_p1）；另加证书快到期（ACM 的 DaysToExpiry）的 P2。要 domain_name、证书和大阪的副本密钥（backup_replication）"
  type        = bool
  default     = false
}

variable "backup_lag_check" {
  description = "PITR 落后的检查：东京的 Lambda 每 5 分钟看主库的 LatestRestorableTime 和大阪的备份能恢复到的最新时刻，写成指标；主库落后 15 分钟以上 P1，大阪的落后 replica_lag_alarm_minutes 以上 P2（缺数据也叫）"
  type        = bool
  default     = false
}

variable "job_stall_alarms" {
  description = "worker 还活着但卡住了：zn-notify、zn-outbox、zn-maintain 10 分钟、zn-billing 2 小时（REMINDERS_ENABLED=1 时 zn-remind 24 小时）一轮都没做完（worker 日志里的 job.done），一轮跑太久（job.slow），事件循环被堵住（eventloop.stall），都是 P2"
  type        = bool
  default     = false
}

variable "replica_lag_alarm_minutes" {
  description = "大阪的备份能恢复到的最新时刻落后多少分钟算 P2。复制是异步的、AWS 没有给保证的延迟（待核实），默认 60；上线后看两周 ReplicaRestoreLagSeconds 的实际值再调"
  type        = number
  default     = 60
  validation {
    condition     = var.replica_lag_alarm_minutes >= 15 && var.replica_lag_alarm_minutes <= 360
    error_message = "replica_lag_alarm_minutes 要在 15 到 360 之间。"
  }
}

variable "monitor_reserved_concurrency" {
  description = "两个检查用的 Lambda（拨测、PITR 落后）各留几个并发（1：同一时间最多跑一个，不会叠起来）。新开的账号并发配额可能只有 10，留了以后低于 AWS 要求的最少未保留数时 apply 会报错，那时设 -1（不留）或先申请提高配额（待核实）"
  type        = number
  default     = 1
  validation {
    condition     = var.monitor_reserved_concurrency == -1 || (var.monitor_reserved_concurrency >= 1 && var.monitor_reserved_concurrency <= 5)
    error_message = "monitor_reserved_concurrency 只能是 -1（不留）或 1 到 5。"
  }
}

variable "monthly_budget_usd" {
  description = "AWS 每月花费的预算（美元，不含 Anthropic）。0：不建预算"
  type        = number
  default     = 0
}

variable "budget_emails" {
  type    = list(string)
  default = []
}

# ==== 发布（可选） ====

variable "github_repository" {
  description = "用 GitHub Actions（OIDC，不放长期密钥）推镜像时的仓库（owner/name）。空串不建。OIDC 身份提供商一个账号只有一个，只在正式环境建"
  type        = string
  default     = ""
}

variable "github_ref" {
  description = "允许推镜像的分支"
  type        = string
  default     = "refs/heads/main"
}

variable "tags" {
  type    = map(string)
  default = {}
}
