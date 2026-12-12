# RDS for PostgreSQL 16（docs/ops.md 11.1 的要求逐项对应）。
# 保存期限（隐私政策第 8 条“备份最长保留 14 天”）：自动备份和时间点恢复 ≤ 14 天，复制到大阪的也是同样天数；
# 删除实例时不留最终快照（skip_final_snapshot）、自动备份一起删（delete_automated_backups）；这里不建任何手动快照。
# 主账号的密码由 RDS 自己生成、放在 Secrets Manager、自己轮换（manage_master_user_password），不经过 Terraform，状态文件里没有。

resource "aws_db_subnet_group" "main" {
  name       = var.name
  subnet_ids = aws_subnet.db[*].id
  tags       = local.common_tags
}

resource "aws_db_parameter_group" "pg16" {
  name        = "${var.name}-pg16"
  family      = "postgres16"
  description = "zairyu-navi: force TLS, timeouts, slow-query logging without bind values"

  # 只收 TLS 连接（应用一律 sslmode=verify-full）
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
  # 兜底：事务里空闲 60 秒就断（应用自己设 30 秒）
  parameter {
    name  = "idle_in_transaction_session_timeout"
    value = "60000"
  }
  # 慢查询（1 秒以上）写进数据库的日志
  parameter {
    name  = "log_min_duration_statement"
    value = "1000"
  }
  # 慢查询和出错的日志里不带参数的值（PostgreSQL 13 起默认会把绑定的参数整个写进日志：邮箱、令牌的哈希都会进去）
  parameter {
    name  = "log_parameter_max_length"
    value = "0"
  }
  parameter {
    name  = "log_parameter_max_length_on_error"
    value = "0"
  }
  # 出错的日志只留 ERROR 那一行和语句（带 $1 一类的占位符），不要 DETAIL、HINT、QUERY、CONTEXT：
  # 违反唯一、非空、CHECK 约束时 DETAIL 里是整行或键的值（“Key (email)=(…) already exists”“Failing row contains (…)”），
  # 只关掉参数值挡不住这些（2026-12-12 在本机 PostgreSQL 16 上试过）。死锁告警看的 “deadlock detected” 在 ERROR 那一行，不受影响。
  # 只管服务器的日志，应用照样收到完整的错误。RDS 能不能改这一项待核实
  parameter {
    name  = "log_error_verbosity"
    value = "terse"
  }
  parameter {
    name  = "log_connections"
    value = "1"
  }
  parameter {
    name  = "log_disconnections"
    value = "1"
  }
  # 死锁、等锁超过 deadlock_timeout 的写日志（死锁的告警按日志数）
  parameter {
    name  = "log_lock_waits"
    value = "1"
  }
  parameter {
    name         = "shared_preload_libraries"
    value        = "pg_stat_statements"
    apply_method = "pending-reboot"
  }
  # 连接数写死，告警的 80% 才有准数（docs/ops.md 11.2）
  parameter {
    name         = "max_connections"
    value        = tostring(var.db_max_connections)
    apply_method = "pending-reboot"
  }

  tags = local.common_tags
}

# RDS 导出到 CloudWatch 的日志组：先自己建，带保存期限和加密（让 RDS 自己建的话永不过期）
resource "aws_cloudwatch_log_group" "rds" {
  #checkov:skip=CKV_AWS_338:隐私政策第 2 条：日志最多留 90 天，这里 60 天（到期后删除还有延迟）
  for_each          = toset(["postgresql", "upgrade"])
  name              = "/aws/rds/instance/${var.name}/${each.key}"
  retention_in_days = var.log_retention_days
  kms_key_id        = local.kms_key_arn
  tags              = local.common_tags
}

# 增强监控（每 60 秒的操作系统指标和进程列表，没有访问者的数据）写到区域里共用的日志组 RDSOSMetrics；没有时 RDS 自己建，
# 那样就不是用这里的密钥加密、期限也不是这里定的。同一个账号、同一个区域只能有一个：只在 db_enhanced_monitoring = true 的那个环境建
# （正式环境；压测、演练不开增强监控）。已经有了（以前开过）时先 terraform import 再 apply（docs/ops.md 12.2）
resource "aws_cloudwatch_log_group" "rds_os_metrics" {
  #checkov:skip=CKV_AWS_338:操作系统指标只用来查问题，14 天够
  count             = var.db_enhanced_monitoring ? 1 : 0
  name              = "RDSOSMetrics"
  retention_in_days = 14
  kms_key_id        = local.kms_key_arn
  tags              = local.common_tags
}

resource "aws_iam_role" "rds_monitoring" {
  name = "${var.name}-rds-monitoring"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "monitoring.rds.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
  tags = local.common_tags
}

resource "aws_iam_role_policy_attachment" "rds_monitoring" {
  role       = aws_iam_role.rds_monitoring.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonRDSEnhancedMonitoringRole"
}

resource "aws_db_instance" "main" {
  #checkov:skip=CKV_AWS_293:删除保护由变量控制，正式环境必须 true（main.tf 的 guards）；压测、演练要能删
  #checkov:skip=CKV_AWS_157:多可用区由变量控制，正式环境必须 true（main.tf 的 guards）；压测、演练单可用区
  #checkov:skip=CKV_AWS_118:增强监控由变量控制（db_enhanced_monitoring），正式环境开；压测、演练不开（区域共用的日志组 RDSOSMetrics 只归一个环境）
  #checkov:skip=CKV_AWS_161:不用 IAM 数据库认证：连接池和 pg-boss 是长连接，令牌 15 分钟过期；密码在 Secrets Manager，连接强制 verify-full
  identifier     = var.name
  engine         = "postgres"
  engine_version = "16"
  # 不进 RDS 的“延长支持”（Extended Support，按 vCPU 小时另收费）：默认是进的，标准支持结束时没升大版本就开始悄悄多收钱。
  # 关掉以后，标准支持结束时 RDS 会自己把大版本升上去（不等人），所以要在那之前自己做大版本升级（docs/ops.md 12.7；PostgreSQL 16 的标准支持到哪天待核实）
  engine_lifecycle_support = var.db_extended_support ? "open-source-rds-extended-support" : "open-source-rds-extended-support-disabled"
  instance_class           = var.db_instance_class
  # 小版本自动升级，在维护窗口里做
  auto_minor_version_upgrade  = true
  allow_major_version_upgrade = false

  # 恢复（演练）时库、账号和存储大小来自备份
  db_name                       = null
  username                      = var.db_restore_from == null ? local.db_admin : null
  manage_master_user_password   = true
  master_user_secret_kms_key_id = local.kms_key_arn
  port                          = 5432

  allocated_storage     = var.db_allocated_storage
  max_allocated_storage = var.db_max_allocated_storage
  storage_type          = "gp3"
  storage_encrypted     = true
  kms_key_id            = local.kms_key_arn

  multi_az               = var.db_multi_az
  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.db.id]
  publicly_accessible    = false
  network_type           = "IPV4"
  parameter_group_name   = aws_db_parameter_group.pg16.name
  # 应用的 sslrootcert 是这个 CA 的根证书包（deploy/aws/ca/rds-ca.pem）
  ca_cert_identifier                  = "rds-ca-rsa2048-g1"
  iam_database_authentication_enabled = false

  backup_retention_period  = var.db_backup_retention_days
  backup_window            = var.db_backup_window
  maintenance_window       = var.db_maintenance_window
  copy_tags_to_snapshot    = true
  delete_automated_backups = true
  skip_final_snapshot      = true
  deletion_protection      = var.db_deletion_protection
  apply_immediately        = var.db_apply_immediately

  enabled_cloudwatch_logs_exports       = ["postgresql", "upgrade"]
  performance_insights_enabled          = true
  performance_insights_retention_period = 7
  performance_insights_kms_key_id       = local.kms_key_arn
  monitoring_interval                   = var.db_enhanced_monitoring ? 60 : 0
  monitoring_role_arn                   = var.db_enhanced_monitoring ? aws_iam_role.rds_monitoring.arn : null

  dynamic "restore_to_point_in_time" {
    for_each = var.db_restore_from == null ? [] : [var.db_restore_from]
    content {
      source_db_instance_automated_backups_arn = restore_to_point_in_time.value.source_automated_backups_arn != "" ? restore_to_point_in_time.value.source_automated_backups_arn : null
      source_db_instance_identifier            = restore_to_point_in_time.value.source_db_identifier != "" ? restore_to_point_in_time.value.source_db_identifier : null
      restore_time                             = restore_to_point_in_time.value.restore_time != "" ? restore_to_point_in_time.value.restore_time : null
      use_latest_restorable_time               = restore_to_point_in_time.value.restore_time == "" ? true : null
    }
  }

  tags       = local.common_tags
  depends_on = [aws_cloudwatch_log_group.rds, aws_cloudwatch_log_group.rds_os_metrics, terraform_data.guards]
}

# 自动备份复制到大阪（保留天数同上，用大阪的副本密钥加密）
resource "aws_db_instance_automated_backups_replication" "backup" {
  count                  = var.backup_replication ? 1 : 0
  provider               = aws.backup
  source_db_instance_arn = aws_db_instance.main.arn
  retention_period       = var.db_backup_retention_days
  kms_key_id             = var.create_kms_key ? aws_kms_replica_key.backup[0].arn : null
}
