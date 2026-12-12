# 镜像仓库：tag 不可改写（一个提交号只对应一个镜像，回滚时拿到的就是当时那个），推上来时扫漏洞，KMS 加密。
# 留最近 50 个有 tag 的镜像（回滚够用）；没有 tag 的（被覆盖的中间层）7 天删。镜像里没有个人信息。
resource "aws_ecr_repository" "app" {
  count                = var.create_ecr ? 1 : 0
  name                 = var.name
  image_tag_mutability = "IMMUTABLE"
  force_delete         = var.environment != "prod"
  image_scanning_configuration {
    scan_on_push = true
  }
  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = local.kms_key_arn
  }
  tags = local.common_tags
}

resource "aws_ecr_lifecycle_policy" "app" {
  count      = var.create_ecr ? 1 : 0
  repository = aws_ecr_repository.app[0].name
  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "untagged: 7 days"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 7 }
        action       = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "keep the newest 50 tagged images"
        selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 50 }
        action       = { type = "expire" }
      },
    ]
  })
}

# 镜像复制到大阪（整个账号的设置）：东京出事时大阪恢复（docs/ops.md 11.5）有镜像可用
resource "aws_ecr_replication_configuration" "japan" {
  count = var.create_ecr && var.ecr_replication_region != "" ? 1 : 0
  replication_configuration {
    rule {
      destination {
        region      = var.ecr_replication_region
        registry_id = local.account_id
      }
      repository_filter {
        filter      = var.name
        filter_type = "PREFIX_MATCH"
      }
    }
  }
  lifecycle {
    precondition {
      condition     = contains(local.japan, var.ecr_replication_region) && var.ecr_replication_region != local.region
      error_message = "镜像只复制到日本的另一个区域。"
    }
  }
}
