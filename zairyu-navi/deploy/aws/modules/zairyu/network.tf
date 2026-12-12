# VPC：两个可用区，每个可用区三种子网
#   public   ALB、NAT 网关（有到互联网网关的路由）
#   private  ECS 任务（web、worker、一次性任务）：出网经 NAT（取镜像、读密钥、写日志、调 Anthropic、发信）；S3 走网关端点（镜像的层，不收 NAT 的流量费）
#   db       RDS：没有出网的路由
resource "aws_vpc" "main" {
  #checkov:skip=CKV2_AWS_11:不开流日志：对外 ALB 的流日志里有每个访问者的地址，又是一份要管保存期限的个人信息；要开时保留不超过 60 天
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = merge(local.common_tags, { Name = var.name })
}

# 默认安全组不放行任何东西（没有显式指定安全组的资源连不出去也连不进来）
resource "aws_default_security_group" "main" {
  vpc_id = aws_vpc.main.id
  tags   = merge(local.common_tags, { Name = "${var.name}-default-closed" })
}

resource "aws_subnet" "public" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  availability_zone = local.azs[count.index]
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, count.index)
  tags              = merge(local.common_tags, { Name = "${var.name}-public-${count.index}", Tier = "public" })
}

resource "aws_subnet" "private" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  availability_zone = local.azs[count.index]
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, 4 + count.index)
  tags              = merge(local.common_tags, { Name = "${var.name}-private-${count.index}", Tier = "private" })
}

resource "aws_subnet" "db" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  availability_zone = local.azs[count.index]
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, 8 + count.index)
  tags              = merge(local.common_tags, { Name = "${var.name}-db-${count.index}", Tier = "db" })
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
  tags   = merge(local.common_tags, { Name = var.name })
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
  tags = merge(local.common_tags, { Name = "${var.name}-public" })
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_eip" "nat" {
  count  = var.nat_gateway_count
  domain = "vpc"
  tags   = merge(local.common_tags, { Name = "${var.name}-nat-${count.index}" })
}

resource "aws_nat_gateway" "main" {
  count         = var.nat_gateway_count
  allocation_id = aws_eip.nat[count.index].id
  subnet_id     = aws_subnet.public[count.index].id
  tags          = merge(local.common_tags, { Name = "${var.name}-${count.index}" })
  depends_on    = [aws_internet_gateway.main]
}

# 每个可用区的私有子网走自己可用区的 NAT（只有一个 NAT 时都走它）
resource "aws_route_table" "private" {
  count  = 2
  vpc_id = aws_vpc.main.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.main[min(count.index, var.nat_gateway_count - 1)].id
  }
  tags = merge(local.common_tags, { Name = "${var.name}-private-${count.index}" })
}

resource "aws_route_table_association" "private" {
  count          = 2
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private[count.index].id
}

# 数据库子网：只有 VPC 内部的路由
resource "aws_route_table" "db" {
  vpc_id = aws_vpc.main.id
  tags   = merge(local.common_tags, { Name = "${var.name}-db" })
}

resource "aws_route_table_association" "db" {
  count          = 2
  subnet_id      = aws_subnet.db[count.index].id
  route_table_id = aws_route_table.db.id
}

# S3 的网关端点（不收费）：ECR 的镜像层存在 S3 上，取镜像的大头不经 NAT
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.${local.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = aws_route_table.private[*].id
  tags              = merge(local.common_tags, { Name = "${var.name}-s3" })
}

# ==== 安全组 ====
# ALB → web 8787；web、worker、一次性任务 → 数据库 5432；任务出网只开 443（和 smtp 时的发信端口）。
# DNS 用 VPC 自带的解析器，不经安全组。

resource "aws_security_group" "alb" {
  name        = "${var.name}-alb"
  description = "ALB: 80/443 in, 8787 to web tasks only"
  vpc_id      = aws_vpc.main.id
  tags        = merge(local.common_tags, { Name = "${var.name}-alb" })
}

resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  count             = local.https ? 1 : 0
  security_group_id = aws_security_group.alb.id
  description       = "HTTPS"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = var.alb_internal ? var.vpc_cidr : "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  #checkov:skip=CKV_AWS_260:正式环境的 80 只跳 443（浏览器第一次输入域名时要能到）
  security_group_id = aws_security_group.alb.id
  description       = "HTTP (prod: redirect to HTTPS only)"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = var.alb_internal ? var.vpc_cidr : "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "alb_to_web" {
  security_group_id            = aws_security_group.alb.id
  description                  = "to web tasks"
  ip_protocol                  = "tcp"
  from_port                    = local.port
  to_port                      = local.port
  referenced_security_group_id = aws_security_group.web.id
}

resource "aws_security_group" "web" {
  name        = "${var.name}-web"
  description = "web tasks: 8787 from ALB only"
  vpc_id      = aws_vpc.main.id
  tags        = merge(local.common_tags, { Name = "${var.name}-web" })
}

resource "aws_vpc_security_group_ingress_rule" "web_from_alb" {
  security_group_id            = aws_security_group.web.id
  description                  = "from ALB"
  ip_protocol                  = "tcp"
  from_port                    = local.port
  to_port                      = local.port
  referenced_security_group_id = aws_security_group.alb.id
}

# worker 和一次性任务（迁移、建账号、压测工具）：不收任何连接
resource "aws_security_group" "tasks" {
  name        = "${var.name}-tasks"
  description = "worker and one-off tasks: no inbound"
  vpc_id      = aws_vpc.main.id
  tags        = merge(local.common_tags, { Name = "${var.name}-tasks" })
}

# web 和 tasks 出网的规则一样
locals {
  task_sgs = { web = aws_security_group.web.id, tasks = aws_security_group.tasks.id }
}

resource "aws_vpc_security_group_egress_rule" "tasks_https" {
  for_each          = local.task_sgs
  security_group_id = each.value
  description       = "HTTPS out (ECR, Secrets Manager, CloudWatch Logs, Anthropic API, mail API)"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "tasks_db" {
  for_each                     = local.task_sgs
  security_group_id            = each.value
  description                  = "PostgreSQL"
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.db.id
}

resource "aws_vpc_security_group_egress_rule" "tasks_smtp" {
  for_each          = var.mail_sender == "smtp" ? local.task_sgs : {}
  security_group_id = each.value
  description       = "SMTP submission"
  ip_protocol       = "tcp"
  from_port         = var.smtp_port
  to_port           = var.smtp_port
  cidr_ipv4         = "0.0.0.0/0"
}

# 压测：发压的任务（tasks 安全组）打只在 VPC 里的 ALB
resource "aws_vpc_security_group_egress_rule" "tasks_alb" {
  count                        = var.alb_internal ? 1 : 0
  security_group_id            = aws_security_group.tasks.id
  description                  = "to internal ALB (load generator, drill checks)"
  ip_protocol                  = "tcp"
  from_port                    = local.https ? 443 : 80
  to_port                      = local.https ? 443 : 80
  referenced_security_group_id = aws_security_group.alb.id
}

resource "aws_security_group" "db" {
  name        = "${var.name}-db"
  description = "RDS PostgreSQL: 5432 from ECS tasks only"
  vpc_id      = aws_vpc.main.id
  tags        = merge(local.common_tags, { Name = "${var.name}-db" })
}

resource "aws_vpc_security_group_ingress_rule" "db_from_tasks" {
  for_each                     = local.task_sgs
  security_group_id            = aws_security_group.db.id
  description                  = "from ${each.key}"
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = each.value
}
