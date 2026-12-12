#!/usr/bin/env bash
# 构建镜像并推到某个环境的 ECR（docs/ops.md 第 12 节“发布”）。tag 是当前提交的前 12 位（仓库的 tag 不可改写：同一个提交只推一次）。
# 用法：
#   ./build-image.sh <环境> [--loadtest]
#     --loadtest：推压测工具的镜像（Dockerfile 的 loadtest 目标），tag 前面加 lt-
# 构建的是 linux/arm64（Fargate 的 ARM64，模块的 cpu_architecture）：Apple 芯片的 Mac 上原生构建；x86 的机器要 QEMU（docker run --privileged --rm tonistiigi/binfmt --install arm64），慢几倍。
# 工作区有没提交的改动时不构建（镜像要和提交号对得上）；ALLOW_DIRTY=1 跳过这项检查（只给压测环境用）。
# 只有 Terraform 的锁文件（.terraform.lock.hcl）改了时照样构建：第一次联网 terraform init 会往里补 zh: 哈希，镜像里不带这些文件。
# 补过的锁文件要提交（docs/ops.md 12.2 第 3 步）。
# 构建前用 fetch-rds-ca.sh --check 确认镜像里的 RDS 根证书包和 AWS 现在发布的一样（连不上时只提示）。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
die() { echo "build-image: $*" >&2; exit 2; }
[ $# -ge 1 ] || die "用法：$0 <环境> [--loadtest]"
env_name="$1"; target=""; prefix=""
[ "${2:-}" = --loadtest ] && { target=loadtest; prefix=lt-; }
[ -d "$here/envs/$env_name" ] || die "没有这个环境：$env_name"
for c in aws docker git jq terraform; do command -v "$c" >/dev/null || die "要先装 $c"; done

if [ "${ALLOW_DIRTY:-}" != 1 ] && [ -n "$(git -C "$root" status --porcelain -- ':/' ':(top,exclude,glob)**/.terraform.lock.hcl')" ]; then
  die "工作区有没提交的改动，镜像会和提交号对不上（压测环境可以 ALLOW_DIRTY=1）"
fi
tag="${prefix}$(git -C "$root" rev-parse --short=12 HEAD)"

"$here/fetch-rds-ca.sh" --check || echo "build-image: 没能核对 RDS 的根证书包（见上一行），照旧用仓库里的 deploy/aws/ca/rds-ca.pem" >&2

out="$(terraform -chdir="$here/envs/$env_name" output -json zairyu)"
repo="$(jq -r .ecr_repository_url <<<"$out")"
region="$(jq -r .region <<<"$out")"
registry="${repo%%/*}"
name="${repo#*/}"

if aws ecr describe-images --region "$region" --repository-name "$name" --image-ids imageTag="$tag" >/dev/null 2>&1; then
  echo "build-image: $repo:$tag 已经有了，不重复推" >&2
  echo "$tag"; exit 0
fi

aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry" >/dev/null
docker buildx build --platform linux/arm64 ${target:+--target "$target"} --provenance=false \
  --label "org.opencontainers.image.revision=$(git -C "$root" rev-parse HEAD)" \
  -t "$repo:$tag" --push "$root"
echo "build-image: 推好了 $repo:$tag（推上去时 ECR 会扫漏洞：aws ecr describe-image-scan-findings --repository-name $name --image-id imageTag=$tag）" >&2
echo "$tag"
