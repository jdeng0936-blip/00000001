#!/usr/bin/env bash
# 云上压测（docs/loadtest-2026-12.md 第 7 节）一步一步跑：envs/loadtest 是一次性的环境，用完 teardown。docs/ops.md 12.5。
# 用法：./loadtest.sh <步骤>，按顺序：
#   up        建环境（terraform apply；envs/loadtest/loadtest.tfvars 照 loadtest.tfvars.example 写，两个 tag 先写成要推的提交号），
#             填随机的连接串和管理员令牌（已经有值的不动，所以 up 可以重跑）。服务个数是 0，还不用镜像
#   （接着推镜像：./build-image.sh loadtest、./build-image.sh loadtest --loadtest，打印出的 tag 要和 loadtest.tfvars 里的一样）
#   prepare   确认两个镜像都在仓库里，建账号和库（压测环境另外给 migrator 看统计的权限）、迁移
#   gen       灌 100 万个合成账号（tools/gen-dataset.js；本机约 8 分钟、约 12 GB，云上的时间要重量）。“现在”是灌的时刻，后面的 jobs 要在同一个日本日里跑
#   check     核对合成数据像不像真的（tools/dataset-check.js：时间和主人对得上、提醒记录和定时任务算的一样等，有一项不过任务就失败）
#   explain   语句的执行计划和用时（tools/pg-scale.js explain）
#   jobs      定时任务在大库上的用时（tools/pg-scale.js jobs --undo-remind）
#   run       起 WEB 个网页任务（默认 4）和 1 个 worker，发压的任务（GEN_THREADS 个线程，默认 3）按 CONCURRENCY 一级一级加（POOL=300000，第 7 节第 4 步）
#   cold      重启数据库（缓存清空）后马上跑一级（COLD_CONCURRENCY，默认 200），和 run 的同一级比
#   collect   存下数据库和服务的设置、这几个小时数据库、web、worker、发压任务的 CPU 和数据库的连接数
#   teardown  停掉还在跑的一次性任务，服务个数改成 0，terraform destroy（库、日志、镜像一起删，不留快照）
#   all       gen check explain jobs run cold collect（不含 up、prepare 和 teardown）
# 压测工具都用 migrator 的连接串（应用的表归它；RDS 的主账号读不了这些表），见 modules/zairyu/ecs.tf 的 loadtest。
# 每一步的输出存在 RESULTS（默认 ./loadtest-results/<UTC 日期>/），一步一个文件（JSON 和表格，没有密钥；合成数据里也没有真人的信息）。
# 可调的环境变量：USERS（1000000）、WEB（4）、GEN_THREADS（3）、CONCURRENCY（50,100,200,400,800,1200）、DURATION（60 秒一级）、POOL（300000）、
#   P95_LIMIT（300）、COLD_CONCURRENCY（200）。
# 要有：aws CLI v2（登录到压测的账号）、jq、terraform。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
envdir="$here/envs/loadtest"
results="${RESULTS:-$PWD/loadtest-results/$(date -u +%Y%m%d)}"
die() { echo "loadtest: $*" >&2; exit 2; }
for c in aws jq terraform; do command -v "$c" >/dev/null || die "要先装 $c"; done
mkdir -p "$results"

tf() { terraform -chdir="$envdir" "$@"; }
o() { tf output -json zairyu | jq -r "$1"; }
task() { # task <输出文件名> <超时分钟> [-e …] -- 命令…
  local name="$1" t="$2"; shift 2
  "$here/run-task.sh" loadtest loadtest -t "$t" -o "$results/$name.log" "$@"
  echo "loadtest: 输出在 $results/$name.log" >&2
}
scale() { # scale <web 个数> <worker 个数>
  local region cluster
  region="$(o .region)"; cluster="$(o .cluster)"
  aws ecs update-service --region "$region" --cluster "$cluster" --service web --desired-count "$1" >/dev/null
  aws ecs update-service --region "$region" --cluster "$cluster" --service worker --desired-count "$2" >/dev/null
  echo "loadtest: 等 web=$1、worker=$2 稳定下来" >&2
  aws ecs wait services-stable --region "$region" --cluster "$cluster" --services web worker
}
# 密钥有没有值（secret.sh status 的一行：“名字: 有值”）
filled() { grep -qx "$1: 有值" <<<"$status"; }
# 镜像在不在仓库里（<仓库地址>:<tag>）
has_image() {
  local ref="$1" repo tag
  repo="${ref%:*}"; tag="${ref##*:}"
  aws ecr describe-images --region "$(o .region)" --repository-name "${repo#*/}" --image-ids imageTag="$tag" >/dev/null 2>&1
}

step="${1:-}"
case "$step" in
  up)
    [ -f "$envdir/loadtest.tfvars" ] || die "先照 envs/loadtest/loadtest.tfvars.example 写 envs/loadtest/loadtest.tfvars"
    tf init -backend-config=backend.hcl -input=false
    tf apply -var-file=loadtest.tfvars
    status="$("$here/secret.sh" loadtest status)"
    if filled app_database_url && filled migrator_url; then echo "loadtest: 两个连接串已经有值，不动" >&2
    elif filled app_database_url || filled migrator_url; then die "两个连接串只有一个有值：./secret.sh loadtest db-urls --rotate 重新生成两个"
    else "$here/secret.sh" loadtest db-urls; fi
    if filled admin_tokens; then echo "loadtest: 管理员令牌已经有了，不动" >&2
    else "$here/secret.sh" loadtest admin-token loadtest >/dev/null; fi
    echo "loadtest: 环境建好了（服务个数 0）。下一步推镜像：./build-image.sh loadtest、./build-image.sh loadtest --loadtest（tag 要和 loadtest.tfvars 一样），再 ./loadtest.sh prepare" >&2 ;;
  prepare)
    for k in tasks services loadtest; do
      ref="$(o ".images.$k")"
      [ -n "$ref" ] || die "loadtest.tfvars 里没写 loadtest_image_tag"
      has_image "$ref" || die "仓库里还没有 $ref：先 ./build-image.sh loadtest（--loadtest 是压测工具的），打印出的 tag 和 loadtest.tfvars 不一样就改 tfvars 再 ./loadtest.sh up"
    done
    "$here/run-task.sh" loadtest bootstrap -o "$results/bootstrap.log"
    grep -h '"loadtestStats"' "$results/bootstrap.log" >&2 || true
    "$here/run-task.sh" loadtest migrate -o "$results/migrate.log"
    echo "loadtest: 账号、库、表都好了，下一步 ./loadtest.sh gen" >&2 ;;
  gen)
    task gen-dataset 90 -- node tools/gen-dataset.js --users="${USERS:-1000000}" --seed=1 ;;
  check)
    task dataset-check 30 -- node tools/dataset-check.js --json ;;
  explain)
    task pg-scale-explain 30 -- node tools/pg-scale.js explain --json ;;
  jobs)
    task pg-scale-jobs 60 -- node tools/pg-scale.js jobs --undo-remind ;;
  run)
    # 每秒 2,000 次要 4 个以上的网页进程（docs/loadtest-2026-12.md 第 5 节）；发压的一个线程约一个核，多开几个线程（任务是 4 vCPU）
    scale "${WEB:-4}" 1
    task "loadtest-web${WEB:-4}" 180 -e SYNTH_USERS="${USERS:-1000000}" -e POOL="${POOL:-300000}" -e CONCURRENCY="${CONCURRENCY:-50,100,200,400,800,1200}" \
      -e DURATION="${DURATION:-60}" -e P95_LIMIT="${P95_LIMIT:-300}" -e GEN_THREADS="${GEN_THREADS:-3}" -- node tools/loadtest.js ;;
  cold)
    region="$(o .region)"; db="$(o .db_identifier)"
    echo "loadtest: 重启数据库 $db（清掉缓存）" >&2
    aws rds reboot-db-instance --region "$region" --db-instance-identifier "$db" >/dev/null
    sleep 30
    aws rds wait db-instance-available --region "$region" --db-instance-identifier "$db"
    # 网页任务的连接池在重启时断了，会自己重连；等它们的 /api/ready 回来
    sleep 30
    task loadtest-cold 60 -e SYNTH_USERS="${USERS:-1000000}" -e POOL="${POOL:-300000}" -e CONCURRENCY="${COLD_CONCURRENCY:-200}" \
      -e DURATION="${DURATION:-60}" -e P95_LIMIT=100000 -e GEN_THREADS="${GEN_THREADS:-3}" -- node tools/loadtest.js ;;
  collect)
    region="$(o .region)"; db="$(o .db_identifier)"; cluster="$(o .cluster)"; ltfamily="$(o .task_definitions.loadtest)"
    aws rds describe-db-instances --region "$region" --db-instance-identifier "$db" \
      --query 'DBInstances[0].{class:DBInstanceClass,engine:EngineVersion,storage:AllocatedStorage,iops:Iops,multiAz:MultiAZ}' >"$results/db.json"
    aws ecs describe-services --region "$region" --cluster "$cluster" --services web worker \
      --query 'services[].{name:serviceName,desired:desiredCount,running:runningCount,taskDefinition:taskDefinition}' >"$results/services.json"
    start="$(date -u -d '-6 hours' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-6H +%Y-%m-%dT%H:%M:%SZ)"; end="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    metric() { # metric <文件名> <命名空间> <指标> <维度…>
      local file="$1" ns="$2" name="$3"; shift 3
      aws cloudwatch get-metric-statistics --region "$region" --namespace "$ns" --metric-name "$name" --dimensions "$@" \
        --start-time "$start" --end-time "$end" --period 60 --statistics Average Maximum >"$results/$file.json"
    }
    for m in CPUUtilization DatabaseConnections ReadIOPS WriteIOPS FreeableMemory; do
      metric "rds-$m" AWS/RDS "$m" Name=DBInstanceIdentifier,Value="$db"
    done
    # 网页任务、worker 的 CPU（服务里所有任务的平均和最大，百分比；对照本机“每个进程约 620 次/秒用满一个核”）和 Container Insights 的用量（CPU 单位，1024 = 1 vCPU）
    for s in web worker; do
      metric "ecs-$s-CPUUtilization" AWS/ECS CPUUtilization Name=ClusterName,Value="$cluster" Name=ServiceName,Value="$s"
      metric "ecs-$s-CpuUtilized" ECS/ContainerInsights CpuUtilized Name=ClusterName,Value="$cluster" Name=ServiceName,Value="$s"
    done
    # 发压的任务（不在服务里，按任务定义的 family 看；它自己的 genCores 也在 loadtest-web*.log 里）
    metric ecs-loadtest-CpuUtilized ECS/ContainerInsights CpuUtilized Name=ClusterName,Value="$cluster" Name=TaskDefinitionFamily,Value="$ltfamily"
    echo "loadtest: 存在 $results（把数字写进 docs/loadtest-2026-12.md，和容量模型比，第 7 节第 6 步）" >&2 ;;
  teardown)
    region="$(o .region)"; cluster="$(o .cluster)"
    # 还在跑的一次性任务（run-task.sh 起的，被 Ctrl-C 或断网丢下的）先停掉：有任务在跑时集群删不掉，任务的网卡也挡着子网和安全组
    arns="$(aws ecs list-tasks --region "$region" --cluster "$cluster" --started-by zairyu-ops --desired-status RUNNING --query 'taskArns[]' --output text)"
    if [ -n "$arns" ] && [ "$arns" != None ]; then
      for a in $arns; do aws ecs stop-task --region "$region" --cluster "$cluster" --task "$a" --reason "loadtest.sh teardown" >/dev/null; done
      echo "loadtest: 停了还在跑的一次性任务，等它们停下" >&2
      # shellcheck disable=SC2086 # 有意按空白分开成几个任务
      aws ecs wait tasks-stopped --region "$region" --cluster "$cluster" --tasks $arns
    fi
    scale 0 0 || true
    echo "loadtest: 删掉整个压测环境（库、日志、镜像，不留快照）。确认的话下面输入 yes" >&2
    tf destroy -var-file=loadtest.tfvars ;;
  all)
    for s in gen check explain jobs run cold collect; do "$0" "$s"; done ;;
  *) die "用法：$0 up|prepare|gen|check|explain|jobs|run|cold|collect|teardown|all（说明在文件开头）" ;;
esac
