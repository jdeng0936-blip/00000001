# ALB（替代单机部署时的 Caddy）：
# - HTTPS（ACM 证书，TLS 1.3 和 1.2 的强加密套件），80 只跳到 443；正式环境没有证书不让 apply（main.tf 的 guards）。
#   压测、演练的 ALB 只在 VPC 里（alb_internal），没有域名时 80 直接转给应用。
# - X-Forwarded-For：append 模式、不带端口。应用 TRUST_PROXY=1 取最后一段，就是 ALB 看到的对端地址，客户端带的排在前面，伪造不了限流的 key
#   （src/server.js 的 clientIp，test/deploy-aws-app.test.js）。只有压测用 preserve（发压的程序按假的来源地址分散限流）。
# - 不合规的头直接丢掉（drop_invalid_header_fields）。
# - 空闲超时 150 秒：助手一轮最长 120 秒、中间不发字节；应用的 KEEPALIVE_TIMEOUT_MS 比它长 10 秒（不然偶尔 502）。
# - 健康检查打 /api/ready（库能读写、迁移做过、没在停机收尾）。摘下任务后等 deregistration_delay 秒才让 ECS 发 SIGTERM。
# - 不开访问日志：完整的地址里可能有退订令牌（deploy/Caddyfile 的说明），访问日志由应用自己写（只有路由模板，没有查询参数）。
# - 不加 X-Request-Id（Caddy 以前加）：应用 PROXY_REQUEST_ID=0，自己生成。

resource "aws_lb" "main" {
  #checkov:skip=CKV_AWS_91:不开访问日志。完整的地址里可能有退订令牌（deploy/Caddyfile 的说明），访问日志由应用自己写（只有路由模板），保留不超过 60 天
  #checkov:skip=CKV_AWS_150:删除保护由变量控制，正式环境 alb_deletion_protection=true（envs/prod）；压测、演练要能删
  #checkov:skip=CKV2_AWS_20:80 的动作是 dynamic 块：有证书时只跳 443（正式环境必须有证书，main.tf 的 guards）；没有证书的只有压测、演练的内部 ALB
  # 没有 WAF：还没定（docs/tech-stack-options.md 1a 第 11 项：和机器人防护一起选，Turnstile 在大陆能不能用待实测）；应用自己有按来源地址和账号的限流
  name                       = var.name
  internal                   = var.alb_internal
  load_balancer_type         = "application"
  security_groups            = [aws_security_group.alb.id]
  subnets                    = var.alb_internal ? aws_subnet.private[*].id : aws_subnet.public[*].id
  ip_address_type            = "ipv4"
  idle_timeout               = var.alb_idle_timeout
  enable_http2               = true
  drop_invalid_header_fields = true
  desync_mitigation_mode     = "defensive"
  xff_header_processing_mode = var.alb_xff_mode
  enable_xff_client_port     = false
  preserve_host_header       = false
  enable_deletion_protection = var.alb_deletion_protection
  access_logs {
    bucket  = ""
    enabled = false
  }
  tags = local.common_tags
}

resource "aws_lb_target_group" "web" {
  #checkov:skip=CKV_AWS_378:ALB 到任务是 VPC 里的 HTTP（安全组只放行 ALB）；应用本身不做 TLS，ALB 也不校验后端证书，加 TLS 只多一层自签证书
  name                 = "${var.name}-web"
  port                 = local.port
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.main.id
  deregistration_delay = var.deregistration_delay
  health_check {
    path                = "/api/ready"
    matcher             = "200"
    interval            = 10
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 2
  }
  tags = local.common_tags
}

# ==== 证书（给了 domain_name 时建，DNS 验证） ====
resource "aws_acm_certificate" "main" {
  count             = var.domain_name != "" && var.certificate_arn == "" ? 1 : 0
  domain_name       = var.domain_name
  validation_method = "DNS"
  options {
    certificate_transparency_logging_preference = "ENABLED"
  }
  lifecycle {
    create_before_destroy = true
  }
  tags = local.common_tags
}

# 域名在 Route 53 时自动加验证用的 CNAME；在别家时按输出 certificate_validation_records 手动加，apply 会在下一步等到证书签发
resource "aws_route53_record" "validation" {
  for_each = var.route53_zone_id != "" && length(aws_acm_certificate.main) > 0 ? {
    for o in aws_acm_certificate.main[0].domain_validation_options : o.domain_name => o
  } : {}
  zone_id         = var.route53_zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "main" {
  count                   = length(aws_acm_certificate.main)
  certificate_arn         = aws_acm_certificate.main[0].arn
  validation_record_fqdns = var.route53_zone_id != "" ? [for r in aws_route53_record.validation : r.fqdn] : null
  timeouts {
    create = "2h"
  }
}

resource "aws_route53_record" "site" {
  count   = var.route53_zone_id != "" && var.domain_name != "" ? 1 : 0
  zone_id = var.route53_zone_id
  name    = var.domain_name
  type    = "A"
  alias {
    name                   = aws_lb.main.dns_name
    zone_id                = aws_lb.main.zone_id
    evaluate_target_health = true
  }
}

# ==== 监听 ====
resource "aws_lb_listener" "https" {
  count             = local.https ? 1 : 0
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"
  certificate_arn   = local.cert_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web.arn
  }
  tags = local.common_tags
}

# 80：有证书时只跳到 443；没有证书（压测、演练的内部 ALB）时直接转给应用
resource "aws_lb_listener" "http" {
  #checkov:skip=CKV_AWS_103:有证书时 80 只跳到 443；没有证书的只有压测、演练的内部 ALB（precondition 挡住正式环境），这个监听不终结 TLS
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"

  dynamic "default_action" {
    for_each = local.https ? [1] : []
    content {
      type = "redirect"
      redirect {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }
  dynamic "default_action" {
    for_each = local.https ? [] : [1]
    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.web.arn
    }
  }
  lifecycle {
    precondition {
      condition     = local.https || (var.allow_plain_http && var.alb_internal && var.environment != "prod")
      error_message = "没有证书时不建明文的监听：正式环境要 domain_name 或 certificate_arn；只有压测、演练的内部 ALB 能 allow_plain_http。"
    }
  }
  tags = local.common_tags
}
