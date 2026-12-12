#!/usr/bin/env bash
# 在 ECS 上跑一个一次性任务（建账号和库、迁移、压测工具），等它跑完，把它的日志存下来，退出码和容器的一样。docs/ops.md 第 12 节。
# 用法：
#   ./run-task.sh <环境> <任务> [-e 名字=值]... [-t 超时分钟] [-o 日志文件] [-- 命令 参数...]
#     环境：prod、loadtest、osaka-drill（envs/ 下的目录；先在那里 terraform init 过）
#     任务：bootstrap（node tools/db-bootstrap.js）、migrate（node tools/db-migrate.js）、loadtest（压测工具，只在压测环境）、web（web 的镜像和环境，检查用）
#     -e：给容器加环境变量（不要放机密：会出现在 ECS 的任务记录里）；-- 后面是换掉的命令
#   例：./run-task.sh prod migrate
#       ./run-task.sh loadtest loadtest -t 90 -- node tools/pg-scale.js explain
# 要有：aws CLI v2（已登录到这个账号）、jq、terraform。不碰任何密钥的值（任务自己从 Secrets Manager 取）。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
die() { echo "run-task: $*" >&2; exit 2; }
[ $# -ge 2 ] || die "用法：$0 <环境> <任务> [-e 名字=值]... [-t 超时分钟] [-o 日志文件] [-- 命令...]"
env_name="$1"; task="$2"; shift 2
[ -d "$here/envs/$env_name" ] || die "没有这个环境：$env_name"
for c in aws jq terraform; do command -v "$c" >/dev/null || die "要先装 $c"; done

envs=(); timeout_min=30; log_file=""; cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    -e) [[ "${2:-}" == *=* ]] || die "-e 要写成 名字=值"; envs+=("$2"); shift 2 ;;
    -t) [[ "${2:-}" =~ ^[0-9]+$ ]] || die "-t 是分钟数"; timeout_min="$2"; shift 2 ;;
    -o) log_file="${2:-}"; shift 2 ;;
    --) shift; cmd=("$@"); break ;;
    *) die "不认识的参数：$1" ;;
  esac
done

out="$(terraform -chdir="$here/envs/$env_name" output -json zairyu)"
region="$(jq -r .region <<<"$out")"
cluster="$(jq -r .cluster <<<"$out")"
family="$(jq -r --arg t "$task" '.task_definitions[$t] // empty' <<<"$out")"
[ -n "$family" ] || die "环境 $env_name 没有任务 $task（压测工具只在压测环境，要先给 loadtest_image_tag）"
case "$task" in
  bootstrap) container=db-bootstrap ;;
  migrate) container=db-migrate ;;
  *) container="$task" ;;
esac
log_group="$(jq -r '.log_groups.tasks' <<<"$out")"
[ "$task" = web ] && log_group="$(jq -r '.log_groups.web' <<<"$out")"
subnets="$(jq -c '.task_network.subnets' <<<"$out")"
sgs="$(jq -c '.task_network.security_groups' <<<"$out")"

# 换掉的命令和加的环境变量（JSON 由 jq 拼，参数里有空格、引号也不会出错）
env_json="$(printf '%s\n' "${envs[@]+"${envs[@]}"}" | jq -R 'select(length>0) | index("=") as $i | {name: .[:$i], value: .[$i+1:]}' | jq -s .)"
cmd_json="$(printf '%s\n' "${cmd[@]+"${cmd[@]}"}" | jq -R 'select(length>0)' | jq -s .)"
overrides="$(jq -n --arg n "$container" --argjson e "$env_json" --argjson c "$cmd_json" \
  '{containerOverrides: [{name: $n} + (if ($e|length) > 0 then {environment: $e} else {} end) + (if ($c|length) > 0 then {command: $c} else {} end)]}')"
netconf="$(jq -n --argjson s "$subnets" --argjson g "$sgs" '{awsvpcConfiguration: {subnets: $s, securityGroups: $g, assignPublicIp: "DISABLED"}}')"

echo "run-task: $env_name / $family（$region）${cmd[*]:+：${cmd[*]}}" >&2
arn="$(aws ecs run-task --region "$region" --cluster "$cluster" --task-definition "$family" --launch-type FARGATE \
  --network-configuration "$netconf" --overrides "$overrides" --started-by zairyu-ops --query 'tasks[0].taskArn' --output text)"
[ -n "$arn" ] && [ "$arn" != None ] || die "任务没起来（aws ecs run-task 没返回任务）"
id="${arn##*/}"
echo "run-task: 任务 $id，最多等 $timeout_min 分钟" >&2
# Ctrl-C、终端关掉时把任务也停掉（不然它在 ECS 上接着跑、接着花钱，压测环境 destroy 时还会被它挡住）
# shellcheck disable=SC2154 # arn、id、region、cluster 在上面赋过值
trap 'echo "run-task: 中断了，停掉任务 $id" >&2; aws ecs stop-task --region "$region" --cluster "$cluster" --task "$arn" --reason "run-task.sh interrupted" >/dev/null || true; exit 130' INT TERM HUP

deadline=$(( $(date +%s) + timeout_min * 60 ))
while :; do
  status="$(aws ecs describe-tasks --region "$region" --cluster "$cluster" --tasks "$arn" --query 'tasks[0].lastStatus' --output text)"
  [ "$status" = STOPPED ] && break
  if [ "$(date +%s)" -gt "$deadline" ]; then
    echo "run-task: 超时，停掉任务 $id" >&2
    aws ecs stop-task --region "$region" --cluster "$cluster" --task "$arn" --reason "run-task.sh timeout" >/dev/null
    exit 124
  fi
  sleep 10
done
trap - INT TERM HUP

desc="$(aws ecs describe-tasks --region "$region" --cluster "$cluster" --tasks "$arn")"
code="$(jq -r '.tasks[0].containers[0].exitCode // empty' <<<"$desc")"
reason="$(jq -r '.tasks[0].stoppedReason // ""' <<<"$desc")"

# 日志（流的名字：前缀/容器名/任务编号）。一页一页读到底
stream="$(jq -r '.log_groups.tasks' <<<"$out" | sed 's#.*/##')/$container/$id"
[ "$task" = web ] && stream="web/web/$id"
dest="${log_file:-/dev/stdout}"
token=""
: >"$dest" 2>/dev/null || true
while :; do
  page="$(aws logs get-log-events --region "$region" --log-group-name "$log_group" --log-stream-name "$stream" --start-from-head ${token:+--next-token "$token"} 2>/dev/null || echo '{}')"
  jq -r '.events[]?.message' <<<"$page" >>"$dest"
  next="$(jq -r '.nextForwardToken // empty' <<<"$page")"
  [ -z "$next" ] || [ "$next" = "$token" ] && break
  token="$next"
done

if [ -z "$code" ]; then echo "run-task: 容器没有退出码（$reason）" >&2; exit 1; fi
echo "run-task: 结束，退出码 $code${reason:+（$reason）}" >&2
exit "$code"
