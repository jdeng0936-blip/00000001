#!/usr/bin/env bash
# 往 Secrets Manager 里填密钥的值（Terraform 只建空的密钥，值不经过它，docs/ops.md 第 12 节）。值不出现在命令行参数和终端里：
# 从标准输入读（或在这里随机生成），写进权限 600 的临时文件，用 file:// 交给 aws CLI，用完删掉。
# 用法：
#   ./secret.sh <环境> set <名字>        从标准输入读一行作为值（例如 ./secret.sh prod set anthropic_api_key，粘贴后回车；或 < 文件）
#   ./secret.sh <环境> db-urls [--rotate]  随机生成 migrator、app 两个账号的密码，按 RDS 的地址写好两个连接串（app_database_url、migrator_url）。
#                                          已经有值时不改，除非 --rotate（换密码：之后要跑 ./run-task.sh <环境> bootstrap，再让服务重启，见第 12 节）
#   ./secret.sh <环境> admin-token <名字>  生成一个管理员令牌，追加到 admin_tokens（名字:令牌,…）；令牌只打印一次，交给这个人
#   ./secret.sh <环境> status              哪些密钥已经有值（不打印值）
# 名字：terraform output 里 secrets 的键（app_database_url、migrator_url、admin_tokens、anthropic_api_key、mail_http_key、smtp_pass）。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
die() { echo "secret: $*" >&2; exit 2; }
[ $# -ge 2 ] || die "用法：$0 <环境> set <名字> | db-urls [--rotate] | admin-token <名字> | status"
env_name="$1"; action="$2"; shift 2
[ -d "$here/envs/$env_name" ] || die "没有这个环境：$env_name"
for c in aws jq terraform openssl; do command -v "$c" >/dev/null || die "要先装 $c"; done

out="$(terraform -chdir="$here/envs/$env_name" output -json zairyu)"
region="$(jq -r .region <<<"$out")"
arn_of() { jq -r --arg k "$1" '.secrets[$k] // empty' <<<"$out"; }
# shellcheck disable=SC2016 # 反引号是 JMESPath 的字面量，不是命令替换
has_value() { aws secretsmanager describe-secret --region "$region" --secret-id "$1" --query 'length(VersionIdsToStages || `{}`)' --output text 2>/dev/null | grep -qv '^0$'; }

umask 077
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
put() { # put <arn> <文件>
  aws secretsmanager put-secret-value --region "$region" --secret-id "$1" --secret-string "file://$2" --query VersionId --output text >/dev/null
}

case "$action" in
  status)
    for k in $(jq -r '.secrets | keys[]' <<<"$out"); do
      if has_value "$(arn_of "$k")"; then echo "$k: 有值"; else echo "$k: 还没填"; fi
    done ;;
  set)
    k="${1:-}"; arn="$(arn_of "$k")"; [ -n "$arn" ] || die "没有这个密钥：$k"
    [ -t 0 ] && echo "粘贴 $k 的值后回车（不回显）：" >&2
    IFS= read -rs v || true
    [ -n "$v" ] || die "值是空的"
    printf '%s' "$v" >"$tmp/v"; unset v
    put "$arn" "$tmp/v"; echo "secret: $k 填好了" >&2 ;;
  db-urls)
    app_arn="$(arn_of app_database_url)"; mig_arn="$(arn_of migrator_url)"
    if [ "${1:-}" != --rotate ] && { has_value "$app_arn" || has_value "$mig_arn"; }; then die "已经有值了；要换密码用 --rotate"; fi
    host="$(jq -r .db_endpoint <<<"$out")"
    q="sslmode=verify-full&sslrootcert=/etc/zairyu/rds-ca.pem"
    printf 'postgres://migrator:%s@%s:5432/zairyu?%s' "$(openssl rand -hex 24)" "$host" "$q" >"$tmp/m"
    printf 'postgres://app:%s@%s:5432/zairyu?%s' "$(openssl rand -hex 24)" "$host" "$q" >"$tmp/a"
    put "$mig_arn" "$tmp/m"; put "$app_arn" "$tmp/a"
    echo "secret: 两个连接串填好了。接着：./run-task.sh $env_name bootstrap（建账号或改密码）${1:+；然后 aws ecs update-service --force-new-deployment 让 web、worker 用新的}" >&2 ;;
  admin-token)
    name="${1:-}"; [[ "$name" =~ ^[a-z0-9_-]{1,32}$ ]] || die "名字是 1 到 32 个小写字母、数字、横线、下划线"
    arn="$(arn_of admin_tokens)"
    cur=""; if has_value "$arn"; then cur="$(aws secretsmanager get-secret-value --region "$region" --secret-id "$arn" --query SecretString --output text)"; fi
    case ",$cur" in *",$name:"*) die "$name 已经在了（轮换按 docs/ops.md 第 6 节：先加新名字，再删旧的）" ;; esac
    tok="$(openssl rand -base64 33)"
    printf '%s' "${cur:+$cur,}$name:$tok" >"$tmp/t"; unset cur
    put "$arn" "$tmp/t"
    echo "secret: $name 的令牌（只显示这一次，交给本人后清屏）：" >&2; echo "$tok"
    echo "secret: 让 web 用上：aws ecs update-service --region $region --cluster $(jq -r .cluster <<<"$out") --service web --force-new-deployment" >&2 ;;
  *) die "不认识的动作：$action" ;;
esac
