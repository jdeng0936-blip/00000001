# 运维脚本（deploy/aws/run-task.sh、loadtest.sh）和 docs/ops.md 第 12 节的步骤用到的值。都不是机密。

output "region" {
  value = local.region
}

output "alb_dns_name" {
  description = "ALB 的地址（域名的 CNAME 或别名记录指向它）"
  value       = aws_lb.main.dns_name
}

output "base_url" {
  description = "应用的地址（压测的 BASE）"
  value       = local.https && var.domain_name != "" ? "https://${var.domain_name}" : "${local.https ? "https" : "http"}://${aws_lb.main.dns_name}"
}

output "certificate_validation_records" {
  description = "DNS 不在 Route 53 时要手动加的证书验证记录（加了以后 apply 才继续）"
  value       = length(aws_acm_certificate.main) > 0 ? [for o in aws_acm_certificate.main[0].domain_validation_options : { name = o.resource_record_name, type = o.resource_record_type, value = o.resource_record_value }] : []
}

output "ecr_repository_url" {
  value = local.image_repo
}

output "images" {
  description = "任务定义用的镜像（一次性任务、web 和 worker、压测工具）。loadtest.sh prepare 先查它们在仓库里有没有"
  value       = { tasks = local.image, services = local.svc_image, loadtest = local.loadtest ? local.lt_image : "" }
}

output "cluster" {
  value = aws_ecs_cluster.main.name
}

output "task_definitions" {
  description = "一次性任务的任务定义（family），aws ecs run-task 用"
  value = merge(
    { web = aws_ecs_task_definition.web.family, bootstrap = aws_ecs_task_definition.bootstrap.family, migrate = aws_ecs_task_definition.migrate.family },
    local.loadtest ? { loadtest = aws_ecs_task_definition.loadtest[0].family } : {},
  )
}

output "task_network" {
  description = "一次性任务的网络（私有子网、tasks 安全组、不给公网地址）"
  value       = { subnets = aws_subnet.private[*].id, security_groups = [aws_security_group.tasks.id] }
}

output "db_endpoint" {
  description = "数据库的地址（写进两个连接串：postgres://账号:密码@<这里>:5432/zairyu?sslmode=verify-full&sslrootcert=/etc/zairyu/rds-ca.pem）"
  value       = aws_db_instance.main.address
}

output "db_identifier" {
  value = aws_db_instance.main.identifier
}

output "db_master_secret_arn" {
  description = "RDS 自己管的主账号密钥（值不经过 Terraform）"
  value       = local.master_secret
}

output "db_backup_replication_arn" {
  description = "复制到大阪的自动备份（大阪恢复演练的 db_restore_from.source_automated_backups_arn）"
  value       = var.backup_replication ? aws_db_instance_automated_backups_replication.backup[0].id : ""
}

output "secrets" {
  description = "要在 Terraform 之外填值的密钥（名字 → ARN）"
  value       = { for k, s in aws_secretsmanager_secret.app : k => s.arn }
}

output "kms_key_arn" {
  value = local.kms_key_arn
}

output "kms_replica_key_arn" {
  description = "大阪的副本密钥（大阪恢复演练的 kms_key_arn）"
  value       = length(aws_kms_replica_key.backup) > 0 ? aws_kms_replica_key.backup[0].arn : ""
}

output "log_groups" {
  value = { for k, g in aws_cloudwatch_log_group.ecs : k => g.name }
}

output "alarm_topics" {
  description = "P1、P2 告警的主题（东京）；p1_probe 是外部拨测在大阪的 P1 主题（没开拨测时空串）"
  value       = merge({ for k, t in aws_sns_topic.alarm : k => t.arn }, { p1_probe = length(aws_sns_topic.probe_p1) > 0 ? aws_sns_topic.probe_p1[0].arn : "" })
}

output "monitor_functions" {
  description = "检查用的 Lambda（外部拨测在大阪、PITR 落后在东京；没开时空串）：看日志 /aws/lambda/<名字>"
  value = {
    uptime_probe = length(aws_lambda_function.probe) > 0 ? aws_lambda_function.probe[0].function_name : ""
    backup_lag   = length(aws_lambda_function.backup_lag) > 0 ? aws_lambda_function.backup_lag[0].function_name : ""
  }
}

output "github_push_role_arn" {
  value = length(aws_iam_role.github_push) > 0 ? aws_iam_role.github_push[0].arn : ""
}
