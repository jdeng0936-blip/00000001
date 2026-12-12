# ECS 的任务执行角色（ECS 代替任务去取镜像、写日志、读密钥用的）：按任务分开，每个只能读自己要的那几个密钥。
# 任务本身没有 AWS 的角色（task_role_arn 不设）：应用不调用任何 AWS 的接口（以后发信选了 SES 再加一个只能发信的角色）。

locals {
  exec_roles = merge(
    {
      # web、worker：应用账号的连接串、管理员令牌、（有的话）Anthropic 和发信的密钥
      service = [for k, v in local.secret_arn : v if k != "migrator_url"]
      # 迁移：迁移账号的连接串；pg-boss 的表用应用账号迁移
      migrate = [local.secret_arn.migrator_url, local.secret_arn.app_database_url]
      # 建账号和库（一次性）：数据库主账号（RDS 管的密钥）和两个连接串
      bootstrap = [local.master_secret, local.secret_arn.migrator_url, local.secret_arn.app_database_url]
    },
    # 压测工具（只在压测环境）：只有迁移账号的连接串（表归它；看统计的权限由建账号的任务另外给，不给主账号的密码）
    local.loadtest ? { loadtest = [local.secret_arn.migrator_url] } : {},
  )
  log_group_arns = [for g in aws_cloudwatch_log_group.ecs : "${g.arn}:*"]
}

resource "aws_iam_role" "exec" {
  for_each = local.exec_roles
  name     = "${var.name}-exec-${each.key}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
    }]
  })
  tags = local.common_tags
}

data "aws_iam_policy_document" "exec" {
  for_each = local.exec_roles

  statement {
    sid       = "EcrAuth"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid       = "EcrPull"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"]
    resources = ["arn:${local.partition}:ecr:${local.region}:${local.account_id}:repository/${element(split("/", local.image_repo), length(split("/", local.image_repo)) - 1)}"]
  }
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = local.log_group_arns
  }
  statement {
    sid       = "Secrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = each.value
  }
  statement {
    sid       = "DecryptSecrets"
    actions   = ["kms:Decrypt"]
    resources = [local.kms_key_arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${local.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "exec" {
  for_each = local.exec_roles
  name     = "exec"
  role     = aws_iam_role.exec[each.key].id
  policy   = data.aws_iam_policy_document.exec[each.key].json
}

# ==== 可选：GitHub Actions 推镜像（OIDC，不放长期的 AWS 密钥；.github/workflows/zairyu-navi-image.yml，只能手动触发） ====

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.github_repository != "" ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
  tags           = local.common_tags
}

resource "aws_iam_role" "github_push" {
  count = var.github_repository != "" ? 1 : 0
  name  = "${var.name}-github-push"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = aws_iam_openid_connect_provider.github[0].arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:${var.github_repository}:ref:${var.github_ref}"
        }
      }
    }]
  })
  max_session_duration = 3600
  tags                 = local.common_tags
}

resource "aws_iam_role_policy" "github_push" {
  count = var.github_repository != "" && var.create_ecr ? 1 : 0
  name  = "ecr-push"
  role  = aws_iam_role.github_push[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "Auth", Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      {
        Sid      = "Push"
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:DescribeImages"]
        Resource = aws_ecr_repository.app[0].arn
      },
    ]
  })
}
