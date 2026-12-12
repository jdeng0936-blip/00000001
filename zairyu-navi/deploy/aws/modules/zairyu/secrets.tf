# Secrets Manager：这里只建“空的”密钥（名字、加密用的密钥、谁能读），值由运维在 Terraform 之外填（docs/ops.md 第 12 节）：
#   aws secretsmanager put-secret-value --secret-id <名字> --secret-string file://值.txt
# 所以 Terraform 的状态文件里没有任何密钥的值。没填值的密钥被任务引用时任务起不来（第一次 apply 时服务的个数是 0）。
# 数据库主账号的密码不在这里：RDS 自己管（aws_db_instance.main.master_user_secret）。

locals {
  secret_names = merge(
    {
      # 应用账号（app）的连接串：postgres://app:<密码>@<RDS 地址>:5432/zairyu?sslmode=verify-full&sslrootcert=/etc/zairyu/rds-ca.pem
      app_database_url = "DATABASE_URL (app account)"
      # 迁移账号（migrator）的连接串，同上的写法
      migrator_url = "MIGRATOR_URL (migrator account, deploy-time only)"
      # 名字:令牌,名字:令牌（docs/ops.md 第 6 节）
      admin_tokens = "ADMIN_TOKENS"
    },
    var.assistant_enabled ? { anthropic_api_key = "ANTHROPIC_API_KEY" } : {},
    var.mail_sender == "http" ? { mail_http_key = "MAIL_HTTP_KEY" } : {},
    var.mail_sender == "smtp" ? { smtp_pass = "SMTP_PASS" } : {},
  )
}

resource "aws_secretsmanager_secret" "app" {
  #checkov:skip=CKV2_AWS_57:不自动轮换：连接串、管理员令牌、外部的 API key 要先在对方那边换，按 docs/ops.md 第 6、7、12 节手动轮换
  for_each    = local.secret_names
  name        = "${var.name}/${each.key}"
  description = "${each.value}: value is set out of band (docs/ops.md section 12), never by Terraform"
  kms_key_id  = local.kms_key_arn
  # 正式环境删了还能在 7 天内找回；压测、演练马上删（同名的下次能直接再建）
  recovery_window_in_days = var.environment == "prod" ? 7 : 0
  tags                    = local.common_tags
}

locals {
  secret_arn    = { for k, s in aws_secretsmanager_secret.app : k => s.arn }
  master_secret = aws_db_instance.main.master_user_secret[0].secret_arn
}
