# 运维手册（部署、备份、压力测试、应急）

适用于第一期：一台虚拟机，`compose.yaml` 起两个容器（应用 `app` + 反向代理 `caddy`），数据库是应用容器里卷上的一个 SQLite 文件。换成托管 PostgreSQL（方案 H，2026-12-08 决定）以后的做法见第 11 节“PostgreSQL”：库交给托管服务，定时任务交给 pg-boss，备份交给托管服务的时间点恢复。这份手册写于 2026-11-28；这一会话没有真实的云账号，下面的内容在本机的 Docker 上跑过（见各节的“验证过的”），真实上线时按“部署”一节从头走一遍。正式上线用 AWS（东京，大阪放备份副本）：Terraform 写在 `deploy/aws/`，从空账号建起来的步骤见第 12 节“AWS 上建起来”（2026-12-12，还没有在 AWS 上 apply 过）；第 3 至 5 节单台虚拟机的做法留着给本机和没有云账号时用。

## 1. 组成

| 部分 | 说明 |
|---|---|
| `Dockerfile` | `node:22.23.5-bookworm-slim`（固定到具体版本的 tag，升级时改这一行并跑 `npm test`、`npm run e2e`）。复制 `package.json` 和 `package-lock.json` 后跑 `npm ci --omit=dev`（只装两个运行时依赖 `pg`、`pg-boss` 和它们的依赖，严格按锁文件，装完清掉 npm 缓存），再复制 `src/`、`web/`、`data/`、`tools/backup.js`、`tools/db-migrate.js`、`tools/migrate-sqlite-to-pg.js`。依赖在构建时装好，运行时根目录照旧只读。用镜像自带的非 root 用户 `node`（uid 1000）运行；库在 `/data`、备份在 `/backups`（两个卷，目录权限 700）；`HEALTHCHECK` 每 30 秒请求一次 `/api/health`；`CMD ["node", "src/server.js"]`（不经过 npm，SIGTERM 直接到服务器） |
| `compose.yaml` | `app`：根目录只读（`read_only: true`），`/tmp` 挂 64MB 的 tmpfs（SQLite 的临时文件），`cap_drop: ALL`、`no-new-privileges`、`init: true`，不对外开端口，只给 Caddy 连；`TRUST_PROXY=1`、`SHUTDOWN_TIMEOUT_MS=25000`、`stop_grace_period: 35s`（要比前者长）；两个容器的日志都用 `journald` 驱动（`cache-disabled`，不另存本地缓存），由主机的 journald 按时间删（见下一行和“请求日志”）。`caddy`：`caddy:2.11.9-alpine`，开 80、443（含 HTTP/3 的 443/udp）。两个可选的（profile，不加 `--profile` 不起）：`worker`（`--profile worker`，同一个镜像跑 `node src/jobs.js`，PostgreSQL 时是常驻的 pg-boss 工作者，没有 HTTP 所以关掉镜像的存活检查）；`postgres`（`--profile pg`，**只给本机开发**：`postgres:16.15-bookworm`，`pg_isready` 健康检查，数据在卷 `pgdata`，不对外开端口，密码取 `deploy/.env` 的 `PG_DEV_PASSWORD`）。`app`、`worker` 对 `postgres` 是 `required: false` 的依赖：起了就等它健康，没起不等 |
| `deploy/journald-zairyu.conf` | 主机 journald 的设置：`MaxRetentionSec=89day`、`MaxFileSec=1day`（每天换一个文件、删掉最新一条也早于 89 天的文件，任何一条最多留 90 天）。**部署时必须装**（“部署”第 1 步）：Docker 的 `json-file` 只能按大小轮换，按大小留的话人少的时候会留好几个月，和隐私政策第 2 条“保存 90 天”不符。这是整台主机的设置，主机自己的系统日志也按这个期限删 |
| `deploy/Caddyfile` | 自动申请和续期证书（Let's Encrypt）、80 跳到 443、gzip/zstd、给每个请求加 `X-Request-Id`（应用在 `TRUST_PROXY=1` 时沿用它）、主动健康检查 `/api/ready`（10 秒一次，应用没就绪或在停机收尾时不往那边转）。Caddy 不写访问日志（完整地址里可能有退订令牌），访问日志由应用写 |
| `deploy/env.example` | 环境变量的样板，复制成 `deploy/.env`（`chmod 600`，不要提交；`.gitignore` 已挡 `.env`，`.dockerignore` 挡住 `deploy/.env`） |
| `deploy/aws/` | AWS 上的部署（Terraform：ECS Fargate 的 web 和 worker、ALB、RDS PostgreSQL 16、KMS 多区域密钥、Secrets Manager、告警），三个环境（正式、压测、大阪演练）和运维脚本；外部拨测和 PITR 落后的检查是两个小 Lambda（`deploy/aws/lambda/`）。见第 12 节。AWS 上不用 Caddy 和 journald：HTTPS 由 ALB 做，日志进 CloudWatch Logs（60 天） |

### 环境变量

应用的全部变量见 README“运行”。部署相关的几项：

| 名称 | 在哪里设 | 说明 |
|---|---|---|
| `SITE_DOMAIN` | `deploy/.env` | 对外的域名，Caddy 用它申请证书。compose 的变量替换要读它，所以命令一律带 `--env-file deploy/.env`（没带的话 compose 直接报错说明） |
| `APP_URL` | `deploy/.env` | `https://` 加域名，邮件里的链接用。`MAIL_SENDER` 是 `http`、`smtp` 时必填 |
| `ADMIN_TOKENS` | `deploy/.env` | `名字:令牌`，令牌用 `openssl rand -base64 33` 生成；见“轮换管理员令牌” |
| `ANTHROPIC_API_KEY` | `deploy/.env` | 助手用；见“轮换 API key” |
| `MAIL_*`、`SMTP_*`、`BILLING_*`、`REMINDERS_ENABLED` 等 | `deploy/.env` | 见 README。`MAIL_SENDER=http` 时 `APP_URL`、`BILLING_PLANS`、`BILLING_BANK_TEXT` 不填不启动（有意的） |
| `MAIL_RATE_PER_SEC`、`MAIL_CONCURRENCY` | `deploy/.env`（可选）；AWS 是 `app_env` | 真实发信时每秒最多几封（默认 5，所有进程合在一起）、一轮里同时发几封（默认 4）。发信商给了限额以后要改，算法见第 2 节“发信的快慢”。写错了 web、worker 都不启动 |
| `PORT`、`DB_FILE`、`BACKUP_DIR`、`TRUST_PROXY`、`SHUTDOWN_TIMEOUT_MS` | `compose.yaml` | 由部署方式决定，不放进 `.env` |
| `PROXY_REQUEST_ID`、`KEEPALIVE_TIMEOUT_MS`、`DEPLOY_ENV` | AWS 上由 Terraform 设（`deploy/aws/modules/zairyu/ecs.tf`） | ALB 后面：`PROXY_REQUEST_ID=0`（ALB 不生成请求编号，客户端带的不用）、`KEEPALIVE_TIMEOUT_MS=160000`（比 ALB 的空闲超时 150 秒长）、`DEPLOY_ENV` 是环境名。compose 不设（和以前一样）。见 12.7 |
| `LOADTEST_FAKE_LLM`、`FAKE_LLM_MS` | 只在压测环境（`deploy/aws/envs/loadtest`） | 助手用假模型（`src/fake-llm.js`）；`DEPLOY_ENV` 不是 `loadtest`、配了 `ANTHROPIC_API_KEY` 或会真的发信时不启动。见 12.5 |
| `DATABASE_URL` | `deploy/.env`（换成 PostgreSQL 时） | 设了就用 PostgreSQL（README“数据库”），不设用 `/data` 里的 SQLite。托管 PG 写 `sslmode=verify-full&sslrootcert=/run/secrets/db-ca.pem`（CA 文件由下一行的 `DB_CA_FILE` 只读挂进容器）。连的不是本机或 compose 里的 `postgres` 时，没写 `sslmode=verify-full` 的（没写、`require`、`no-verify` 等）应用、worker、迁移工具都不启动，报一行原因；本地开发确实不加密时设 `PG_ALLOW_INSECURE=1`（正式环境不设）。含密码：只放在 `.env` 或密钥管理里，`.env` 权限 600、不进仓库；应用的日志和报错里密码一律换成 `***`。换密码时先在数据库加新密码、改 `.env`、重启容器，再删旧密码 |
| `PG_POOL_MAX`、`PG_SCHEMA`、`PG_MIGRATE`、`PG_*_TIMEOUT_MS` | `deploy/.env`（可选） | 连接池大小（默认 10）、schema、打开时是否自动迁移、几个超时（README“数据库”）。几个进程的连接池合计不超过数据库的 `max_connections` |
| `LOG_REQUESTS` | `deploy/.env`（可选） | 请求日志，默认 `1`，`0` 关 |
| `CHAT_DAILY_MAX` | `deploy/.env`（可选） | 助手全站每 24 小时最多回答几句，默认 5000（滚动 24 小时，按分钟取整，往严的方向最多偏 1 分钟；库里每分钟一行，调到每天几万句也不会让每问一句变慢；每句最多调 6 次模型，按模型的价格算出每天的费用上限再定）。用完时标准错误里有一行“助手全站限额已用完”，监控看到就告警 |
| `AI_DAILY_USD`、`AI_MONTHLY_USD`、`AI_USER_DAILY_USD`、`AI_DOWNGRADE_MODEL`、`AI_DOWNGRADE_AT`、`AI_RESERVE_USD` | `deploy/.env`（可选） | 助手按金额的上限（全站每天、每月，每个账号每天；快到上限时换用的便宜模型；每一句开始时预留的花费，默认 0.5 美元，正在答的几句的预留一起算进全站上限，几台应用机同时答也最多超出一句，见 `src/aicost.js` 开头），默认 300 / 6000 / 1 美元、不换模型，**要负责人按预算定**（`docs/handoff/owner-inputs.md` 第 11 节）。写错了不启动。全站的到了时标准错误里有一行“助手全站花费上限已到”（一小时最多一行），监控看到就告警。Anthropic 控制台另外设花费上限和告警（应用里的数是按价目表估算的，以控制台的账单为准） |
| `JOBS_IN_WEB` | `deploy/.env`（可选） | 默认 `1`：网页进程自己跑定时任务（见“定时任务”）。`0`：网页进程不跑。SQLite 时由主机的 cron 跑 `npm run jobs`、`npm run remind`，这时 `REMINDERS_ENABLED` 不能是 `1`（启动时检查）；PostgreSQL 时由 `worker`（`npm run jobs` 常驻）领 pg-boss 的任务，`REMINDERS_ENABLED=1` 照常有效 |
| `PGBOSS_SCHEMA`、`PGBOSS_POOL_MAX`、`PGBOSS_MIGRATE` | `deploy/.env`（可选，PostgreSQL 时） | pg-boss 的 schema（默认 `pgboss`，不能和 `PG_SCHEMA` 一样）、每个进程给它的连接数（默认 3）、启动时是否迁移 pg-boss 的表（默认 `1`）。见第 11 节 |
| `DB_CA_FILE` | `deploy/.env`（托管 PG 时） | compose 的变量：云厂商的 CA 文件在主机上的路径（例如 `./deploy/db-ca.pem`，不进仓库），compose 把它只读挂到 `app`、`worker` 的 `/run/secrets/db-ca.pem`。没设时挂的是空文件，`DATABASE_URL` 里 `sslrootcert` 指它时启动报“CA 文件是空的”。compose 命令要带 `--env-file deploy/.env` 才读得到 |
| `PGBOSS_MIGRATE_URL` | 部署命令行（不写进 `.env`） | 只给 `tools/db-migrate.js`：pg-boss 的表用这个连接串（`app` 账号）迁移。两个账号时 `DATABASE_URL` 是 `migrator` 的，pgboss 归 `app`，不给它时 db-migrate 跳过 pg-boss 的表（第 11.4 节） |
| `BACKUP_KEEP` | `deploy/.env`（可选） | 备份留几份，1 到 14，默认 7（每天一份；隐私政策写的是备份最长保留 14 天） |
| `APP_VERSION` | 命令行 | 镜像的 tag（`zairyu-navi:${APP_VERSION}`），回滚用；不设是 `latest` |

## 2. 应用自己做的事

- **安全相关的响应头**（每个响应都带，`test/ops.test.js`）：`Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'`（没有 `unsafe-inline`：网页的脚本和样式都在 `web/*.js`、`web/*.css` 里，HTML 里没有内联脚本、`<style>`、`style=""` 和 `on…=` 属性；首页原来从 Google Fonts 加载字体，已去掉，改用系统字体，所以页面不再连外站）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`、`Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()`、`Cross-Origin-Opener-Policy` 和 `Cross-Origin-Resource-Policy: same-origin`。`Strict-Transport-Security: max-age=31536000` 只在 `TRUST_PROXY=1` 且 `X-Forwarded-Proto` 的最后一段是 `https` 时带（没加 `includeSubDomains`、`preload`：同一域名下别的子域名的情况不知道，要加时负责人定）。退订页（不带脚本的小页面）用自己的一条 CSP，按样式的哈希放行。`npm run e2e` 的倒数第二步打开每个页面，确认样式和脚本都加载了、控制台没有 CSP 的报错（并先往页面里塞一段内联脚本，确认这项检查真的能发现违规）。
- **静态文件的缓存**：`Cache-Control: no-cache` 加 `ETag`、`Last-Modified`；浏览器带 `If-None-Match` 来问、文件没变时 304。文件名没有带内容的哈希，所以不用长缓存，发布后马上生效。接口一律 `no-store`。
- **存活和就绪**：`GET /api/health`（存活）只要进程还能回答就是 200，不碰数据库，容器的 `HEALTHCHECK` 用它（返回 `{ ok, nodes }`）。`GET /api/ready`（就绪）：读得了表结构（`readable`）、建表和补列都做过（`migrations`：建表语句里的每张表、每个索引都在，`users` 有 `version` 列）、库能写（`writable`：开一个写事务写一行再回滚，什么都不留下），并且没在停机收尾，才是 200 `{ ok: true, failed: [] }`；否则 503 和没过的几项（`readable`、`migrations`、`writable`、`shutting-down`）。Caddy 用它决定往不往应用转。
- **停机收尾**（SIGTERM、SIGINT）：先停定时器（提醒、展示费、发件箱重试），不再接新连接，`/api/ready` 变 503；手上的请求在 `SHUTDOWN_TIMEOUT_MS`（默认 25 秒）之内照常回答（回答后关掉连接），超时的强制断开；正在发的那一轮邮件不再占新的，占下还没发的放回去（不算试过），手上的几封发完；刚回答完的请求要的验证码照样发出去（同样有时限）；关数据库，以 0 退出。日志里有 `{"msg":"shutdown"}` 和 `{"msg":"stopped","forced":N}`（`forced` 是被强制断开的请求数）。再收到一次信号就不等了（退出码 1）。助手的一轮最长 120 秒，停机时正在回答的会被断开，用户重发即可。
- **请求日志**：标准输出一行一个 JSON：`{"t","msg":"request","rid","method","route","status","ms"}`，`TRUST_PROXY=1` 时另有截短的 `ip`（IPv4 去掉最后一段，IPv6 只留前 3 段）；响应没发完连接就断了的带 `"aborted": true`。`route` 是模板（`/api/users/:id/plan`），不是真实地址：不写查询参数（退订令牌在那里）、账号编号、请求体、令牌、邮箱。成功的 `/api/health`、`/api/ready` 不记（每 10 至 30 秒一次，会淹没别的）。每个响应带 `X-Request-Id`：`TRUST_PROXY=1` 时沿用 Caddy 给的（只收 8 至 128 个字母、数字和 `. _ : -`），否则自己生成。出错时（500）的错误说明照旧写到标准错误。**保存 90 天**（隐私政策第 2 条，里面有截短的来源地址）：日志进主机的 journald，由 `deploy/journald-zairyu.conf` 按时间删；看日志照旧用 `docker compose --env-file deploy/.env logs app`，或 `journalctl CONTAINER_TAG=zairyu-<容器名>`。不要把日志另外拷到别处长期保存；应急时导出的 `incident-日期.log` 处理完就删（最迟 90 天）。
- 库文件以 600 权限建（服务器启动时 `umask 077`）。
- **定时任务**（`src/jobs.js`）：每分钟一轮做这几样：新咨询通知、展示费（每小时一次）、发件箱重试、定期清理（过期的验证码和限流记录、发件箱的正文和地址等，`purgeExpired`）、按保存期限分批删除（`applyRetention`，见下）。**都不在网页请求里做**（以前找回账号、绑定邮箱等几个请求会顺手清理，已经去掉）。默认（`JOBS_IN_WEB=1`）由网页进程自己跑；设 `JOBS_IN_WEB=0` 后网页进程一样都不跑（只在请求里排了验证码等邮件时马上发一次），由主机的 cron 跑：

  ```
  # 每分钟：新咨询通知、展示费、清理和保存期限、发件箱
  * * * * * cd /srv/zairyu-navi && docker compose --env-file deploy/.env exec -T app node src/jobs.js >> /var/log/zairyu-jobs.log 2>&1
  # 每小时第 7 分：期限提醒邮件（日本时间 9 点到 21 点）
  7 0-12 * * * cd /srv/zairyu-navi && docker compose --env-file deploy/.env exec -T app node src/scheduler.js >> /var/log/zairyu-remind.log 2>&1
  ```

  `npm run jobs` 输出一行 JSON（`{"msg":"jobs", billing, notify, outbox, retention}`，只有数量）。几种方式同时跑也不会重复发（去重和占位都在库里）。

  **PostgreSQL 时（设了 `DATABASE_URL`）不用上面这两行 cron，也不用进程里的定时器**，交给 pg-boss（`src/queue.js`）：五个队列 `zn-notify`（每分钟）、`zn-billing`（每小时第 7 分）、`zn-maintain`（每分钟，清理和保存期限）、`zn-outbox`（每分钟，另外别的任务排了邮件时马上排一次）、`zn-remind`（`REMINDERS_ENABLED=1` 时，按 `REMINDER_INTERVAL_MIN` 换算成日本时间 `REMINDER_HOUR` 点到 23 点的 cron）。`JOBS_IN_WEB=1` 时网页进程同时是工作者；`JOBS_IN_WEB=0` 时起 `worker`（`docker compose --env-file deploy/.env --profile worker up -d worker`，可以起几个）。几台网页机、几个 worker 同时在跑时每一轮只跑一次（定时由 pg-boss 在库里抢租约只排一个任务，任务用 `SKIP LOCKED` 只交给一个工作者，队列策略不让两轮叠在一起），失败的按指数退避重试 3 次（30 秒起、最长 10 分钟），日志只有数量（`{"msg":"job", queue, ms, …}`，出错是 `{"msg":"job.failed", queue, retry, error}`，错误说明去掉邮箱和库的密码）；另外每做完一轮一行 `{"msg":"job.done", queue, ms}`，一轮跑太久一行 `job.slow`，事件循环被堵住一行 `eventloop.stall`（只有队列名和毫秒数，看卡住用，11.3）。`npm run jobs -- --once` 照旧只跑一轮就退出（手动补跑）。所有进程的定时设置（`REMINDERS_ENABLED`、`REMINDER_INTERVAL_MIN`、`REMINDER_HOUR`）要一样：每个进程启动时都把定时写进库里，最后启动的那个说了算。
- **发信的快慢**（2026-12-22，`src/mailer.js`、`src/store-common.js` 的 `PRIO` 和 `GATE`；测量见 `docs/loadtest-2026-12.md` 第 9 节）。只管真实发信（`http`、`smtp`）。
  - **先后**：验证码和账号安全的通知最先，再是服务商和账单，再是提醒（今天、明天、2 到 7 天，每一档里真正的期限在前；看的是还剩几天，不是账本 `reminder_sends.stage`：确定申告 3 月 8 日的第二封账本里记 1，排在 2 到 7 天的第 6 档，不和真的“明天到期”的抢；2 月 16 日起的确定申告第一封在最后一档 7，而且排在这一档别的邮件后面，那些邮件的 `next_try_at` 写成 30 天前，不是坏了）。看排着多少：

    ```
    SELECT COALESCE(prio, CASE WHEN kind IN ('pnotice','billing') THEN 1 WHEN kind='reminder' THEN 2 ELSE 0 END) AS lane, count(*), min(created_at) FROM outbox WHERE next_try_at IS NOT NULL GROUP BY 1 ORDER BY 1;
    SELECT to_timestamp(paused_until_us / 1e6) AS paused_until, streak, round(1e6 / NULLIF(slow_step_us, 0), 1) AS slowed_to, to_timestamp(slow_at_us / 1e6) AS slowed_at FROM mail_gate;
    -- 正在停着的话 paused_until 在现在以后；streak 是连着被限流几次；slowed_to 是最近一次被限流后降到每秒几封，从 slowed_at 起每分钟快一成，直到 MAIL_RATE_PER_SEC（没被限过是空的）
    ```
  - **网页进程**在请求里排了验证码以后马上发一次，只发最先的那一档；提醒只由定时任务发（worker，或 `JOBS_IN_WEB=1` 时网页进程里的定时器）。管理员的 `POST /api/admin/reminders/run`、`billing/run` 真实发信时也只当场发到服务商和账单那一档，提醒排好以后由定时任务在一分钟内开始发，所以返回的 `sent` 可能是 0。
  - **每秒封数**（`MAIL_RATE_PER_SEC`）由库里的一行（`mail_gate`）对所有进程一起算，时刻用数据库的时钟。填多少：发信商给的每秒限额 × 0.8（留给重发和别的系统；本机量到任何连续 1 秒里会比设的多出一到三封）；没确认之前用默认的 5。按天的限额也要够：高峰日的封数加平时的（验证码、通知）。
  - **同时几封**（`MAIL_CONCURRENCY`）至少要 每秒封数 ×（发一封要几秒 + 0.02），再乘 1.5。例：每秒 17 封、每封 0.2 秒，17 × 0.22 × 1.5 ≈ 6。设大了没有坏处，封数由上限管着；但发信商限制同时的连接数时不要超过它：同时最多的连接 = 所有 worker 合在一起的一轮（`zn-outbox` 一次只有一轮在跑）`MAIL_CONCURRENCY` 个，加每个网页进程最多 `MAIL_CONCURRENCY` 个。连接池（`PG_POOL_MAX`，默认 10）不用跟着加：等发信商回答的时候不占数据库的连接。
  - 发完一批要多久（上限用满时）：封数 ÷ 每秒封数。36.5 万封（100 万用户的高峰日）：5 封/秒约 20 小时、7 封/秒约 14.5 小时、10 封/秒约 10 小时、17 封/秒约 6 小时、34 封/秒约 3 小时。**“明天”“今天”两档过了当天 24 点（日本时间）就不再发**（发之前会再看一眼，`scheduler.prepare`），所以 3 月 15 日（2026-12-23 改提醒以前还有 10 月 31 日、11 月 1 日、3 月 14 日）从 9 点起算只有 15 个小时，每秒少于 7 封会有人收不到；**收不到的不只是年末调整**：先后先看是今天还是明天，再看是不是真正的期限，所以 11 月 1 日说到“明天是真正的期限”（例如在留期满日的前一天）的邮件，多半和年末调整合在一封里、按年末调整的那一档排，没有优先，发得太慢时和别人一样的比例收不到；没有合在一起的排在全部年末调整后面，最先收不到。10 万用户的合成数据里是 394 封（390 封合在一起、4 封单独；当天到期的真正期限 452 封，照旧最先）。先后的规则是定好的，没有改；要改的话见 `docs/loadtest-2026-12.md` 9.5。7 天前那一档（10 月 25 日）、确定申告的第一封（2 月 16 日，到 3 月 7 日都有效）和第二封（3 月 8 日，到 3 月 14 日都有效）发不完第二天接着发。
  - **发信商说太快了**（HTTP 429、带 `Retry-After` 的 503；SMTP 的 421、说到速率或限额的 4xx）：所有进程一起停，第一次按 `Retry-After`，没说就 5 秒；停完先放一封去试，又被限就停得更久（10、20、40 秒……最多 5 分钟，`Retry-After` 更长的听它的，最多 1 小时）。放开以后速度先降到当时的七成，再每分钟快一成，回到 `MAIL_RATE_PER_SEC` 为止（最慢每秒 0.5 封）：设得比对方的限额高时，会自己在限额下面一点来回，不会一直“发一小串、停 5 秒”，但每隔几分钟仍会停一次，验证码跟着停，所以还是要按下面的告警把上限改对。被限的那封不算试过；同一封被限过、这之后别的都发得出去、它又被限，就只当它自己的失败（按退避重试），不再让大家停。SMTP 应答里的收件地址先去掉再看文字（地址是要验证码的人随便填的）。每停一次一行 `{"msg":"mail.throttled", pauseMs, streak, ratePerSec, retryAfterMs}`（`ratePerSec` 是降到每秒几封），好了一行 `mail.resumed`。排了 24 小时还在被限的邮件按普通的失败算（试 6 次后放弃），不会永远转。
  - cron 跑的（SQLite、`JOBS_IN_WEB=0`）：真实发信时 `npm run jobs` 一轮最多发 55 秒、`npm run remind` 最多 50 分钟，没发完的留给下一轮。
  - 滚动发布 009 号迁移前的旧进程还在跑时：旧进程按老办法（不分先后、不限速、每次都从头翻排队的）发，不会重复发，但先后和每秒封数在旧进程停掉以前不保证。**不要在高峰日发布这一版**。
    2026-12-23 起年末调整只在 10 月 25 日发一封，上面说的 10 月 31 日、11 月 1 日不再是高峰（10 万用户的合成数据各 2,261、1,489 封，原来各 36,471 封），11 月 1 日“明天到期”的没有优先也就不要紧了。3 月 15 日还有同样的情形，只是少：当天到期的确定申告先发，单独说“明天到期”的在后面，所以这天每秒要够（`docs/loadtest-2026-12.md` 第 10 节）。
  - **高峰日的检查单**（10 月 25 日、2 月 16 日、3 月 8 日、3 月 15 日。2026-12-23 改了提醒以后，100 万用户 10 月 25 日约 36 万封、2 月 16 日约 35 万封；3 月 8 日、15 日没有人点“我今年不用申告”时各约 34 万封，三成人点时各约 24 万封；3 月 14 日只剩约 2 万封，不再是高峰（`docs/loadtest-2026-12.md` 第 12 节）——由 10 万用户的合成数据按 10 倍推算，点的比例是假设。按用户数比例算）。**当天 24 点以前必须发完的只有 3 月 15 日**；另外三天发不完第二天接着发（10 月 25 日的到 11 月 1 日、2 月 16 日的到 3 月 7 日、3 月 8 日的到 3 月 14 日都有效），急的（今天、明天到期的）照旧先发：
    1. 前一周：发信商后台的每日、每秒限额够不够；新账号的预热做完没有；`MAIL_RATE_PER_SEC` × 15 小时 × 3600 要大于预计的封数（开着提醒的人数 × 0.9；上线后换成真实的数。3 月 8 日、15 日可以先看 2 月 16 日以后点“今年不用”的人数：`SELECT count(*) FROM reminder_mutes WHERE due='2027-03-15'`，按那一年改日期）。
    2. 高峰日当天和前一天都不发布新版本（10 月 24、25 日，2 月 15、16 日，3 月 7、8 日，3 月 14、15 日；第一次发布带“今年不用申告”、4-5 完成日期、确定申告三封换日子这些改动的版本，要避开的日子更多，见下面）。前一天看 `mail_gate` 没有停着；发件箱里没有前一天剩下的。
    3. 当天 9 点 15 分：第一轮排完（100 万用户约 8 分钟）；worker 日志里 `zn-outbox` 每两分钟一行 `job`，`sent` ÷ 120 应接近 `MAIL_RATE_PER_SEC`。低很多：`MAIL_CONCURRENCY` 不够（按上面的算法加），或发信商变慢。
    4. 自己走一次“找回账号”，验证码应在几秒里到。
    5. 中午：worker 日志里有没有 `mail.behind`（今天、明天到期的提醒按这一轮的快慢 24 点之前发不完；`n` 还剩几封，`perSec` 这一轮每秒几封，`canSend` 到 24 点还发得了几封；每轮算一次，AWS 上会告警）。早上 9 点刚过第一轮就会算，不用等到中午。有的话提高 `MAIL_RATE_PER_SEC`（在限额以内）重新发布 worker 和 web。
    6. 第二天：看有没有 `{"msg":"mail.late", n, last}`（前一天没轮到、过了日子没有发的 `n` 封，其中 `last` 封以后也不会再有邮件说这件事（当天到期的，和只发一封的年末调整、住民税）；`last_error` 是“排得太久，过了日子”，和“发之前已不需要”（办完了、退订了）分开；一封里只有一部分过了日子的照发，没有这个 `last_error`，但 `n` 里也算 1 封），`failed`、`dropped` 和退订的人数有没有比平时多。发信商停了大半天时：普通的提醒试 5 次（约 15 小时）以后记 `failed`；有年末调整或住民税的（全年只有这一封）之后每 12 小时再试，到到期日当天 24 点为止；有确定申告第一封的到 3 月 7 日 24 点、第二封的到 3 月 14 日 24 点为止，不用手动补。最后半天越试越密（每次隔剩下时间的一半，`src/store-common.js` 的 `retryMs`），最后一次在 24 点前 2 小时以内：发信商那天 22 点以前好了就赶得上，再晚的多半记成 `failed` 或算进 `mail.late`。3 月 8 日的一直没发完、拖到 14 日的：它们在第 6 档，`mail.behind` 不数（只数今天、明天到期的几档），14 日中午自己看一眼上面那条 SQL，还有就提高每秒封数；过了 24 点的算进 `mail.late`，15 日还有最后一封。发信商说不收这个地址的（HTTP 400、422，SMTP 对 RCPT TO 答 5xx）这两种最多只试 3 天，免得对着坏地址试几周；它把好地址也都这样退回来、坏了 3 天以上时，那些会记成 `failed`，不会自己再排。
  - **第一次发布“确定申告在 2 月 16 日、3 月 8 日、3 月 15 日”的版本**（2026-12-23 改的；这个产品还没有部署过，下面说的“旧版本”是两个没有部署过的提交：edb10a6，第二封还在 3 月 14 日；f39ebba，三封在 3 月 8、14、15 日）：
    - 最好在 2 月 15 日以前发布。没有迁移，退回旧版本也不用改库。照平常的办法滚动发布就行（12.3，新旧 worker 会一起跑几分钟），不用先停旧的。
    - 2 月 16 日到 3 月 6 日之间才发布的：不会发两封；已经收到过第一封的不再发，没有的在升级后第一轮一次补上，那天就是高峰日，按上面的检查单做。
    - **3 月 7 日到 15 日、10 月 24、25 日不发布**：3 月 8 日到 14 日之间升级，第一轮会把第二封一次发给几乎所有人；而且新旧进程一起跑的那几分钟里才打开提醒、或者才改回“今年不用”、取消 4-5 完成的人（第一封没收到过的），可能当天收到两封（旧进程当成第一封、新进程当成第二封，各占各的档）。
    - 旧进程不认识 2 月的第一封（f39ebba）和 3 月 8 日的第二封（两个都是），拿到会当成“不需要了”丢掉（账本记 `dropped`），新进程下一轮再排，最后还是一封。第一封总是单独一封，所以别的事不会受影响；第二封和别的事合在一起时，edb10a6 会去掉确定申告照发、账本也记 `dropped`，之后能补；f39ebba 会照发而把它记成发过，那个人就没有第二封了。f39ebba 没有部署过，没有为它另做办法。
    - 退回旧版本：第二封已经发过的，3 月 14 日不会再发；排着还没发的被旧进程丢掉，3 月 14 日由旧版本补。
- **保存期限**（2026-12-08 负责人决定，隐私政策第 6 条；`src/store-common.js` 的 `RETENTION`，`src/store/sqlite/maintenance.js` 和 `src/store/pg/maintenance.js` 的 `applyRetention`）：操作记录 13 个月；发件箱的收件地址和正文 30 天清空、整行 13 个月删除（还在排队的不删）；提醒发送记录（`reminder_sends`）和“今年不用申告”的记录（`reminder_mutes`，2026-12-23 起）到期日以后 13 个月；助手对话每一轮 12 个月（按轮删，最后一次对话超过 12 个月的整行删）；每个账号每天的 AI 花费 2 天；全站每天的 AI 用量和“资料库暂无”统计 400 天；咨询（连同回复和行政书士的核对）在最后一次动静（发出、回复、改状态、核对；`inquiries.last_at`，旧库打开时按发出、最后一条回复、核对的更新时间补）之后 24 个月（“咨询结束后 2 年或删号”）；验证码和限流记录照旧（失效后 24 小时、24 小时）。每批最多 500 行、一个短事务，一轮最多 20 批，删不完的下一轮接着删；每批按（时间, 主键）的先后删最早的那些、从上一批停下的地方往后接着找（2026-12-11 起，以前每批从头找，PostgreSQL 上有别的长事务开着时后面的批越读越多，`docs/loadtest-2026-12.md` 第 4 节），积压时两种存储删的是同样的行（提醒发送记录、“今年不用申告”的记录和每天的 AI 花费只按日期：先删早的那几天，同一天的一轮删不完时删哪几行两边可以不一样，删的数一样）；日志里写“保存期限：删掉 audit N，…”（只有数量）。按期限删的语句都有索引（`test/phase0.test.js` 用 `EXPLAIN QUERY PLAN` 查）。
- **助手的花费**（`src/aicost.js`）：每次对话（含工具循环里的几次请求）结束后，按天和模型把请求数、输入、输出、缓存写入、缓存读取的 token 数和按价目表估算的花费记进 `ai_usage`，并记到这个账号当天的花费上（`ai_user_spend`，2 天）；标准输出写一行 `{"msg":"chat.usage", model, downgraded, ok, requests, inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, usd}`（没有账号、没有内容）。管理后台“AI 花费”页按天看（`GET /api/admin/ai-usage`），包括缓存读取占输入的比例（提示缓存的命中情况，上线后用两周真实数据重算每月的花费）。
- **限流**（README“写进代码的合规规则”里的“限流”）：次数存在库里的 `rate_events`（全站的助手限额按分钟累计，存在 `rate_minutes`），重启、发布新版本都不清零，每分钟清掉 24 小时以前的。改成按分钟累计的那一版（2026-12-10，`src/pg/006_rate_minutes.sql`）升级时把旧的全站助手限额的记录按分钟抄进 `rate_minutes`，原来的留着（24 小时内清掉）；之后两边各记各的（滚动发布时新旧进程互相数不到那几分钟记的）：回滚到它之前的版本时，旧版本数得到升级前记的，数不到新版本这段时间记的（最多再放过新版本跑的那段时间里问的句数），回滚以后再升级也不再抄回滚期间记的。删号、换绑和解除邮箱时按账号和邮箱的哈希删掉它们的限流记录，走 key 里第一个、第二个哈希的两个表达式索引（2026-12-11，`src/pg/007_rate_hash_idx.sql`，SQLite 旧库打开时补上；以前是整表扫）。放在 Caddy 后面要开 `TRUST_PROXY=1`（`compose.yaml` 已开），否则所有人的来源地址都是 Caddy、一起被限。

## 3. 部署

这一节是单台虚拟机（compose）的做法。AWS 上（正式上线用的）见第 12 节：第一次从空账号建起来是 12.2，发布和回滚是 12.3（先跑迁移的一次性任务，再滚动换 web 和 worker）。

第一次：

1. 准备一台虚拟机（2 vCPU、2GB 内存、20GB 磁盘足够；见“压力测试”），装 Docker Engine 和 compose 插件；防火墙只开 22、80、443。装上日志的保存期限（隐私政策第 2 条“保存 90 天”，没装就不要上线）：`sudo install -D -m 644 deploy/journald-zairyu.conf /etc/systemd/journald.conf.d/zairyu.conf && sudo systemctl restart systemd-journald`，再用 `systemd-analyze cat-config systemd/journald.conf | grep -E 'MaxRetentionSec|MaxFileSec'` 确认生效。
2. 域名的 A（和 AAAA）记录指向这台机器。
3. 取代码：`git clone … && cd zairyu-navi`（只需要仓库里的这个目录）。
4. `cp deploy/env.example deploy/.env && chmod 600 deploy/.env`，填好（管理员令牌、`APP_URL`、发信、`BILLING_*`、`ANTHROPIC_API_KEY`）。用托管 PostgreSQL 时另外：云厂商的 CA 文件（根证书包，从云厂商的文档下载并核对校验值）放到 `deploy/db-ca.pem`（`chmod 644`，不进仓库，`.gitignore` 里有），`deploy/.env` 里设 `DB_CA_FILE=./deploy/db-ca.pem` 和 `DATABASE_URL=…?sslmode=verify-full&sslrootcert=/run/secrets/db-ca.pem`（第 11 节）。换 CA 时先把新旧两份合在这一个文件里，重启容器。
5. `docker compose --env-file deploy/.env up -d --build`
6. 检查：`docker compose --env-file deploy/.env ps`（`app` 是 healthy）；`curl -sI https://域名/api/ready`（200，带 `strict-transport-security`、`x-request-id`）；浏览器打开首页，开发者工具的控制台没有报错。
7. 设好备份的 cron（见“备份”），并当天跑一次 `npm run backup:verify` 的等价命令。

发布新版本：

1. 在开发机上 `npm test`（`TZ=UTC` 和 `TZ=Asia/Tokyo` 各一次）、`npm run e2e` 都通过。
2. 服务器上先备份：`docker compose --env-file deploy/.env exec -T app node tools/backup.js`
3. `git pull`，然后给这一版起 tag 构建并启动：`APP_VERSION=$(git rev-parse --short HEAD) docker compose --env-file deploy/.env up -d --build app`。旧容器收到 SIGTERM，做完手上的请求再退出；单台机器上新旧容器之间有几秒不可用（Caddy 返回 502/503），选人少的时间。
4. 看 `docker compose --env-file deploy/.env logs --tail=50 app`，有没有“没有启动”的报错；`curl -s https://域名/api/ready`。
5. 记下这一版的 `APP_VERSION`（回滚用）。

回滚：

1. `APP_VERSION=<上一版的 tag> docker compose --env-file deploy/.env up -d --no-build app`（镜像还在本机：`docker images zairyu-navi`）。
2. 库的结构只会加表、加列（`createStore` 打开时补），旧代码能用新库，回滚一般不用动库（SQLite：旧版本删号时不认识 `reminder_mutes`，会留下几行没有主人的“今年不用申告”，里面只有账号编号、哪件事和日期；新版本再打开这个库时自己清掉）（全站助手限额回滚到按分钟累计以前的版本时的情况见第 2 节“限流”）。新版本改了数据的写法、旧代码读不了时，按“恢复”用发布前的那份备份，并说明这期间的写入会丢。

## 4. 备份

用 PostgreSQL（设了 `DATABASE_URL`）时：备份交给托管服务的自动快照和时间点恢复（保留 14 天、复制到大阪的副本 14 天，和隐私政策第 8 条一致；设置和恢复演练见第 11 节“PostgreSQL”），下面的 `npm run backup` 只管 SQLite 的库文件，设了 `DATABASE_URL` 时报一行原因退出。迁移在部署时先跑 `npm run db:migrate`（容器里：`… run --rm app node tools/db-migrate.js`），迁移失败整个回滚，库保持原样。先迁移、后换新版本时，还在跑的旧版本看到库的版本比自己新仍算就绪（`/api/ready` 不摘掉它们），所以一号迁移里只加不删，要删的旧列、旧表等旧版本都换掉后再写下一号。升级 Node、`pg` 或改了 store 之后，除了 `npm test`、`npm run e2e`，还要跑 `npm run test:pg` 和 `npm run e2e:pg`。以下是 SQLite 的做法：

- `npm run backup`（容器里：`docker compose --env-file deploy/.env exec -T app node tools/backup.js`）：SQLite 的 `VACUUM INTO` 在线备份（服务器不用停，备份的是某一刻完整一致的库）到 `BACKUP_DIR`（容器里是 `/backups` 卷）下的 `zairyu-YYYYMMDD-HHMMSSZ.db`（UTC，权限 600），先写临时名、`integrity_check` 通过并落盘后才改名；然后只留最新的 `BACKUP_KEEP` 份（默认 7），并且不管份数、文件名上的时间早于 14 天以前的都删掉（隐私政策第 8 条“备份最长保留 14 天”；备份的 cron 停过、或改成每周一次时，光按份数会留得更久）。输出一行 JSON（文件名、删掉了哪几份、各表行数，没有内容）。
- `npm run backup:verify [文件]`（容器里：`… exec -T app node tools/backup.js --verify`）：核对最新的一份（或指定的）：只读打开做 `integrity_check`、建表语句（`src/store/sqlite/schema.js` 的 `schemaSql`）里的表和索引一个不少（旧库打开时才补的 `lateSql` 那几个，如 `chat_leases`、发件箱的两个部分索引，升级前做的备份里可以没有）；再复制到临时目录，用现在的代码打开并做就绪检查（恢复演练），副本随后删掉。不过就以退出码 1 结束。
- `node tools/backup.js --prune`：不做备份，只按上面的规则删（份数和 14 天）。主机的 cron 每小时跑一次：备份的那一条停了或一直失败时，旧的备份也照样到 14 天就删。
- 主机的 crontab（每天日本时间 4:17 备份并核对；每小时第 23 分按 14 天删；把备份拷到机器外面，例如对象存储，用主机上的工具，不在应用容器里放云凭证）：

  ```
  17 19 * * * cd /srv/zairyu-navi && docker compose --env-file deploy/.env exec -T app node tools/backup.js && docker compose --env-file deploy/.env exec -T app node tools/backup.js --verify || echo "备份失败" | mail -s zairyu-backup ops@…
  23 * * * * cd /srv/zairyu-navi && docker compose --env-file deploy/.env exec -T app node tools/backup.js --prune || echo "删旧备份失败" | mail -s zairyu-backup ops@…
  ```

  卷在主机上的位置：`docker volume inspect zairyu-navi_backups`。拷到机器外面的副本要用同样的保存期限（见下）。
- 验证过的（2026-11-28，本机 Docker，只读根目录的容器里）：备份、核对、轮换都正常，文件属主 `node`、权限 600。`test/ops.test.js` 覆盖：服务器开着时备份、同一秒两次不覆盖、只留 N 份、不留临时文件、删掉的账号和备注不在备份里、坏掉的备份核对不过、恢复出来的库能被现在的代码打开。

### secure_delete 和备份的保存期限

- 库打开时开着 `secure_delete`：删掉的行在库文件里用零盖掉，不留在空闲页。`VACUUM INTO` 写出的备份是压实的新文件，没有空闲页，所以备份里也没有“已经删掉但还留在空闲页里”的残留。
- 但备份是做备份那一刻的样子：用户删除账号（或解除邮箱）之后，他的数据仍然在之前的每一份备份里，直到那几份被轮换删掉。默认每天一份、留 7 份，所以**删除后最长约 8 天**才从应用机器上的备份里消失；拷到机器外面的副本要按同样的期限删除（对象存储设生命周期规则）。在 SSD 和云盘上删除文件不能保证物理上覆盖，靠的是磁盘加密（云盘默认加密）和期限。
- **备份最长保留 14 天**（2026-12-08 负责人决定，隐私政策第 8 条写的是“删除后线上立即无法访问；数据加密存储；备份最长保留 14 天。”，律师 2027-01-15 前确认）：`BACKUP_KEEP` 不超过 14，另外 `tools/backup.js` 不管份数、按文件名上的时间删掉超过 14 天的（每次备份时和每小时的 `--prune`），机器外的副本用生命周期规则 14 天内删除，不留长期快照。换托管 PG 以后：自动备份和时间点恢复设 14 天、复制到大阪的副本 14 天，发布前做的手动快照 14 天内删除、删除实例时不保留最终快照，对象存储的旧版本 14 天（见 `docs/tech-stack-options.md`“数据保存期限”）；加上快照和复制的时差最迟约 15 天，由 E2 实测确认。
- 隐私政策原来那句“删除的数据在数据库文件里会被覆盖，不留在空闲空间里”只在 SQLite 的 `secure_delete` 下成立，换 PG 后不成立，已经换成上面那句（没有真实用户，版本号没改，见 `docs/TODO.md` 第 19 条）。
- 恢复的副作用：用一份旧备份恢复，备份之后删除的账号会“回来”。因为删除时留痕里不留账号编号，恢复后没有办法自动找出这些账号重新删掉。所以只在库坏了、没有更新的备份时才恢复；恢复后在事故记录里写明恢复到哪个时刻，**要不要另外保留一份“已删除账号编号的哈希”（存在库外、不随备份恢复）以便恢复后重新删除，负责人要定**。

## 5. 恢复

1. 停应用：`docker compose --env-file deploy/.env stop app`
2. 选备份并先核对：`docker compose --env-file deploy/.env run --rm --no-deps app node tools/backup.js --verify /backups/zairyu-….db`
3. 换库（在一次性的容器里，用卷）：

   ```
   docker compose --env-file deploy/.env run --rm --no-deps app sh -c 'cp /data/zairyu.db /data/zairyu.db.broken-$(date -u +%Y%m%dT%H%M%SZ) 2>/dev/null; rm -f /data/zairyu.db-journal; cp /backups/zairyu-….db /data/zairyu.db && chmod 600 /data/zairyu.db'
   ```

4. `docker compose --env-file deploy/.env start app`，`curl -s https://域名/api/ready` 是 200。
5. 记下恢复到的时刻；坏掉的库（`zairyu.db.broken-…`）里有个人信息，查完原因后删掉。看上一节“恢复的副作用”。

## 6. 轮换管理员令牌（ADMIN_TOKENS）

令牌有名字，名字记在留痕和审核记录里（谁批准、谁核对、谁确认入账），所以轮换时保留名字、换令牌。

1. 生成新令牌：`openssl rand -base64 33`（至少 24 个字符，不能有空白和逗号）。
2. 改 `deploy/.env` 的 `ADMIN_TOKENS`。要不断地换（两个人交接）时，先加一个新名字（`ops-a:旧,ops-b:新`），确认新的能用后再删掉旧的。
3. `docker compose --env-file deploy/.env up -d app`（读新的环境变量要重建容器；有几秒不可用）。
4. 确认旧令牌是 401：`curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer 旧令牌' https://域名/api/admin/applications`。
5. 怀疑泄露时立即做，并按“应急”查留痕里那段时间管理员做过什么（`audit` 表，`store.auditRows()`）。旧的单个令牌 `ADMIN_TOKEN` 不要再用（名字只能记成 `admin`）。

## 7. 轮换 API key（ANTHROPIC_API_KEY）

1. 在 Claude Console 新建一个 key（先不删旧的）。
2. 改 `deploy/.env` 的 `ANTHROPIC_API_KEY`，`docker compose --env-file deploy/.env up -d app`。
3. 在页面上问助手一句，确认能回答（日志里 `POST /api/users/:id/chat` 是 200）。
4. 在 Console 里删掉旧的 key。怀疑泄露时先删旧的（这期间助手接口返回错误，其余功能不受影响），再看 Console 的用量有没有异常。
5. 发信的 `MAIL_HTTP_KEY`、`SMTP_PASS` 同样做法（先在服务商那边建新的，换上，确认能发信，再删旧的）。

## 8. 应急（个人信息泄露或可能泄露）

时限（**要律师确认后写进隐私政策**）：隐私政策草案现在**没有写**泄露时通知本人和报告的时限（第 8 条只写了安全措施；服务商条款第 6 条要服务商发生泄露时在【 】小时内报告运营者，也还空着）。按个人信息保护法第 26 条和施行规则第 7、8 条，属于要报告的情形（含要配慮个人信息的、可能造成财产损失的、出于不正当目的的、超过 1000 人的）时：**知道后“速やかに”向个人情报保护委员会作速报（指南的说法是大约 3 至 5 天以内）**，**30 天以内作确报（出于不正当目的的，例如被入侵，60 天以内）**，并通知本人。本站存的在留资格、日期、咨询内容、邮箱，泄露时多数会落在要报告的情形里。下面的清单按这个时限排。

清单：

1. **发现**（记下时刻，这是时限的起点）：谁、从哪里知道的；先不要删日志和库。
2. **止血**（当天）：
   - 入侵或令牌泄露：轮换 `ADMIN_TOKENS`、`ANTHROPIC_API_KEY`、`MAIL_HTTP_KEY`/`SMTP_PASS`（第 6、7 节）；必要时 `docker compose … stop app` 停服（Caddy 返回 502）。
   - 某个服务商的令牌泄露：管理后台把它下架（令牌立即作废），之后让它重新领取。
   - 用户令牌：库里只有哈希；需要时让受影响的账号的全部设备退出（库里删掉 `sessions` 的行、换 `users.token_hash`），用户用邮箱找回。
3. **保全**（当天）：做一份备份（`tools/backup.js`）并拷出；`docker compose … logs app > incident-日期.log`（请求日志里有请求编号、路由、状态、截短的地址，没有内容），这份导出处理完就删（最迟 90 天，和日志的保存期限一样）；主机的登录记录。
4. **判断范围**（1 至 2 天）：哪些表、多少账号、什么时间段；用请求编号对照日志和留痕（`audit` 表只记动作）。
5. **速报**（知道后 3 至 5 天以内）：个人情报保护委员会的报告表单；同时通知本人（绑定了邮箱的发邮件；没有邮箱的账号是匿名的，在首页公告）。
6. **确报**（30 天以内，入侵等出于不正当目的的 60 天以内）：原因、范围、对策。
7. **复盘**：写进 `docs/`，补测试，必要时改隐私政策（版本号按 README“条款版本”）。

## 9. 压力测试

`npm run loadtest`（`tools/loadtest.js`，只用 Node 自带的模块；设了 `DATABASE_URL` 时起的服务器用 PostgreSQL）：不给 `BASE` 时自己起一个和 `npm start` 一样的服务器（子进程，`/tmp` 下的新库，空闲端口，不写请求日志），建 20 个账号（新建账号每个来源地址每小时最多 30 个；记事件每个账号每小时最多 30 条，跑久了撞上的 429 是限流，不算非 2xx，单独记在表里的“限流 429”一列（`JSON=1` 时是每行的 `limited`），耗时的 p50 等不算被限流的请求。下面的数是加限流之前量的，那时记事件一直是 201，表里也还没有“限流 429”这一列），填好概况，然后 `CONCURRENCY` 个并发（默认 20）在 `DURATION` 秒（默认 20）里按权重不停地发：读（首页、`/index.js`、`/api/nodes?full=1`、`/plan`、`/reminders`、`/advice`、`/pr-check`、`/options/phone`）和写（`PUT /state`、`PATCH /profile`、`PUT /tasks/:id/done`、记录事件再删掉）。不调助手（不调用真实的模型）、不发邮件。有非 2xx 时退出码 1。`JSON=1` 输出 JSON；`BASE=…` 打已经起好的服务器（只用自己建的测试账号）。

2026-11-28 在开发用的容器里跑的（4 核 Intel Xeon 2.30GHz，Node v22.23.5，客户端和服务器在同一台机器上，不经过 Caddy；单个 Node 进程、SQLite 同步写）：

并发 20、20 秒：

| 请求 | 次数 | 非 2xx | 每秒 | p50 ms | p95 ms | p99 ms | 最大 ms |
|---|---|---|---|---|---|---|---|
| GET plan | 2382 | 0 | 118.9 | 18.4 | 39.6 | 50 | 85.1 |
| GET reminders | 2367 | 0 | 118.2 | 18.4 | 40.2 | 49.4 | 165.9 |
| GET advice | 1190 | 0 | 59.4 | 18.7 | 41.6 | 50.4 | 98.9 |
| GET pr-check | 1222 | 0 | 61 | 18.7 | 40.6 | 50.1 | 62.4 |
| GET options/phone | 1170 | 0 | 58.4 | 18.5 | 39.8 | 48.1 | 72.2 |
| GET /api/nodes?full=1 | 962 | 0 | 48 | 17.9 | 38.9 | 47.4 | 61.7 |
| GET / | 695 | 0 | 34.7 | 65.3 | 93.7 | 106.5 | 113.1 |
| GET /index.js | 696 | 0 | 34.8 | 84.8 | 114.9 | 131.8 | 161.5 |
| PUT state | 1405 | 0 | 70.2 | 20 | 42.1 | 51.3 | 142.4 |
| PATCH profile | 945 | 0 | 47.2 | 20.3 | 42.9 | 55.5 | 145.1 |
| PUT task done | 998 | 0 | 49.8 | 21.3 | 45.4 | 52.3 | 191.8 |
| POST event | 485 | 0 | 24.2 | 20.8 | 42.1 | 52.5 | 62.2 |
| DELETE event | 485 | 0 | 24.2 | 18.2 | 39.7 | 49.1 | 62.9 |
| 合计 | 15002 | 0 | 749.1 | 20 | 73 | 100.2 | 191.8 |

并发 50、20 秒：合计 13742 次、0 个非 2xx、每秒 685.6 次，p50 52.8 ms、p95 207.2 ms、p99 272.3 ms、最大 626 ms（最慢的是 `/index.js`，p50 239 ms）。

读法：一个进程大约每秒 700 次请求就到顶了（CPU 一个核满），再加并发只是排队，延迟变长、吞吐不涨；没有出错。每次打开首页要 `/`、`/index.js`、`/index.css`、`/merge.js` 加 4 个读接口，按每个活跃用户每分钟十几次请求算，单台单进程撑几百个同时在线的用户。上面的表是静态文件每次从磁盘读、不压缩时量的（当时最慢的是 `/index.js`）。2026-11-28 之后应用自己压缩：网页文件按版本（ETag）放在内存里、文字类的文件存一份 gzip，读接口 1KB 以上的 GET 返回也按 `Accept-Encoding` 压缩（只压 GET，带令牌的 POST 返回不压）；同样的机器、同样的设置再跑一次是合计每秒 699 次、p50 25.5 ms、p95 51.7 ms、p99 67 ms，`/index.js` 的 p50 从最慢降到和读接口一样（25 ms），读接口压缩多花的 CPU 让总吞吐少了约 7%。经过 Caddy 时它不再重复压缩（响应已经带 `Content-Encoding`）；浏览器有 ETag 时是 304。要再快可以让 Caddy 直接发 `web/` 的文件。更多并发要多进程时，先把助手的“一个账号同一时间只答一条”、助手和新建账号的限流从进程内存换成共享的（`docs/TODO.md` 第 10 条）。助手的请求主要是等模型（几秒到几十秒），不占 CPU，没有放进压力测试。

PostgreSQL 和合成的 100 万用户库上的压测（`SYNTH_USERS`，加上 `tools/gen-dataset.js` 灌数据、`tools/pg-scale.js` 看语句和定时任务）见 `docs/loadtest-2026-12.md`：2026-12-09 本机的结果、按数字修的几处、云上要重做的步骤。

## 10. 验证过的（2026-11-28，本机）

- `docker build`（基础镜像从 `mirror.gcr.io` 拉的同一个 tag；Docker Hub 匿名拉取被限流）：镜像里只有 `package.json`、`src`、`web`、`data`、`tools/backup.js`，以 uid 1000 运行。
- `docker run --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --init`：启动、`/api/ready` 200、`HEALTHCHECK` 变 healthy、容器里备份和核对通过、`docker stop` 0.2 秒内以 0 退出（日志里 `stopped`、`forced: 0`）。
- `docker compose up`（`SITE_DOMAIN=localhost`，Caddy 用自己的内部证书，端口改到 18080、18443）：HTTPS（HTTP/2）经 Caddy 到应用，响应里有 HSTS 和 Caddy 生成的 `x-request-id`，应用日志里的 `rid` 一样、`ip` 是截短的；80 端口 308 跳到 HTTPS。
- 没有验证的：真实域名的证书申请、云厂商的防火墙和磁盘加密、机器外的备份副本、真实发信。

## 11. PostgreSQL（托管 PG 和 pg-boss）

方案 H（2026-12-08 负责人决定，`docs/tech-stack-options.md`“四之三”）：上线前换成托管 PostgreSQL 16。代码这边已经能用（`npm run test:pg`、`npm run e2e:pg` 全过）；云是 AWS（东京，大阪放备份副本），下面的托管设置是要求，已经逐项写进 `deploy/aws/` 的 Terraform（第 12 节，12.7 有逐项的对应；账号还没开，没有 apply 过），**开好账号建好以后在这一节记下实际的值和日期**。数字后面写“待核实”的，要在云厂商的文档或控制台上确认。

### 11.1 托管 PG 的设置（要求）

| 项 | 设成 | 说明 |
|---|---|---|
| 版本 | PostgreSQL 16（小版本自动升级打开，维护窗口放在日本时间周二 3 点到 4 点一类的低峰） | 和 CI、`tools/pg-dev.js`、`compose.yaml` 的 `postgres:16.15-bookworm` 一致 |
| 部署 | 多可用区（主备自动切换），东京区域 | 故障切换时连接会断几十秒：store 和 pg-boss 都会重连，正在跑的请求失败一次 |
| 自动备份和时间点恢复（PITR） | 保留 **14 天** | 隐私政策第 8 条“备份最长保留 14 天”（2026-12-08 决定，律师 2027-01-15 前确认）。不要设得更长 |
| 跨区域备份复制 | 复制到**大阪**，保留 **14 天** | 大阪那边要能解开：存储加密用 KMS 多区域密钥（或在大阪有副本密钥），演练时确认（11.4） |
| 手动快照 | 发布前做的手动快照 **14 天内删除**；不留长期快照；删除实例时**不保留**最终快照和自动备份；AWS Backup 一类只用连续备份或保留不超过 14 天的计划 | 手动快照、最终快照、复制出的快照不会自动过期（待核实），不这样做“最迟约 15 天”就不成立。每周查一次快照列表，超过 14 天的删掉（P2 告警） |
| 存储加密 | 打开（KMS 客户管理的多区域密钥） | |
| TLS | 服务器强制 TLS（例如 `rds.force_ssl=1`）；应用一律 `sslmode=verify-full&sslrootcert=/run/secrets/db-ca.pem`（AWS 上证书包在镜像里，写 `sslrootcert=/etc/zairyu/rds-ca.pem`，12.7） | `verify-full` 同时校验证书链和主机名。不用 `require`（只加密、不校验对方）、`prefer`、`disable`（`disable` 只用于本机的 `--profile pg`）。CA 文件（云厂商的根证书包）只读挂进容器；换 CA 时先把新旧两份合在一个文件里 |
| 网络 | 只在私有子网，只允许应用机和运维机的安全组连 5432，不开公网访问 | |
| 账号 | 应用用的账号（`app`）对应用的表只有读写（`PG_MIGRATE=0`，没有建表权限）；迁移用另一个账号（`migrator`，应用的表的属主），只在部署时用。`pgboss` schema 归 `app`：建库时由管理员账号（不是 `migrator`，它不是 `app` 的成员）执行一次 `CREATE SCHEMA pgboss AUTHORIZATION app`。pg-boss 维护时要建按天的分区表、重建自己的索引，它的迁移也由 `app` 做：进程启动时（和 `PG_MIGRATE` 无关；`PGBOSS_MIGRATE=0` 才不做），或部署时 `db-migrate` 带 `PGBOSS_MIGRATE_URL`（11.4）。schema 已经在时 pg-boss 不再执行 `CREATE SCHEMA`（那一句要库上建 schema 的权限，`app` 没有）。没先建的话 `db-migrate` 用 `migrator` 建出来归 `migrator`，`app` 的 worker 起不来（报 permission denied，并提示看这一行） | 两个账号的密码放密钥管理，进 `deploy/.env` 的只有 `app` 的。`migrator` 给 `app` 授权：`GRANT USAGE ON SCHEMA public TO app; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app; ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app`（identity 列另要 `GRANT USAGE ON ALL SEQUENCES …`）。上线前用 `app` 账号跑一遍 `npm run test:pg` 的子集确认权限够。这一套（管理员建 pgboss、`migrator` 迁移并授权、`app` 的 worker 在 `PG_MIGRATE=0` 下起来）在本机的 PostgreSQL 16 上由 `test/pg-jobs.test.js` 最后一条按原样跑。AWS 上建账号、建库、建 pgboss、授权和默认权限由 `tools/db-bootstrap.js` 一次做完（ECS 的一次性任务，12.2 第 6 步；`test/db-bootstrap.test.js`） |
| 参数组 | `idle_in_transaction_session_timeout` 60 秒（兜底；应用自己设 30 秒）、`log_min_duration_statement` 1000 毫秒、`log_connections`/`log_disconnections` 打开、`shared_preload_libraries` 含 `pg_stat_statements` | 数据库的日志里有语句文字；**参数值要另外关掉**：PostgreSQL 13 起慢查询和出错的日志默认把绑定的参数整个写进去（邮箱、令牌的哈希），所以另设 `log_parameter_max_length=0`、`log_parameter_max_length_on_error=0`（2026-12-12 补，原来写的“参数化查询所以没有参数值”不对；`deploy/aws` 已设）。**出错的日志还要 `log_error_verbosity=terse`**：违反唯一、非空、CHECK 约束时 `DETAIL` 一行里是整行或键的值（`Key (email)=(…) already exists`、`Failing row contains (…)`），只关参数值挡不住（2026-12-12 在本机 PostgreSQL 16 上试过；`terse` 去掉 `DETAIL`、`HINT`、`QUERY`、`CONTEXT`，`ERROR` 那一行和带占位符的语句照留，应用收到的错误不变；`deploy/aws` 已设，RDS 能不能改这一项待核实）。这样设了以后日志里一般没有个人信息，但不能打包票（例如出错时的语句文字是不带参数的 SQL 时照样记），所以仍按含个人信息管：日志保留期不超过 90 天（和请求日志一样，隐私政策第 2 条；AWS 上 60 天，12.7） |
| 监控和告警 | CPU、连接数（超过 `max_connections` 的 80% 时 P2）、可用存储、复制延迟、死锁数、慢查询数；PITR 最新可恢复时间落后 15 分钟以上时 P1 | 和 `docs/tech-stack-options.md` 第六部分的 P1、P2 一致。AWS 上做了哪些见 12.7 的“告警”，每条告警先看哪里见 12.10。PITR 落后：CloudWatch 没有现成的指标，由东京的一个小 Lambda 每 5 分钟读 `LatestRestorableTime`（和大阪那份备份能恢复到的时刻）写成指标再告警（2026-12-14，`deploy/aws/modules/zairyu/backup_lag.tf`） |

### 11.2 连接数、超时

每个进程的连接最多是 `PG_POOL_MAX`（store，默认 10）加 `PGBOSS_POOL_MAX`（pg-boss，默认 3）。`JOBS_IN_WEB=0` 的网页进程不开 pg-boss 的连接池。合计要留余量：

（网页进程数 × (`PG_POOL_MAX` + 3) + worker 数 × (`PG_POOL_MAX` + 3) + 迁移和运维 5）≤ `max_connections` × 0.8

| 阶段 | 网页进程 | worker | 每个进程 | 合计 | 例：`max_connections` |
|---|---|---|---|---|---|
| 限量公开（1 台，`JOBS_IN_WEB=1`） | 1 | 0 | 10 + 3 | 18 | 小规格的默认值（约 80 至 400，按内存算，待核实）都够 |
| 1b（2 台网页机，`JOBS_IN_WEB=0`，1 个 worker） | 2 | 1 | 网页 10，worker 10 + 3 | 38 | 同上 |
| 1b 以后（4 台网页机，2 个 worker） | 4 | 2 | 同上 | 71 | 超过 100 以后加 PgBouncer |

- PgBouncer（1b）：store 在连接建立时设 `search_path`（会话级），所以要么用 session 模式，要么用 transaction 模式并给 `app` 账号设 `ALTER ROLE app SET search_path = public`（用 `PG_SCHEMA` 时换成那个 schema）。pg-boss 不用 LISTEN/NOTIFY（`useListenNotify` 关着），transaction 模式下也能用。上 PgBouncer 时要重跑 `npm run test:pg` 和多台机器的测试。
- 超时：store 的每个连接 `statement_timeout` 15 秒、`lock_timeout` 10 秒、`idle_in_transaction_session_timeout` 30 秒（`PG_*_TIMEOUT_MS`）；`npm run db:migrate` 的语句超时 10 分钟（建索引）。pg-boss 的连接池用数据库的默认（它自己的维护语句可能比 15 秒长），不要在参数组里把 `statement_timeout` 设成全库生效。

### 11.3 pg-boss（定时任务的队列）

- 放在单独的 schema `pgboss`（`PGBOSS_SCHEMA`），表由 pg-boss 自己的迁移建和升级（带 advisory lock，几个进程同时启动也只做一次），在进程启动时做（`PG_MIGRATE=0` 时也做，因为这个 schema 归 `app`）。`npm run db:migrate` 先迁移应用的表，再迁移 pg-boss 的表（输出里的 `queue.version` 是 pg-boss 的 schema 版本）：pgboss 已经在、但归别的账号（两个账号时归 `app`，而 `db-migrate` 用 `migrator` 跑）就跳过（`queue.skipped: "not-owner"`，标准错误另有一行说明），给了 `PGBOSS_MIGRATE_URL` 就用那个连接串迁移。`PGBOSS_MIGRATE=0` 时进程不迁移，只靠带 `PGBOSS_MIGRATE_URL` 的那一步。
- 里面有什么：队列和定时的设置、任务（数据一律是 `{}`，结果只有数量，出错的说明去掉了邮箱和密码）、工作者的登记（主机名、进程号、心跳）。**没有个人信息**（`test/pg-jobs.test.js` 扫过 pg-boss 的每张表），所以删号和保存期限都不用管它；做完的任务 3 天后、排着没人领的 1 天后由 pg-boss 自己删。
- 看工作者在不在：`SELECT name, host, heartbeat_on FROM pgboss.instance WHERE stopped_on IS NULL AND heartbeat_on > now() - interval '90 seconds'`（心跳 30 秒一次，90 秒是漏了三次）。正常停（`SIGTERM`）的进程会填上 `stopped_on`；被 `kill -9`、机器掉电这样崩掉的进程不会，它那一行的 `stopped_on` 一直是空的、`heartbeat_on` 停在崩的那一刻，所以只看 `stopped_on IS NULL` 会把它算成在跑（2026-12-08 实测：`kill -9` 之后 10 分钟还是空的）。`stopped_on IS NULL` 而心跳超过 90 秒的行就是崩掉的进程。告警（P2）：上面的查询一行都没有（没有活着的工作者）。看有没有失败：`SELECT name, state, count(*) FROM pgboss.job WHERE name LIKE 'zn-%' GROUP BY 1, 2`。告警（P2）：`zn-notify`、`zn-outbox`、`zn-maintain` 10 分钟没有一个 `completed`；任何队列出现 `failed`。日志里的 `job.failed` 行也可以直接告警。AWS 上的做法（2026-12-14，`deploy/aws/modules/zairyu/alarms.tf` 的 `job_queues`）：不查库，数 worker 日志里的 `job.done`（`src/queue.js` 每做完一轮写一行，只有队列名和毫秒数）：每分钟的三个队列两个 5 分钟都没有一行、`zn-billing` 两个整点小时都没有（`REMINDERS_ENABLED=1` 并且一天在两个以上的整点小时跑时，`zn-remind` 24 小时没有）就 P2，worker 一行日志都没有也算（worker 的个数是 0 时不算）；`job.slow`（一轮跑了 `src/queue.js` 的 `SLOW` 秒还没完，每种 2 到 10 分钟，都比 pg-boss 的超时短；不打断它）和 `eventloop.stall`（事件循环被堵住 5 秒以上，放开以后补一行）出现就 P2；`job.failed` 照旧。进程在、心跳在、`RunningTaskCount` 正常，但一轮一直不完或队列没人领时，这几条才看得出来。发件箱积压（提醒的高峰一次排几万封）不会被当成卡住：pg-boss 的 `zn-outbox` 一轮最多发 2 分钟（`src/queue.js` 的 `BUDGET`），没发完马上再排一轮接着发，所以积压时也是每两分钟左右一行 `job.done`，也不会跑过 10 分钟的超时被 pg-boss 当成丢了（SQLite 的定时器一次发到空；cron 跑的见第 2 节“发信的快慢”）。发信商限流、要停很久时这一轮马上结束、不接着排，下一分钟再看，也照样每分钟有 `job.done`：看是不是被限流要看 `mail.throttled`（12.10）。处理见 12.10。没有 CloudWatch 的部署（compose）照上面的查询看，或按同样的日志行自己数。
- 升级 pg-boss（改 `package.json` 的版本、重跑 `npm install` 更新锁文件）要跑全部测试并有人审（负责人 2026-12-08 的决定）；部署时先 `npm run db:migrate`，它会把 pg-boss 的 schema 升级到新版本。

### 11.4 部署和发布（PostgreSQL 时）

1. 先迁移，再换版本：`docker compose --env-file deploy/.env run --rm --no-deps -e DATABASE_URL="$MIGRATOR_URL" -e PGBOSS_MIGRATE_URL="$APP_URL" app node tools/db-migrate.js`（`MIGRATOR_URL` 是迁移账号的连接串，从密钥管理取，不写进 `.env`；`APP_URL` 是 `app` 账号的，和 `.env` 里的 `DATABASE_URL` 一样）。应用的表用 `migrator` 迁移，pg-boss 的表用 `app` 迁移（pgboss 归 `app`，11.1）；不带 `PGBOSS_MIGRATE_URL` 时 pg-boss 的表跳过，由 `app` 的进程启动时迁移（升级 pg-boss 版本时要带上，先升级好再换版本）。迁移在一个事务里，失败整个回滚；建索引的那几号（004、007、008）从建索引到整个迁移事务提交，那张表只能读不能写；**009 号还要给发件箱加列，拿的是最高一级的锁：从那一刻到提交，发件箱不能写、也不能读**（本机 412 万行、表都在内存里时约 0.9 秒；表越大、要从磁盘读就越久。这期间要验证码的请求、后台任务都等着，等过 `lock_timeout` 的 10 秒会报错；有别的长事务正用着发件箱时，迁移要先等它结束，后面来的也都排在迁移后面）。挑没什么人用的时候跑（007 号：100 万用户的合成库上约 1.3 秒，但合成数据的 key 偏短；按正式样子的 key 每百万行 `rate_events` 约 1.1 到 1.3 秒，有旧进程一直在写时审查量到它最长等了 2.1 秒；这期间限流的 `hit` 等着，`lock_timeout` 是 10 秒；008 号约 0.01 秒，数字见 `docs/loadtest-2026-12.md` 第 4 节），表很大时要改成另写 `CREATE INDEX CONCURRENTLY` 的步骤。迁移只加不删：还在跑的旧版本看到库比自己新仍算就绪；要删的旧列、旧表等旧版本全换掉以后再写下一号迁移。010 号（`reminder_mutes`）建的是空表，但外键指向 `users`，要在 `users` 上拿一个挡写不挡读的锁（`SHARE ROW EXCLUSIVE`），到整个迁移提交才放：先等正开着的、写过 `users` 的事务结束，这期间别的写 `users` 的请求排在它后面（2026-12-23 本机试过：有一个写事务开着 2.5 秒，迁移和另一个账号的保存都等了 2.5 秒，读不受影响）；等过 10 秒迁移失败、什么都没改，再跑一次就行。
2. 再滚动换网页机（一台一台：摘下、`SIGTERM` 收尾、起新版本、`/api/ready` 200 再挂回去）和 worker（`SIGTERM` 时手上的几封发完、占下没发的放回去就退出，`stop_grace_period` 35 秒）。
3. 回滚：换回上一版的镜像；库不用动（只加不删；全站助手限额回滚到按分钟累计以前的版本时的情况见第 2 节“限流”）。改了数据写法、旧代码读不了时，按 11.5 用发布前的时刻做时间点恢复，并说明这期间的写入会丢。
4. AWS 上的同一套步骤（迁移是 ECS 的一次性任务，`image_tag` 和 `service_image_tag` 分两步改）见 12.3。

### 11.5 恢复和演练（计时，留一次重做）

两种演练都在**新实例**上做，不碰正式库；做完删掉新实例（不留最终快照）。记下每一步的时刻，算出 RPO（要恢复的时刻和实际能恢复到的时刻差多少）和 RTO（从开始恢复到 `/api/ready` 200 用了多久），写进这一节。

**同区时间点恢复（PITR）**

1. 记下要恢复到的时刻 T（日本时间和 UTC 都写），以及那一刻前后的一个可以核对的数（例如 `SELECT max(id) FROM audit`、`SELECT count(*) FROM users`）。
2. 在控制台或 IaC 里把正式库恢复到 T，新实例名 `zairyu-pitr-YYYYMMDD`：同一个 VPC 和子网、同一个参数组、同一个 KMS 密钥、不开公网。
3. 在运维机上起一个**不发信、不跑定时任务**的应用：`DATABASE_URL` 指向新实例，`MAIL_SENDER=outbox`、`JOBS_IN_WEB=0`、`REMINDERS_ENABLED=0`，不起 worker（恢复出来的库里有排着的邮件和任务，不能真的发出去）。先 `node tools/db-migrate.js`（应输出 `applied: []`），再 `curl /api/ready` 是 200，核对第 1 步记下的数。
4. 真的出事要切过去时：把正式的 `DATABASE_URL` 换成新实例、`db:migrate`、起网页机，确认没问题后再起 worker（这时排着的邮件会发出去）。看第 4 节“恢复的副作用”：T 之后删掉的账号会回来。
5. 演练结束删掉新实例（不留最终快照、不留自动备份）。

**大阪完整恢复**（AWS 上用 `deploy/aws/envs/osaka-drill`，步骤见 12.6）

1. 用复制到大阪的自动备份（或快照）在大阪恢复一个实例；确认大阪那边能用 KMS 的多区域密钥（或副本密钥）解开。解不开就是演练失败，先修密钥再重做。
2. 用 IaC 在大阪起一套应用（网页机、worker 先不起），同上第 3 步核对。
3. 记下 RPO（大阪的副本落后多少）、RTO；然后整套删掉。

### 11.6 从 SQLite 搬过来（换库那一次）

1. 选人少的时间，先在首页挂维护通知。停应用和定时任务：`docker compose --env-file deploy/.env stop app`，主机上 `npm run jobs`、`npm run remind` 的 cron 先注释掉。
2. 最后备份一次 SQLite 并核对：`… run --rm --no-deps app node tools/backup.js && … run --rm --no-deps app node tools/backup.js --verify`。
3. 托管 PG 建好（按 11.1：两个账号、管理员先 `CREATE SCHEMA pgboss AUTHORIZATION app`、`migrator` 给 `app` 授权）、迁移：`… run --rm --no-deps -e DATABASE_URL="$MIGRATOR_URL" -e PGBOSS_MIGRATE_URL="$APP_URL" app node tools/db-migrate.js`。
4. 搬：`… run --rm --no-deps -e DATABASE_URL="$MIGRATOR_URL" app node tools/migrate-sqlite-to-pg.js /data/zairyu.db`。工具不改原来的库文件：先复制一份到库文件旁边的 `/data/.zn-migrate-XXXX`（0700，跑完删掉；不放容器的 `/tmp`，那里只是 64MB 的 tmpfs），`/data` 卷上要有库文件 1.2 倍加 16MB 的空闲空间（工具先查，不够直接报；`--tmp-dir 目录` 可以另指）。副本里有个人信息，工具中途被强行杀掉的话手动删掉这个目录。在一个事务里搬完全部表、把编号的序列接上、逐表核对行数和校验值，对不上整个回滚；目标库不是空的直接拒绝。输出一行 JSON（每张表的行数和校验值，没有内容），存进这次的记录。报“没有主人的行”时，看清是哪几张表、几行（以前删号和写入同时发生时留下的），确认不要以后加 `--skip-orphans` 再跑。
5. `deploy/.env` 里设 `DATABASE_URL`（`app` 账号）、`PG_MIGRATE=0`，按规模设 `JOBS_IN_WEB`；删掉 cron 里的 `npm run jobs`、`npm run remind`、`tools/backup.js` 这几行（PostgreSQL 时由 pg-boss 和托管备份做）。
6. `docker compose --env-file deploy/.env up -d app`（`JOBS_IN_WEB=0` 时再加 `--profile worker up -d worker`），`/api/ready` 200，用测试账号走一遍登录、路线、提醒设置。
7. 原来的 SQLite 库文件和备份里有个人信息：确认 PostgreSQL 没问题后，按 14 天的期限删掉（卷里的 `zairyu.db`、`/backups` 里的备份、机器外的副本）。

### 11.7 验证过的（2026-12-08，本机，没有云账号）

- 按 Dockerfile 的布局（`package.json`、`package-lock.json`、`src`、`web`、`data`、`tools` 里的三个文件）在临时目录里 `npm ci --omit=dev`：装了 24 个包（`pg`、`pg-boss` 和它们的依赖），`npm ls --omit=dev` 正常；目录改成只读后，在里面跑 `node tools/db-migrate.js`、`node src/server.js`（`PG_MIGRATE=0`、`JOBS_IN_WEB=0`）和 `node src/jobs.js`（常驻的 worker），连本机的 PostgreSQL 16.15：`/api/ready` 200，worker 登记进 `pgboss.instance`，`SIGTERM` 后两个都以 0 退出。这台机器没有 Docker，`docker build` 没有跑。
- `npm audit --omit=dev`：0 个漏洞。
- `docker compose config`（这台机器有 compose 命令 v5.7.1、没有 Docker 服务）：不设 `DB_CA_FILE` 时 `app`、`worker` 的 `/run/secrets/db-ca.pem` 挂的是 `/dev/null`，设了时挂 `deploy/db-ca.pem`；带上 `--profile worker --profile pg` 也通过校验。
- 两个数据库账号（11.1）：本机 PostgreSQL 16 上建 `migrator`、`app` 和一个归 `migrator` 的库，管理员建归 `app` 的 `pgboss`，`migrator` 跑 `db-migrate`（pg-boss 的表跳过）、授权，`app` 的 worker 在 `PG_MIGRATE=0` 下起来并自己迁移 pgboss，再带 `PGBOSS_MIGRATE_URL` 迁移一次（`test/pg-jobs.test.js` 最后一条）。
- 没有验证的：托管 PG 上的 `sslmode=verify-full`、多可用区切换时的重连、PITR 和大阪恢复（没有云账号）、PgBouncer、多台机器的压测。
- 2026-12-12：AWS 的 Terraform（第 12 节）离线检查过（`validate`、`terraform test`、checkov，12.9），建账号和库的 `tools/db-bootstrap.js` 在本机 PostgreSQL 16 上用不是超级用户的管理员账号跑过（`test/db-bootstrap.test.js`）。

## 12. AWS 上建起来（Terraform）

方案 B（2026-12-12 负责人同意）：AWS 账号开好以前先把部署写成代码（`deploy/aws/`），账号开好的当天照这一节从空账号一步一步建出正式环境，并能马上起云上压测（`docs/loadtest-2026-12.md` 第 7 节）。决定照旧：东京（`ap-northeast-1`）是主区域，大阪（`ap-northeast-3`）只放备份的副本；数据都在日本；数据库的备份和时间点恢复最长 14 天，不留长期的手动快照和最终快照；请求日志最长 90 天；数据库两个账号 `migrator`、`app`，`pgboss` 归 `app`；连数据库一律 `verify-full`。**这一会话没有 AWS 账号：下面的东西没有在 AWS 上 apply 过**，只做了离线的检查（12.9）。第一次真的建时，每一步记下实际的值和日期，“待核实”的逐项核对后改掉。

### 12.1 组成

| 部分 | 说明 |
|---|---|
| `deploy/aws/modules/zairyu/` | 一整套环境的模块。`network.tf`：VPC（两个可用区，子网分 public／private／db 三种）、NAT 网关、S3 网关端点、安全组（ALB → web 8787；web、worker、一次性任务 → 数据库 5432；任务出网只开 443）。`kms.tf`：一把客户管理的**多区域**密钥（数据库存储和备份、Performance Insights、Secrets Manager、日志、SNS、ECR 都用它），复制备份时在大阪建副本密钥。`rds.tf`：RDS PostgreSQL 16（参数组、导出日志的日志组、增强监控的日志组 `RDSOSMetrics`、自动备份复制到大阪）。`secrets.tf`：空的 Secrets Manager 密钥（值在 Terraform 之外填）。`ecr.tf`：镜像仓库（tag 不可改写、推上去时扫漏洞、留 50 个）和复制到大阪。`ecs.tf`：Fargate 的 web、worker 两个服务和一次性任务（建账号、迁移、压测工具）。`alb.tf`：ALB、证书、监听。`iam.tf`：任务执行角色（每种任务只能读自己的密钥）、可选的 GitHub OIDC 推镜像角色。`alarms.tf`：P1、P2 两个告警主题和告警、预算（预算直接发邮件，不经告警主题），worker 卡住的告警（按 worker 日志里的 `job.done` 数）。`probe.tf`：外部拨测（大阪的 Lambda、大阪的 P1 主题、证书快到期）。`backup_lag.tf`：PITR 落后的检查（东京的 Lambda）。`main.tf` 的 `guards`：不合规的组合在 plan 时就停下（见 12.7） |
| `deploy/aws/lambda/` | 两个检查用的小函数的源码（`uptime-probe/index.mjs`、`backup-lag/index.mjs`，只用 Lambda 的 Node.js 24 运行时自带的 AWS SDK，不加 npm 依赖）和打好的 zip（`build.mjs` 打：文件按名字排、不压缩、时间固定，同样的源码打出来每个字节一样；zip 和源码一起提交，新 clone 直接 `terraform apply` 就行，不用先打包、不加 `archive` 的 provider）。改了源码跑 `node deploy/aws/lambda/build.mjs`，忘了的话 `npm test`（`test/deploy-aws-lambda.test.js`）红 |
| `deploy/aws/envs/prod` | 正式环境（`zairyu-prod`）。`prod.tfvars`（照 `prod.tfvars.example`）、`backend.hcl`（照 `backend.hcl.example`）不进仓库（里面有账号和邮箱，没有机密） |
| `deploy/aws/envs/loadtest` | 云上压测的一次性环境（`zairyu-lt`），用完 `destroy`。步骤在 `deploy/aws/loadtest.sh` |
| `deploy/aws/envs/osaka-drill` | 大阪完整恢复演练（`zairyu-drill`，11.5）：用复制到大阪的自动备份在大阪起一套 |
| `deploy/aws/bootstrap` | 放 Terraform 状态的 S3 桶（东京，KMS 加密、开版本、只收 HTTPS）。锁用 S3 后端自带的锁文件（`use_lockfile`，Terraform 1.11 起；以前的 DynamoDB 锁表已经不推荐用，所以不建） |
| `deploy/aws/*.sh` | `run-task.sh`（跑一次性任务、等它结束、存下日志）、`build-image.sh`（构建 `linux/arm64` 的镜像推到 ECR）、`secret.sh`（填密钥的值，不经过命令行参数）、`loadtest.sh`（云上压测的各步）、`fetch-rds-ca.sh`（核对、更新 RDS 的根证书包） |
| `deploy/aws/ca/` | RDS 的根证书包（东京、大阪两个区域，2026-12-12 从 `truststore.pki.rds.amazonaws.com` 下载，校验值在 `SHA256SUMS`）。Dockerfile 把它复制到镜像的 `/etc/zairyu/rds-ca.pem`，AWS 上的连接串写 `sslrootcert=/etc/zairyu/rds-ca.pem` |
| `tools/db-bootstrap.js` | 建账号和库（11.1 的“账号”）：用 RDS 的主账号建 `migrator`、`app`（密码先在这里算成 SCRAM-SHA-256 的校验值再交给库，库的日志里不会有密码原文）、归 `migrator` 的库 `zairyu`、归 `app` 的 `pgboss`、`migrator` 以后建的表自动给 `app` 读写；能重跑（重跑就是按密钥里的连接串改密码）。`test/db-bootstrap.test.js` 用一个不是超级用户的管理员账号在本机 PostgreSQL 16 上跑过，接着 `migrator` 迁移、`app`（`PG_MIGRATE=0`）读写 |
| `.github/workflows/zairyu-navi-image.yml` | 可选：GitHub Actions 推镜像（只能手动触发、只在 main 上，OIDC 换 1 小时的临时凭据，不放长期密钥）。不用它就用 `build-image.sh` |

### 12.2 第一次：从空账号开始

要的东西（负责人给，`docs/handoff/owner-inputs.md` 第 5 项的 2026-12-12 补充）：AWS 账号和付款方式、域名、告警的邮箱、每月预算。本机：Terraform 1.11 以上（验证用的是 1.17.2）、aws CLI v2、jq、Docker（带 buildx）、openssl。

1. **账号**：根用户开 MFA、不再日常使用；建一个给运维用的管理员（IAM Identity Center 的用户，或开 MFA 的 IAM 用户），本机 `aws configure sso` 登录。开 Cost Explorer 和账单告警。Service Quotas 里看东京的 Fargate vCPU（正式环境约 3 个、压测约 8 到 20 个）、弹性 IP（NAT 用 2 个）够不够，不够先申请（待核实新账号的默认值）。
2. **状态桶**：`cd deploy/aws/bootstrap && terraform init && terraform apply -var account_id=<12 位>`。这一份的状态是本地文件（不进仓库，丢了可以 `terraform import`）。
3. **正式环境（服务个数 0）**：`cd ../envs/prod`，`cp backend.hcl.example backend.hcl`、`cp prod.tfvars.example prod.tfvars` 填好（`image_tag` 和 `service_image_tag` 先写下一步要推的提交号 `git rev-parse --short=12 HEAD`，`web_desired_count`、`worker_desired_count` 是 0），`terraform init -backend-config=backend.hcl`，`terraform apply -var-file=prod.tfvars`。第一次联网 `init` 时 Terraform 往四个 `.terraform.lock.hcl` 里补 registry 签名的 `zh:` 哈希（仓库里的只有离线生成的 `h1:`），`git status` 里看到锁文件改了就先提交（`build-image.sh` 只放过锁文件的改动，别的没提交的改动照旧不构建）。账号里以前开过 RDS 的增强监控、已经有日志组 `RDSOSMetrics` 时 apply 会报已存在：`terraform import 'module.zairyu.aws_cloudwatch_log_group.rds_os_metrics[0]' RDSOSMetrics` 后再 apply。这一步建多区域密钥和大阪的副本密钥、网络、数据库（约 15 到 30 分钟，待核实）、空的密钥、仓库、任务定义、ALB、告警。
   - 证书：域名在 Route 53（`route53_zone_id` 填了）时验证记录自动加；在别家时，apply 会停在 `aws_acm_certificate_validation` 等（最多 2 小时），另开一个终端 `aws acm list-certificates --region ap-northeast-1` 找到证书，`aws acm describe-certificate --certificate-arn … --query 'Certificate.DomainValidationOptions[].ResourceRecord'` 看要加的 CNAME，在 DNS 那边加上。
   - 没有域名时 apply 不过去（`domain_name` 必填）：正式环境只走 HTTPS。
4. **填密钥**（值不经过 Terraform，状态文件里没有）：`cd ../..`（回到 `deploy/aws`；第 5 到 8 步也在这里），
   - `./secret.sh prod db-urls`：随机生成 `migrator`、`app` 的密码，按数据库的地址写好两个连接串（`…?sslmode=verify-full&sslrootcert=/etc/zairyu/rds-ca.pem`）。
   - `./secret.sh prod admin-token ops-a`：生成一个管理员令牌（第 6 节），只打印一次，交给本人。
   - `./secret.sh prod set anthropic_api_key`：粘贴 Console 里新建的 key（第 7 节）。发信服务商定了以后 `mail_sender` 改成 `http` 或 `smtp`、apply，再 `./secret.sh prod set mail_http_key`（或 `smtp_pass`）。
   - `./secret.sh prod status`：每个都是“有值”。
5. **镜像**：`./build-image.sh prod`（打印出 tag，要和 `prod.tfvars` 里的一样；不一样就改 tfvars 再 apply）。ECR 推上去时扫漏洞，看一眼结果。
6. **建账号和库**：`./run-task.sh prod bootstrap`。输出一行 `{"msg":"db.bootstrap","roles":{"migrator":"created","app":"created"},"databaseAction":"created","pgboss":"created","pgStatStatements":"ok"}`。`pgStatStatements` 不是 `ok` 时记下来（RDS 的主账号能不能装这个扩展待核实；不影响应用）。
7. **迁移**：`./run-task.sh prod migrate`。输出 `db.migrate`，`applied` 是全部编号，`queue.version` 有数（pg-boss 的表用 `app` 迁移，11.4）。
8. **起服务**：`prod.tfvars` 里 `web_desired_count = 2`、`worker_desired_count = 1`，`terraform -chdir=envs/prod apply -var-file=prod.tfvars`；`aws ecs wait services-stable --cluster zairyu-prod --services web worker`。从这一步起外部拨测和 PITR 落后的告警才发通知（web 的个数是 0 时只变状态），worker 卡住的告警才把“一行日志都没有”算成卡住（12.7）。
9. **DNS**：Route 53 时 A 记录（别名）已经指向 ALB；在别家时加 CNAME 到输出的 `alb_dns_name`。第 8 步到 DNS 生效之间，大阪的拨测打不到网站，P1（`zairyu-prod-probe-ready-p1`）会响；DNS 生效后 3 分钟内回到 OK，回到 OK 时也发一封。在别家的 DNS 最好先加好 CNAME 再做第 8 步。
10. **告警**：订阅的邮箱各自点确认邮件（不点收不到）。P1 的邮箱要点两封：东京的 P1 主题，和大阪的拨测 P1 主题（`zairyu-prod-alarm-p1-probe`，CloudWatch 的告警只能发给同一区域的主题，12.7）。试一下：`aws cloudwatch set-alarm-state --alarm-name zairyu-prod-alb-5xx-p2 --state-value ALARM --state-reason test`，确认 P2 的邮箱收到，再改回 `OK`；大阪的 P1 同样试一次：`aws cloudwatch set-alarm-state --region ap-northeast-3 --alarm-name zairyu-prod-probe-ready-p1 --state-value ALARM --state-reason test`（拨测正常时 1 分钟内自己回到 OK）。预算的邮件同样要确认能收到。如果 apply 时 Lambda 报“UnreservedConcurrentExecution 低于最少值”（新账号的并发配额可能只有 10，待核实），`prod.tfvars` 里设 `monitor_reserved_concurrency = -1` 再 apply，或者先在 Service Quotas 申请提高 Lambda 的并发数。
11. **第一天的检查**（逐项记下结果）：
    - `curl -s -D - -o /dev/null https://域名/api/ready`：200，带 `strict-transport-security`、`x-request-id`（用 GET；`/api/ready`、`/api/health` 只认 GET，`curl -I` 发的 HEAD 是 404）；`curl -s -D - -o /dev/null http://域名/` 是 301 到 https。
    - 来源地址伪造不了：`curl -s -o /dev/null -H 'X-Forwarded-For: 198.51.100.1' https://域名/api/nodes`，web 的日志（CloudWatch 的 `/zairyu/zairyu-prod/web`）里这一行的 `ip` 是自己真实地址的前三段，不是 `198.51.100.0`。
    - 请求编号不用客户端的：`curl -s -D - -o /dev/null -H 'X-Request-Id: client-chosen-12345' https://域名/api/health` 回来的 `x-request-id` 是一个 UUID。
    - `/tmp` 能写（Fargate 的临时卷归谁待核实；应用在 PostgreSQL 时本来不写 `/tmp`）：`./run-task.sh prod web -- node -e "require('fs').writeFileSync('/tmp/x','1')"` 退出码 0。
    - 数据库：`aws rds describe-db-instances --db-instance-identifier zairyu-prod` 里 `MultiAZ`、`StorageEncrypted`、`BackupRetentionPeriod: 14`、`DeletionProtection`；`aws rds describe-db-instance-automated-backups --region ap-northeast-3` 有一条、`BackupRetentionPeriod: 14`；参数组的 `rds.force_ssl` 是 1（`aws rds describe-db-parameters --db-parameter-group-name zairyu-prod-pg16 --query "Parameters[?ParameterName=='rds.force_ssl']"`）。
    - 日志的期限：`aws logs describe-log-groups --log-group-name-prefix /zairyu/ --query 'logGroups[].[logGroupName,retentionInDays]'` 和 `/aws/rds/instance/zairyu-prod/` 的都是 60，`RDSOSMetrics` 是 14、带 `kmsKeyId`。参数组的 `log_error_verbosity` 是 `terse`（同上 `describe-db-parameters`）。
    - worker 在跑（11.3 的心跳查询，用 web 的任务定义和 `app` 账号连库）：`./run-task.sh prod web -- node -e "const c=new (require('pg').Client)(process.env.DATABASE_URL);c.connect().then(()=>c.query('SELECT name, host, heartbeat_on FROM pgboss.instance WHERE stopped_on IS NULL AND heartbeat_on > now() - make_interval(secs => 90)')).then(r=>{console.log(JSON.stringify(r.rows));return c.end()})"`，至少一行。
    - 在页面上建账号、问助手一句（日志里 `chat.usage`），管理后台用新令牌登录。
    - 三样检查都有数（第 8 步后 15 分钟）：外部拨测 `aws logs tail /aws/lambda/zairyu-prod-uptime-probe --region ap-northeast-3 --since 5m`，每分钟一行 `"msg":"probe"`、`"ok":true`；PITR 落后 `aws logs tail /aws/lambda/zairyu-prod-backup-lag --since 15m`，每 5 分钟一行 `"msg":"backup.lag"`，`primarySec` 在 300 上下、`replicaSec` 有数、`errors` 是空的（`AccessDenied` 就是 12.9 里“权限待核实”的那一项不对，改 `backup_lag.tf` 的策略）；worker 卡住 `aws logs tail /zairyu/zairyu-prod/worker --since 5m --filter-pattern '{ $.msg = "job.done" }'`，每分钟 `zn-notify`、`zn-outbox`、`zn-maintain` 各一行。`aws cloudwatch describe-alarms --alarm-name-prefix zairyu-prod --state-value ALARM`（东京和 `--region ap-northeast-3` 各一次）一条都没有。
    - `ReplicaRestoreLagSeconds` 的实际值记下来（12.7：大阪的阈值默认 60 分钟是估的），上线两周后按看到的最大值加余量改 `replica_lag_alarm_minutes`。
12. **大阪演练**：限量公开前按 12.6 做一次（11.5）。

### 12.3 发布、回滚

镜像的 tag 不可改写，`image_tag`（迁移和建账号的任务用）和 `service_image_tag`（web、worker 用）平时一样。按 11.4“先迁移、再换版本”分两步：

1. 本机 `npm test`（两个时区）、`npm run test:pg`、`npm run e2e` 通过；`./build-image.sh prod` 推新镜像（打印出新 tag）。
2. `prod.tfvars` 只改 `image_tag` 为新的，`terraform -chdir=envs/prod apply -var-file=prod.tfvars`（只有一次性任务的定义变了，服务不动）。
3. `./run-task.sh prod migrate`（退出码 0；失败时整个回滚，库保持原样，服务照旧是旧版本）。
4. `service_image_tag` 也改成新的，apply：ECS 滚动换 web 和 worker（先起新的、`/api/ready` 过了再摘旧的；摘下后等 100 秒再发 SIGTERM，助手正在答的那一句答得完；新版本起不来时自动回到上一版）。`aws ecs wait services-stable`，看 web 的日志有没有“没有启动”。
5. 回滚：`service_image_tag` 改回上一版、apply（库不用动：迁移只加不删，11.4）。

### 12.4 换密钥

- 管理员令牌：`./secret.sh prod admin-token <新名字>`，再 `aws ecs update-service --cluster zairyu-prod --service web --force-new-deployment`（任务启动时读密钥，换了要重起）；确认新的能用后，旧名字从 `admin_tokens` 里删掉（`./secret.sh prod set admin_tokens` 整个重写）再重起一次。
- Anthropic 的 key、发信的密钥：`./secret.sh prod set …`，web（和 worker）`--force-new-deployment`，其余照第 7 节。
- 数据库的两个密码：`./secret.sh prod db-urls --rotate` → `./run-task.sh prod bootstrap`（改密码）→ web、worker 都 `--force-new-deployment`。改密码到服务重起之间旧连接照常能用，新建连接会失败（连接池满了要新连时那几个请求报错），选人少的时间做。主账号的密码由 RDS 自己轮换。

### 12.5 压测环境（`docs/loadtest-2026-12.md` 第 7 节）

和正式环境同一个模块，`envs/loadtest` 里换成：数据库 `db.m7g.large`（内存约 8 GB，比 100 万用户的合成库约 12 GB 小，第 7 节第 4 步）、单可用区、备份 1 天不复制、没有删除保护、`apply_immediately`；ALB 只在 VPC 里（发压的任务在同一个 VPC，不对外、不经 NAT），没有证书走 80；ALB 的 `X-Forwarded-For` 用 `preserve`（发压的程序给每个请求一个假的来源地址，按来源地址的限流才和真实的多用户一样分散；只有压测环境能这样设）；助手用假模型（`LOADTEST_FAKE_LLM=1`，等 800 毫秒回一句固定的话，`src/fake-llm.js`；只有 `DEPLOY_ENV=loadtest` 并且没有 `ANTHROPIC_API_KEY`、邮件只进发件箱时应用才肯启动），所以没有 Anthropic 的密钥；`CHAT_DAILY_MAX`、`AI_DAILY_USD`、`AI_MONTHLY_USD` 放到最大（假模型不花钱，不然几轮以后助手全是 429）；`REMINDERS_ENABLED=1`（第 5 步看提醒那一小时）。

1. 设置：`envs/loadtest/backend.hcl` 照 `.example`，`loadtest.tfvars` 照 `.example`（两个 tag 先写成要推的提交号：`image_tag` 是 `git rev-parse --short=12 HEAD`，`loadtest_image_tag` 前面加 `lt-`）。
2. `./loadtest.sh up`：`terraform apply`（服务个数 0，还用不到镜像），填随机的连接串和管理员令牌。已经有值的不动，所以中途断了可以重跑。
3. 推镜像（仓库是上一步建的 `zairyu-lt`）：`./build-image.sh loadtest` 和 `./build-image.sh loadtest --loadtest`（压测工具的镜像，Dockerfile 的 `loadtest` 目标多带 `tools/gen-dataset.js`、`dataset-check.js`、`pg-scale.js`、`hot-queries.js`、`loadtest.js`）。打印出的 tag 和 `loadtest.tfvars` 不一样时改 tfvars、再 `./loadtest.sh up`。
4. `./loadtest.sh prepare`：先查两个镜像在仓库里，再建账号和库、迁移。压测环境建账号时另外给 `migrator` 看统计的权限（`pg_monitor`、`pg_stat_statements_reset` 的 EXECUTE；`tools/db-bootstrap.js` 第 6 步，只在 `DEPLOY_ENV=loadtest` 时做）：输出里 `loadtestStats` 是 `{"pgMonitor":"ok","reset":"ok"}` 最好；`no-permission`（RDS 的主账号能不能转授这两样待核实）时压测照样跑，只是少了“同时在执行的连接数”和“每个请求在库里的时间”。
5. `./loadtest.sh all`（或一步一步）：`gen`（灌 100 万个合成账号；“现在”是灌的时刻，提醒记录按那时以前每小时一轮的稳态补好，`jobs` 要在同一个日本日里跑）→ `check`（`tools/dataset-check.js` 核对数据像不像真的，有一项不过任务失败）→ `explain` → `jobs` → `run`（web 起 `WEB` 个，默认 4；worker 1 个；`POOL=300000`；`CONCURRENCY` 默认 `50,100,200,400,800,1200` 一级一级加）→ `cold`（重启数据库清掉缓存后马上跑一级）→ `collect`（数据库的 CPU、连接数、读写，web、worker 的 CPU，发压任务的 CPU）。输出都在 `./loadtest-results/<日期>/`（合成数据，没有真人的信息）。
   - 压测工具都用 **`migrator`** 连库：应用的表归它；RDS 的主账号不是真正的超级用户，读不了归 `migrator` 的表（本机用同样的账号模型试过：主账号查 `user_emails` 是 `permission denied`，`pg-scale.js explain` 和 `loadtest.js` 都退出 1）。压测工具的任务不带主账号的密码。
   - 发压是单独的 Fargate 任务（4 vCPU、8 GB），不和网页任务挤。`loadtest.js` 一个线程最多用满一个核（本机每秒不到 1,000 次时用 0.3 到 0.5 个核），所以云上开 3 个发压线程（`GEN_THREADS=3`）；每一级报的 `genCores` 接近线程数时（输出里会提示）是发压这一头满了，那一级的数字偏低。
   - **按默认规格大概到不了每秒 2,000 次，先有心理准备**：按本机的比例，4 个网页任务约 2,400 次/秒，但数据库 `db.m7g.large` 只有 2 个 vCPU，本机 910 次/秒时库用了约 1.1 个核，照这个比例约 1,600 次/秒库就满了（`db-cpu` 的 80% 告警约在 1,300 次/秒）。所以“库的 CPU 先到顶”很可能就是这次的结论；要看 2,000 次/秒能不能过，再用 `db_instance_class = "db.m7g.xlarge"`（4 vCPU，`loadtest.tfvars` 里改、`./loadtest.sh up`）跑一轮 `run`（多花约 5 美元/天，待核实）。
6. 数字写进 `docs/loadtest-2026-12.md`，和容量模型比。
7. **`./loadtest.sh teardown`**（先停掉还在跑的一次性任务——`run-task.sh` 被 Ctrl-C 或断网丢下的，有任务在跑时集群和子网删不掉；`run-task.sh` 自己被中断时也会先停掉它起的任务——服务改成 0，`terraform destroy`：库不留快照、自动备份一起删、日志和镜像一起删、密钥马上删）。密钥（KMS）按 AWS 的规则 30 天后才真正删掉，这期间每月约 1 美元。

### 12.6 大阪完整恢复演练（11.5）

1. 正式环境的输出里取 `kms_replica_key_arn`（大阪的副本密钥）、`db_backup_replication_arn`（或 `aws rds describe-db-instance-automated-backups --region ap-northeast-3` 的 `DBInstanceAutomatedBackupsArn`），镜像仓库是复制到大阪的 `<账号>.dkr.ecr.ap-northeast-3.amazonaws.com/zairyu-prod`。
2. `envs/osaka-drill` 里照 `drill.tfvars.example` 写 `drill.tfvars`（`account_id`、上面三样、`image_tag`、`restore_time`：要恢复到的时刻，空串是最新）和 `backend.hcl`（东京整个用不了时改成本地状态），`terraform apply`。数据库从备份恢复（库、账号、密码都来自备份）；解不开（副本密钥不对）就是演练失败。
3. 填密钥：`./secret.sh osaka-drill set app_database_url`（**正式的 `app` 密码**，地址换成演练库的 `db_endpoint`；`migrator_url` 同样），`./secret.sh osaka-drill admin-token drill`。
4. `./run-task.sh osaka-drill migrate`（应输出 `applied: []`）；`web_desired_count = 1` 再 apply（不起 worker、不发信：`mail_sender` 是 `outbox`、`REMINDERS_ENABLED=0`）；`./run-task.sh osaka-drill web -- node -e "fetch('http://<输出的 alb_dns_name>/api/ready').then(r=>{console.log(r.status);process.exit(r.ok?0:1)})"` 是 200；核对 11.5 第 1 步记下的数。
5. 记下 RPO、RTO 写进 11.5，`terraform destroy`（不留最终快照）。

### 12.7 设计里的决定（和默认做法不一样的地方写了原因）

- **Fargate、ARM64**：没有主机要打补丁；同样的规格 ARM64（Graviton）比 x86 便宜约两成，镜像是 `node:22.23.5-bookworm-slim`（多架构），运行时依赖 `pg`、`pg-boss` 都是纯 JS、没有原生模块。镜像要按 `linux/arm64` 构建（`build-image.sh`；x86 的机器上靠 QEMU，慢）。云上压测的数字也是 ARM 上的，和本机（x86）不能直接比。
- **容器加固**（对应 `compose.yaml`）：uid 1000、根目录只读、`/tmp` 是任务自己的临时卷（Fargate 没有 tmpfs）、去掉全部 capabilities、不是特权容器、有 init 进程、`stopTimeout` 35 秒（`SHUTDOWN_TIMEOUT_MS` 25 秒加 10 秒）。Fargate 不支持 `no-new-privileges` 这一项（已确认：ECS API 的 `dockerSecurityOptions` 写明 Fargate 上不能用；同一份 API 说明里 Fargate 的 `stopTimeout` 最多 120 秒、capabilities 只能加 `SYS_PTRACE`，去掉全部没问题），进程本来就不是 root、没有 capabilities。任务没有 AWS 的角色（应用不调 AWS 的接口）。`/tmp` 的临时卷由 AWS 自己的密钥加密，没有用这里的多区域密钥（要用得在集群上设 `fargate_ephemeral_storage_kms_key_id`，密钥策略另给 Fargate 授权，写法待核实，没做）；应用在 PostgreSQL 时不往 `/tmp` 写东西。
- **来源地址（`TRUST_PROXY`）**：应用取 `X-Forwarded-For` 的最后一段。ALB 用 `append` 模式时把它看到的对端地址追加在最后，客户端自己带的在前面，所以最后一段伪造不了；前提是只有 ALB 能连到任务（web 的安全组只放行 ALB）、不带端口（`enable_xff_client_port = false`）。**应用不用改**（`test/deploy-aws-app.test.js` 按 ALB 转过来的样子验证了限流的 key 和日志）。以后前面再加 CloudFront 一类时就是两层代理，要另外处理（取倒数第二段，并限定只让 CloudFront 连 ALB），到时候改。
- **请求编号**：Caddy 每个请求自己生成 `X-Request-Id`，ALB 不生成、会把客户端带的原样转过来。新加 `PROXY_REQUEST_ID=0`：AWS 上一律由应用生成（默认 `1`，Caddy 的部署不变）。
- **空闲连接**：助手一轮最长 120 秒、中间不发字节，ALB 的空闲超时设 150 秒；Node 默认 5 秒就关空闲的长连接，比 ALB 短会偶尔 502，所以新加 `KEEPALIVE_TIMEOUT_MS`（AWS 上 160000，`headersTimeout` 跟着设）。
- **摘下和停机**：ALB 摘下任务后等 100 秒（`deregistration_delay`）再让 ECS 发 SIGTERM，加上应用收尾的 25 秒，发版时正在答的助手（最长 120 秒）答得完；代价是每次发版多约 2 分钟。健康检查打 `/api/ready`。
- **ALB 的其余设置**：TLS 用 `ELBSecurityPolicy-TLS13-1-2-Res-2021-06`（TLS 1.3 和 1.2 的强套件；大陆的老手机能不能连待实测）；不合规的头丢掉；不开访问日志（完整地址里可能有退订令牌，访问日志由应用写，只有路由模板）；没有 WAF（和机器人防护一起选，`docs/tech-stack-options.md` 1a 第 ⑪ 项）。
- **日志 60 天**：隐私政策第 2 条写的是请求日志保存 90 天。CloudWatch Logs 的保留期只能取固定的几档（…30、60、90…），到期后还要一段时间才真正删掉（约 72 小时，待核实），设 90 会超；所以 web、worker、一次性任务、RDS 导出的日志都是 60 天（比承诺的短，不违反）。RDS 导出的日志组和 Container Insights 的日志组先自己建（带期限和加密），不让 AWS 建成永不过期。
- **数据库**（11.1 逐项）：PostgreSQL 16、小版本自动升级、维护窗口日本时间周二 3:00 到 4:00、自动备份日本时间 1:30 到 2:00；多可用区、私有子网、只让 ECS 的任务连；存储、Performance Insights（7 天）、主账号的密钥都用多区域密钥；自动备份 14 天并复制到大阪 14 天（用大阪的副本密钥）；删除保护；删除实例时不留最终快照、自动备份一起删；不建任何手动快照。参数组：`rds.force_ssl=1`、`idle_in_transaction_session_timeout` 60 秒、`log_min_duration_statement` 1 秒、`log_connections`、`log_disconnections`、`log_lock_waits`、`pg_stat_statements`、`max_connections` 写死 200（11.2 的公式：1b 是 38，留足余量；告警的 80% 是 160）。**另加 `log_parameter_max_length=0`、`log_parameter_max_length_on_error=0`、`log_error_verbosity=terse`**：PostgreSQL 13 起慢查询的日志默认会把绑定的参数值整个写进去（邮箱、令牌的哈希），出错时的 `DETAIL` 里还有违反约束的整行或键的值（例如邮箱），11.1 原来那句“没有参数值”不对；三项都设了以后日志里一般没有个人信息，但仍按 60 天管（11.1）。增强监控（每 60 秒的操作系统指标和进程列表，没有访问者的数据）写到区域共用的日志组 `RDSOSMetrics`，模块自己建（多区域密钥加密、14 天），同一个账号、同一个区域只能有一个，所以只有正式环境开（`db_enhanced_monitoring`），压测和演练不开。**不进 RDS 的延长支持**（`engine_lifecycle_support` 设成 `open-source-rds-extended-support-disabled`）：默认是进的，PostgreSQL 16 的标准支持结束（日期待核实，社区的支持到 2028 年 11 月）时没升大版本就开始按 vCPU 小时另收钱；关掉以后到那天 RDS 会自己把大版本升上去，所以要在那之前按 11.5 的演练方式先在恢复出来的库上试过、自己升。连接一律 `verify-full`，根证书是 `rds-ca-rsa2048-g1`（2061 年到期），包在镜像里。
- **CA 证书包放进镜像**：东京、大阪的包（各 3 张根证书）连在一起提交在 `deploy/aws/ca/`，Dockerfile 复制进去；`fetch-rds-ca.sh --check` 每次构建前核对 AWS 现在发布的和仓库里的一样。比运行时从密钥管理写文件简单，应用“不是 verify-full 就不启动、CA 文件不在就不启动”的检查照旧。
- **两个账号用 ECS 的一次性任务建**（`tools/db-bootstrap.js`），不用跳板机：任务从 RDS 管的主账号密钥取密码，连接串里的密码先算成 SCRAM 校验值再交给库。
- **连数据库的 `verify-full` 不能从环境变量绕过去**：`app_env` 不收 `NODE_*`（`NODE_TLS_REJECT_UNAUTHORIZED=0` 会让 Node 不校验证书，`NODE_OPTIONS` 能换掉镜像里的设置）、libpq 风格的 `PGHOST`、`PGSSLMODE` 一类、`OPENSSL_*`、`SSL_CERT_*`（`guards.tftest.hcl` 有一条）；应用自己也在 `NODE_TLS_REJECT_UNAUTHORIZED=0` 时不启动（`src/store-pg.js` 的 `tlsProblem`，连本机的库和 `PG_ALLOW_INSECURE=1` 时不管）。
- **密钥策略只给在用的服务**：CloudWatch Logs（加密日志组）、CloudWatch 告警和 RDS 事件（往加密的 SNS 主题发）。预算的通知直接发邮件；EventBridge 的定时规则只叫两个检查用的 Lambda（`aws_lambda_permission` 只认那一条规则和本账号），不往 SNS 发、不碰加密的东西，所以 `budgets`、`events.amazonaws.com` 不给（这把密钥还加密数据库和备份）。
- **密钥的值不进 Terraform**：只建空的 Secrets Manager 密钥，值用 `secret.sh` 填（从标准输入或随机生成，写进 600 的临时文件、`file://` 交给 aws CLI）；主账号密码由 RDS 自己管（`manage_master_user_password`）。没有值的密钥被引用时任务起不来，所以第一次 apply 时服务的个数是 0。每种任务的执行角色只能读自己要的密钥。不自动轮换（12.4 手动）。
- **NAT 网关**：任务在私有子网，取镜像、读密钥、写日志、调 Anthropic、发信都经 NAT。正式环境每个可用区一个（一个可用区出事另一个还能出网），限量公开想省可以 1 个（`nat_gateway_count`，约省 45 美元/月）。镜像的层走 S3 网关端点（不收费）。没有用 ECR、Secrets Manager、日志的接口端点（每个每可用区约 7 到 10 美元/月，比省下的 NAT 流量费贵）。
- **不开 VPC 流日志**：对外 ALB 的流日志里有每个访问者的地址，又是一份要管期限的个人信息；要开时保留不超过 60 天。
- **告警**（11.1、11.3、第六部分）：P1 主题——ALB 后面没有健康的 web、web 一个都没在跑、数据库剩余存储不到 5 GB、RDS 的故障、切换、存储不足、恢复事件、web 启动报“没有启动”；P2 主题——有不健康的 web、ALB 和应用的 5xx、p95 超过 1 秒、数据库 CPU 和连接数（80%）、突发型规格（`db.t4g` 一类）开始为 CPU 积分另付钱（`CPUSurplusCreditsCharged`，只在 `db.t` 开头的规格时建）、可用内存、读延迟、死锁（数据库日志里的 `deadlock detected`）、worker 没在跑（Container Insights 的 `RunningTaskCount`）、`job.failed`、发信商一直限流（`mail.throttled`，2026-12-22 加）、“助手全站限额已用完”、“助手全站花费上限已到”、RDS 的备份、维护、通知类事件。每月预算（整个账号）80% 实际和 100% 预测各发一封。外部拨测、PITR 落后、worker 卡住这三样见下一条（2026-12-14 补；以前写在“没做到的”里）。**没做到的**：快照的周检（这里不建手动快照；有人手动做了的要 14 天内删）。每条告警是什么意思、先看哪里见 12.10。
- **外部拨测、PITR 落后、worker 卡住**（2026-12-14 补；只在正式环境开，`uptime_probe`、`backup_lag_check`、`job_stall_alarms`，guards 要求正式环境三样都开，压测和演练不建这些资源）：
  - **外部拨测选的是大阪的一个小 Lambda**（`probe.tf`、`deploy/aws/lambda/uptime-probe`）：EventBridge 每分钟叫一次，不在 VPC 里、经公网像访问者一样打 `https://<域名>/api/ready` 和 `/api/health`，DNS、证书（过期或换错了直接连不上）、ALB 的监听、东京到外面的路、东京整个区域，哪一段坏了都算失败；`/api/ready` 连续 3 分钟不是 200 加 `{ ok: true }`（或拨测自己没跑、缺数据）就 P1。告警只能发给同一区域的 SNS 主题，所以大阪另有一个 P1 主题（大阪的副本密钥加密，订阅 `alarm_emails_p1`）；告警和主题放在大阪，东京整个出事时也叫得出来。证书快到期另看 ACM 自己的 `DaysToExpiry`（东京，剩不到 30 天 P2：ACM 到期前 60 天开始自动续期，剩 30 天说明续期卡住了）。每月约 2 美元（12.8）。比过的另外两种：**Route 53 的健康检查**最便宜（HTTPS 加内容匹配每月约 2.5 美元，待核实）、检查点分布在全球，但它的指标只在 `us-east-1`，告警、SNS 主题、加密主题的密钥、订阅的邮箱（运维人员的个人信息）都得放在 `us-east-1`，和“数据都在日本”（只用东京、大阪，`test/deploy-aws.test.js` 查）不合；拨测本身的数据（状态码、毫秒数）不是个人信息，问题在告警的那一头，所以不用。**CloudWatch Synthetics**（东京）每次运行约 0.0012 美元起（待核实），每分钟一次每月约 52 美元以上，另要放截图、HAR 的 S3 桶（要管期限和加密），运行时版本到期要跟着换；每 5 分钟一次约 10 美元，但 P1 要 10 到 15 分钟才响。代价：检查点只有大阪的 AWS 网络一处，看不到某个运营商、中国大陆到东京的线路问题（那是 1a 第 ⑩ 项的实测，不是这里）；大阪的 Lambda 服务自己出问题时会误报 P1（缺数据算失败）。
  - **PITR 落后**（`backup_lag.tf`、`deploy/aws/lambda/backup-lag`）：CloudWatch 没有现成的指标（RDS 的指标里没有可恢复时间；2026-12-14 想上 AWS 文档核对一次，这台机器打不开 `docs.aws.amazon.com`，待核实），东京的 Lambda 每 5 分钟读主库的 `LatestRestorableTime` 和大阪那份复制的自动备份的 `RestoreWindow.LatestTime`，把“现在减去它”的秒数写成指标 `ZairyuNavi/Backup`。主库落后 15 分钟以上（每 5 分钟一次，3 次里 2 次）P1：平常在 5 分钟以内（事务日志每 5 分钟传一次），15 分钟以上就是“现在出事会丢 15 分钟以上的数据”。大阪的落后 60 分钟以上（连续 3 次）P2：复制是异步的、要跨区域，AWS 没有给出保证的延迟（待核实），先取 60 分钟，上线后看两周的实际值再调（`replica_lag_alarm_minutes`，15 到 360）；东京还在时它落后不影响眼前的恢复，所以是 P2。两条都是缺数据算告警：函数出错、没权限、被删了都会叫。权限只有：读这一个实例（`rds:DescribeDBInstances`）、读大阪那一份复制的备份（`rds:DescribeDBInstanceAutomatedBackups`，资源是那份备份的 ARN 加来源实例）、往 `ZairyuNavi/Backup` 写指标（`PutMetricData` 没有资源级的权限，按 `cloudwatch:namespace` 限定）、写自己的日志组。
  - **worker 卡住**（`alarms.tf` 的 `job_queues`）：见 11.3。日志行由 `src/queue.js` 写（`job.done`、`job.slow`、`eventloop.stall`，只有队列名和毫秒数），`JOBS_IN_WEB=1` 的单进程部署和 SQLite 的定时器、`npm run jobs` 的一轮不变（只多了这几行日志）。
  - 两个 Lambda 的共同做法：Node.js 24（`nodejs24.x`；不用 22：Node 22 上游 2027-04-30 停止维护，Lambda 随后停用 `nodejs22.x`，过了停用后的期限连新建、更新函数都不行，新账号或灾后重建的 `apply` 会失败；两个函数只用 `fetch`、`AbortSignal.timeout` 和运行时自带的 SDK，是 async 的处理函数，Node 24 去掉的回调式写法没用到；Node 24 上游维护到 2028-04-30，到时再换下一个 LTS，和应用镜像升 Node 24 是两件事，那件见 `docs/tech-stack-options.md` 2027 年 4 月以前的一项）、ARM64、128 MB、30 秒超时、每个只留 1 个并发（`monitor_reserved_concurrency`，同一时间最多跑一个；新账号配额不够时设 -1，12.2 第 10 步）；没跑成不重跑、排久了的事件丢掉（下一次很快就来，叠起来跑只会让指标的时间乱）；日志组自己建（60 天，客户管理的密钥：东京的用主密钥，大阪的用副本密钥），日志是 JSON、平台的 START、END、REPORT 行不要（`system_log_level = WARN`）；不放进 VPC（只调 AWS 的 API 和公网的网站，放进去反而要经 NAT）；没有死信队列、X-Ray、代码签名（checkov 的这几项在资源里写了原因跳过）。AWS SDK 用运行时自带的（不加 npm 依赖；运行时自带的 SDK 版本由 AWS 更新，待核实不会破坏这两个函数用到的三个调用）。包是 `deploy/aws/lambda/*.zip`，和源码一起提交（12.1）。
  - 日志和指标里没有个人信息：拨测的请求不带 Cookie、令牌和查询参数（应用不记成功的 `/api/ready`、`/api/health`），日志只有状态码、毫秒数、出错的类别和 `/api/ready` 没过的几项（`writable` 一类）；PITR 的检查只有秒数和 AWS 返回的错误说明；`job.*` 只有队列名和毫秒数。指标的维度是域名、检查名、实例名、队列名。
- **guards（`main.tf`）**：plan 时就拒绝的——区域不在东京、大阪；正式环境没有多可用区、删除保护、14 天、复制到大阪、证书，或者 80 不跳 443、`X-Forwarded-For` 不是 `append`、开了假模型；假模型不在压测环境、或同时有真 key、或会真的发信；没有证书却对外。变量本身另有：备份只收 1 到 14 天、日志只收不超过 60 天的那几档、`app_env` 不收机密和部署决定的那几项。
- **状态的锁**：用 S3 后端自带的锁文件，不建 DynamoDB 表（Terraform 1.11 起推荐这样，`dynamodb_table` 已经不推荐用），所以 `required_version >= 1.11.0`（不是 1.9）。

### 12.8 费用估算（每月，美元，东京）

**价格都是待核实**：这一会话打不开 AWS 的价格页，下面的单价是按 2025 年前后公开的东京价目记的，2026-12-12 写；开账号后在 AWS Pricing Calculator 上逐项核对，改掉这张表。不含 Anthropic（另按 `AI_MONTHLY_USD` 控制）、发信服务商、税。

三列都按 `envs/prod` 的默认部署算（web 2 个分在两个可用区、worker 1 个、NAT 2 个），只换规格和个数。每列能扛多少按本机的比例推（`docs/loadtest-2026-12.md` 第 5 节：一个网页进程约 620 次/秒用满一个核；910 次/秒时库用约 1.1 个核），云上压测（12.5）以后改成实测的数。

| 项 | 单价（待核实） | 限量公开（约 5 千用户） | 1b（1 万用户或第一个季节高峰前） | 每秒 2,000 次（阶段 3，约 10 万用户） |
|---|---|---|---|---|
| 规格 | | web 2 × 1 vCPU、db.t4g.medium 多可用区 | web 2 × 1 vCPU、db.m7g.large 多可用区 | web 4 × 1 vCPU、db.m7g.xlarge 多可用区 |
| 约能扛 | | 网页约 1,200 次/秒，远超限量公开要的量；库是突发型（基线每个 vCPU 20%），长时间忙要另付钱，见下面 | 约 1,200 到 1,300 次/秒（网页 2 × 620；库 2 vCPU 约 1,600 次/秒到顶，80% 告警约 1,300） | 约 2,000 到 2,400 次/秒（网页 4 × 620；库 4 vCPU 约 3,200） |
| Fargate ARM64 | 每 vCPU 小时 0.04045、每 GB 小时 0.00442 | web 2 个（1 vCPU、2 GB，每个 36）72 + worker（0.5、1 GB）18 = 90 | 90 | web 4 个 144 + worker 18 = 162 |
| RDS PostgreSQL 多可用区 | db.t4g.medium 约 0.19/小时、db.m7g.large 约 0.44/小时、db.m7g.xlarge 约 0.88/小时（都是两台的价） | 139 | 320 | 640 |
| RDS 存储 gp3（多可用区两份） | 每 GB 月 0.138 × 2 | 50 GB 14 | 100 GB 28 | 100 GB 28 |
| 备份复制到大阪 | 跨区域传输每 GB 0.09、大阪的备份存储每 GB 月 0.095 | 约 2 | 约 10 | 约 10 |
| ALB | 每小时 0.0243 + 每 LCU 小时 0.008 | 24 | 35 | 50 |
| NAT 网关 | 每个每小时 0.062 + 每 GB 0.062 | 2 个 92 | 2 个 97 | 2 个 97 |
| 公网 IPv4 地址 | 每个每小时 0.005（2024 年 2 月起，用着的、闲着的都收） | 4 个（NAT 的弹性 IP 2、对外 ALB 每个可用区至少 1）15 | 4 个 15 | ALB 扩出来的更多，约 6 个 22 |
| CloudWatch Logs | 写入每 GB 0.76、存储每 GB 月 0.033 | 约 2 | 约 25 | 约 25 |
| Container Insights、告警（约 25 个，每个 0.10）、增强监控 | — | 约 10 | 约 15 | 约 20 |
| 外部拨测、PITR 落后、worker 卡住（2026-12-14 加，12.7） | 自定义指标每个每月 0.30、告警每个 0.10、PutMetricData 每千次 0.01、Lambda 每百万次 0.20 加每 GB 秒约 0.0000134（ARM） | 约 6 | 约 6 | 约 6 |
| KMS（主密钥、大阪副本、状态桶各 1） | 每把每月 1 + 请求 | 4 | 4 | 4 |
| Secrets Manager（5 到 6 个） | 每个每月 0.40 | 3 | 3 | 3 |
| ECR、Route 53（托管区 0.50） | — | 1 | 1 | 1 |
| 流出到互联网 | 每 GB 0.114 | 20 GB 2 | 300 GB 34 | 300 GB 34 |
| **合计（约）** | | **400** | **680** | **1,100** |

- 2026-12-14 加的三样（上表倒数第几行，合计没有跟着改，都在“约”的误差里）：外部拨测约 2（大阪；指标 3 个 0.90、告警 2 个 0.20、每分钟一次的 PutMetricData 每月约 4.3 万次 0.43、Lambda 每月 4.3 万次、每次约 0.5 秒 128 MB，在免费额度里，日志约 13 MB）；PITR 落后约 1（指标 2 个 0.60、告警 2 个 0.20、PutMetricData 每月约 8,600 次 0.09）；worker 卡住约 2.5（日志过滤出的指标 6 到 7 个 1.80 到 2.10、告警 6 到 7 个 0.60 到 0.70，worker 多写的 `job.done` 每天约 4,400 行、每月约 12 MB，写入费不到 0.01）。大阪的单价按东京的记（待核实）。比过的：CloudWatch Synthetics 每分钟一次每月约 52 以上加 S3，Route 53 的健康检查约 2.5 但要在 `us-east-1` 放告警和主题（12.7）。
- 1b 和第三列的日志、流出流量是按 10 万用户估的（1b 在 1 万用户时会少一些），只是同一个量级。
- **限量公开想省**：`web_desired_count = 1`、`nat_gateway_count = 1`（`prod.tfvars` 里写）约 **310**（Fargate 54、NAT 46、IPv4 3 个 11），代价是 web 只在一个可用区（那个可用区出事或发版出错时网站就停）、一个可用区的 NAT 出事时任务出不了网。
- **突发型的库（db.t4g.medium）**：RDS 上是 Unlimited 模式，24 小时平均 CPU 超过基线（每个 vCPU 20%）的部分按 vCPU 小时另收钱（东京的单价待核实；按约 0.075 算，平均 50% 时每月多约 30 美元），上面的表没算。开始收这笔钱时有 P2 告警（12.7）；长期超过 20% 就换 `db.m7g.large`。
- **延长支持**：不进（12.7），所以没有这笔钱；代价是 PostgreSQL 16 标准支持结束前要自己升大版本。

压测一天（`envs/loadtest`，环境开 24 小时、压 8 小时）：数据库 db.m7g.large 单可用区约 0.22/小时 × 24 = 5、存储 100 GB 约 0.5；网页任务 4 个 × 8 小时约 1.6、worker 0.6、发压的任务（4 vCPU、8 GB）约 0.2/小时 × 8 = 1.6；NAT 1 个 1.5；内部 ALB 0.6 加 LCU（每秒 2,000 次、每次约 5 KB 时约 36 LCU，8 小时约 2.3）；请求日志（每秒 2,000 行 × 8 小时约 12 GB）约 9；公网 IPv4 只有 NAT 的 1 个（ALB 在 VPC 里）约 0.12；合计**约 25 到 35 美元**。加一轮 `db.m7g.xlarge`（12.5 第 5 步）多约 5 美元。用完不 `teardown` 的话每天照样花约 10 美元（数据库和 NAT）。

### 12.9 验证过的（2026-12-12、2026-12-14，没有 AWS 账号）和没有验证的

验证过的（都在本机，离线）：

- Terraform 1.17.2（`linux_amd64`）、`hashicorp/aws` 6.74.0（2026-11-23 发布），都从 `releases.hashicorp.com` 下载并核对了 `SHA256SUMS`（没有核对 GPG 签名：拿不到 HashiCorp 的公钥）。provider 放在本机的 filesystem mirror 里，`TF_CLI_CONFIG_FILE` 指过去。四个根配置（`bootstrap`、`envs/prod`、`envs/loadtest`、`envs/osaka-drill`）`terraform init -backend=false` 和 `terraform validate` 通过，`terraform fmt -recursive -check` 通过。锁文件（`.terraform.lock.hcl`，四个根配置一样）用 `terraform providers lock -fs-mirror=… -platform=linux_amd64 -platform=linux_arm64 -platform=darwin_arm64` 生成，带这三个平台的 `h1:` 哈希；别的平台（例如 Intel 的 Mac）第一次 init 时要联网补哈希。
- `terraform test`（假的 AWS provider，`mock_provider`，不连 AWS）：模块 15 条（正式环境能 plan，并检查 14 天、不留快照、多区域密钥和副本、日志 60 天、ALB 的 `append`、80 跳 443、健康检查、环境变量、不进延长支持、`RDSOSMetrics` 自己建、突发型的库有 CPU 积分的告警、建账号时不给 `migrator` 看统计的权限；没证书、单可用区、7 天、不复制、`preserve`、假模型、15 天、日志 90 天、`app_env` 放机密、`app_env` 放 `NODE_TLS_REJECT_UNAUTHORIZED`／`NODE_OPTIONS`／`PGSSLMODE` 都被拒，应用自己的 `PG_POOL_MAX`、`PGBOSS_SCHEMA` 照收；压测环境能 plan，压测工具只有 `migrator` 的连接串；压测开假模型又给真 key、对外的明文 80 都被拒），三个环境各 1 到 2 条。跑这些的时候找出一处 `validate` 查不出的错（告警的说明取错了下标），已改。
- checkov 3.4.14（`deploy/aws/.checkov.yaml`）：263 项通过、0 项失败、61 项跳过（每一项跳过都写在对应资源里，`#checkov:skip=编号:原因`，例如日志不到 1 年、访问日志、流日志、IAM 数据库认证、密钥不自动轮换、压测和演练没有删除保护、多可用区和增强监控）。注意：`for_each` 的表写成 `merge(…条件…)` 时 checkov 展不开，那张表里的告警一个都不查（2026-12-12 试出来的），所以按条件建的告警另写成带 `count` 的资源。
- `test/deploy-aws.test.js`（按文字查 `.tf` 和脚本的关键设置）、`test/deploy-aws-app.test.js`、`test/db-bootstrap.test.js`：两种存储都通过。
- 2026-12-12 审查后补的（本机）：`log_error_verbosity=terse` 在 PostgreSQL 16 上去掉了违反约束时带邮箱的 `DETAIL`（`default` 时有）；压测的账号模型（管理员是带 `pg_monitor` ADMIN 的非超级用户）下 `db-bootstrap`（`LOADTEST_STATS_GRANTS=1`）→ `db-migrate` → `gen-dataset`（3,000 个账号）→ `pg-scale.js explain`、`jobs` → `loadtest.js`（`GEN_THREADS=2`）都用 `migrator` 跑通，管理员读表是 `permission denied`；`/api/ready`、`/api/health` 用 HEAD 是 404、GET 是 200（12.2 第 11 步改成 GET）。
- `fetch-rds-ca.sh --check`：AWS 现在发布的证书包和仓库里的一样。`shellcheck` 0.11 查五个脚本没有问题；`run-task.sh` 用假的 `aws`、`terraform` 跑过一遍，拼出来的 `run-task` 参数（换掉的命令、加的环境变量）对。
- 2026-12-14 补的三样（外部拨测、PITR 落后、worker 卡住，12.7）：同样的 Terraform 和 provider（没有加 provider，四个锁文件没动），四个根配置 `validate`、`fmt -check` 通过；`terraform test` 模块 21 条（加了 6 条：正式环境的拨测、PITR、worker 卡住的设置，上线以后发通知、缺数据算卡住、提醒每小时时有 `zn-remind` 的告警，一天只跑一次时不建，正式环境关掉拨测或 worker 卡住的告警被拒，不复制备份的环境开拨测被拒，阈值和并发数的范围；压测环境一样都没有），三个环境 2、1、1 条（压测、演练没有这几样）；checkov 342 项通过、0 项失败、103 项跳过（新加的跳过：Lambda 不在 VPC、没有死信队列、环境变量不用客户管理的密钥、没有代码签名、没有 X-Ray，`PutMetricData` 的资源是 `*`，两个日志组不到 1 年；每个环境各算一次）。按条件的 `for_each`（`var.x ? 表 : {}`）checkov 展得开，新加的告警都查了。两个 Lambda 用换掉 SDK 和 `fetch` 的测试跑过（`test/deploy-aws-lambda.test.js`），拨测另在本机对一个自签证书的 HTTPS 服务跑过真的 `fetch`：证书不受信任时是 `DEPTH_ZERO_SELF_SIGNED_CERT`、找不到域名是 `ENOTFOUND`、503 时带上 `failed`。zip 用 Python 的 `zipfile` 和 `unzip -t` 打开核过。`job.done`、`job.slow`、`eventloop.stall` 在本机 PostgreSQL 16 上用真的 pg-boss 跑过（`test/pg-jobs.test.js`）。`docs.aws.amazon.com` 从这台机器打不开（代理拒绝），下面“待核实”的几项没能对照文档；IAM 的动作、资源类型和 `cloudwatch:namespace` 条件键用 policy_sentry 的 IAM 定义库核过，`DescribeDBInstanceAutomatedBackups` 的参数和 `RestoreWindow.LatestTime` 用 botocore 1.35 的 RDS 接口定义核过。

没有验证的（要账号）：任何 `apply`、`plan`；RDS 能不能接受这几个参数（`log_parameter_max_length`、`log_error_verbosity` 在 RDS 的参数组里能不能改）、多区域密钥的自动轮换、恢复（`restore_to_point_in_time`）时同时设 `manage_master_user_password`、大阪的自动备份复制和副本密钥解得开；`engine_lifecycle_support` 设成不进延长支持以后的实际表现和 PostgreSQL 16 标准支持结束的日期；Fargate 临时卷的属主（uid 1000 能不能写 `/tmp`）；ALB 的 `preserve`、`append` 的实际表现（按 AWS 文档的说法写的，待核实）；`pg_stat_statements` 由主账号装，主账号能不能把 `pg_monitor` 和 `pg_stat_statements_reset` 转授给 `migrator`（压测环境）；Container Insights 按 `TaskDefinitionFamily` 的 CPU 指标（`loadtest.sh collect`）；RDS 突发型的 CPU 积分单价；ECR 复制到大阪的仓库的加密方式；GitHub Actions 的 ARM runner 和 aws CLI；价格。镜像没有真正构建过（这台机器没有 Docker 服务）。2026-12-14 的三样另有：CloudWatch 确实没有 PITR 可恢复时间的指标（没能对照文档）；大阪的 Lambda 有没有 ARM64 和 `nodejs24.x`（Lambda 的 `nodejs24.x` 停用日期，按 Node 24 上游 2028-04-30 停止维护估，到时换下一个 LTS）；新账号的 Lambda 并发配额够不够每个函数留 1 个（不够时 `monitor_reserved_concurrency = -1`）；Lambda 代入执行角色时带不带 `aws:SourceAccount`（没核到，所以信任关系没加这个条件）；`aws_db_instance_automated_backups_replication` 的 `id` 是不是大阪那份备份的 ARN（`db_backup_replication_arn` 输出也是按这个写的）、`rds:DescribeDBInstanceAutomatedBackups` 按那份备份的 ARN 加来源实例授权够不够（不够时检查的日志里是 `AccessDenied`，P2 会因为缺数据而响）；大阪的备份平常落后多少（P2 的 60 分钟是估的）；ACM 的 `DaysToExpiry` 指标的名字、维度和每天一次；CloudWatch 告警 24 个 1 小时的窗口（`zn-remind`）；运行时自带的 SDK 版本更新会不会改坏这两个函数；Lambda 的 JSON 日志加 `system_log_level = WARN` 去掉 START、END、REPORT 行；大阪的单价。

已经确认、不用再核的：Fargate 不支持 `no-new-privileges`（ECS API 的说明，12.7）。

### 12.10 告警：是什么意思、先看哪里（2026-12-14）

告警的名字是 `zairyu-prod-<下表的名字>`，说明（`alarm_description`）开头是 `[P1]` 或 `[P2]`。P1 马上处理（网站打不开、可能丢数据），P2 第二天早上看。大阪的只有拨测那一条（`--region ap-northeast-3`），其余都在东京。处理完在这里补一句经验。看日志：`aws logs tail <日志组> --since 30m`（web 是 `/zairyu/zairyu-prod/web`，worker 是 `/zairyu/zairyu-prod/worker`，一次性任务是 `/zairyu/zairyu-prod/tasks`）。

| 告警 | 级别 | 是什么意思 | 先看哪里、先做什么 |
|---|---|---|---|
| `probe-ready-p1`（大阪） | P1 | 从外面连续 3 分钟打不开 `https://域名/api/ready`，或拨测自己没跑 | 先看是不是计划内的停机：日本时间周二 3:00-4:00 的维护窗口（`db_maintenance_window`）里、或 `aws rds describe-events --source-identifier zairyu-prod --source-type db-instance --duration 60` 里有维护、升级（`auto_minor_version_upgrade` 打开着，小版本升级在多可用区上主备一起升，库会停几分钟，`/api/ready` 这段时间是 503），是的话等它回到 200，过了 30 分钟还没回来再按下面查。再看拨测的日志 `aws logs tail /aws/lambda/zairyu-prod-uptime-probe --region ap-northeast-3 --since 10m`，看每一项的 `status`、`error`：`ENOTFOUND` 是 DNS（域名的记录、域名过期）；`CERT_*`、`ERR_TLS_*` 是证书（ACM 控制台）；`TimeoutError`、`ECONNREFUSED`、`ECONNRESET` 是 ALB 或东京的网络（AWS Health Dashboard，东京这边的 `web-no-healthy-target` 响没响）；`502`、`503` 是应用（同下一行，`failed` 里是 `/api/ready` 没过的几项）；日志里一行都没有是拨测自己的问题（大阪的 Lambda 的 Errors、Throttles），网站可能是好的，自己用浏览器打开确认 |
| `web-no-healthy-target-p1` | P1 | ALB 后面没有一个 `/api/ready` 200 的 web 任务：网站打不开 | 先同上一行看是不是维护窗口里的 RDS 维护、升级（`describe-events`），是的话等它回来；不是的话 `aws ecs describe-services --cluster zairyu-prod --services web --query 'services[0].events[:5]'`；web 的日志里 `没有启动`、库连不上（`/api/ready` 的 `readable`、`writable`）；RDS 的事件（切换中？）。刚发过版就回滚（12.3 第 5 步） |
| `web-not-running-p1` | P1 | web 一个任务都没在跑 | 同上的 service events（镜像拉不到、密钥读不到、启动就退出）；`aws ecs list-tasks --cluster zairyu-prod --service-name web --desired-status STOPPED` 看停的原因（`stoppedReason`） |
| `app-start-failed-p1` | P1 | web 启动时报“没有启动”，任务在反复重启 | web 日志里那一行写了哪一项设置不对（缺密钥、`APP_URL`、预算的变量写错一类）；改 tfvars 或 `./secret.sh`，或回滚 |
| `db-storage-low-p1` | P1 | 数据库剩余存储不到 5 GB | 自动扩容是不是到了 `db_max_allocated_storage`（`aws rds describe-db-instances` 的 `AllocatedStorage`、`MaxAllocatedStorage`）：先调大它、apply；再查哪张表涨了（保存期限的删除是不是停了：看 `job-stalled-zn-maintain`） |
| RDS 事件（P1 主题：failure、failover、low storage、recovery） | P1 | 数据库故障、主备切换、存储不足、恢复 | 邮件里的事件说明；切换时连接会断几十秒，应用和 pg-boss 自己重连，看 `/api/ready` 回到 200；不回来按 11.5 准备恢复 |
| `pitr-lag-p1` | P1 | 数据库的时间点恢复落后 15 分钟以上（现在出事会多丢数据），或检查没跑 | 检查的日志 `aws logs tail /aws/lambda/zairyu-prod-backup-lag --since 30m`：`errors` 里有 `AccessDenied`、`Throttling` 是检查本身的问题（权限、AWS 的接口），手动看 `aws rds describe-db-instances --db-instance-identifier zairyu-prod --query 'DBInstances[0].LatestRestorableTime'`；`primarySec` 真的大是备份本身停了：RDS 的事件（backup 类）、实例状态（`storage-full`、`incompatible-*`），开 AWS 的支持工单。担心丢数据时可以做一次手动快照，**14 天内删掉**（11.1） |
| `osaka-backup-lag-p2` | P2 | 复制到大阪的备份能恢复到的时刻落后 60 分钟以上，或检查没跑 | 同上的日志看 `replicaSec`、`errors`；`aws rds describe-db-instance-automated-backups --region ap-northeast-3` 的 `Status`、`RestoreWindow`；复制停了时看 `aws rds describe-db-instances` 的 `DBInstanceAutomatedBackupsReplications` 还在不在，不在就 apply 一次（`aws_db_instance_automated_backups_replication` 会重建） |
| `cert-expiry-p2` | P2 | 证书剩不到 30 天，ACM 的自动续期没成 | ACM 控制台里证书的“续期状态”；DNS 验证用的 CNAME（`certificate_validation_records` 输出）还在不在 |
| `job-stalled-zn-notify-p2`、`-zn-outbox-p2`、`-zn-maintain-p2`、`-zn-billing-p2`、`-zn-remind-p2` | P2 | 那个队列在应该做完一轮的时间里一轮都没做完（worker 卡住了或没在跑） | worker 的日志最近有没有别的行（一行都没有：worker 死了或日志断了，看 `worker-not-running`）；有 `job.slow`、`eventloop.stall` 的看下一行；11.3 的查询看工作者的心跳和 `pgboss.job` 里那个队列的 `state`（一直 `active` 的是卡住的那一轮）。`zn-outbox` 的先分清是积压还是卡住：发件箱一轮最多发 2 分钟、没发完马上接着排（11.3），所以正常积压时 `job` 行（带 `sent`、`more`）和 `job.done` 照样每两分钟左右有；隔一分钟查两次 `SELECT status, count(*) FROM outbox GROUP BY 1`（只有数量），`sent` 在涨就是在发、不是卡住，不要重启。确认卡住了再 `aws ecs update-service --cluster zairyu-prod --service worker --force-new-deployment` 换一个 worker（卡住的那一轮到了超时会交给新的），再找原因；正在发的那一封占了 10 分钟，之后会再发一遍（“至少发一次”，同一个编号，收件方可能收到两封），所以发件箱不要在发信中途随手重启 |
| `job-slow-p2` | P2 | 一轮跑了 `SLOW` 秒还没完（不打断它） | 日志里 `job.slow` 的 `queue`；那个队列后面有没有 `job.done`（慢但做完了）；数据库慢不慢（`db-cpu`、Performance Insights 里那段时间的语句）；`zn-maintain` 慢常是积压（保存期限一轮最多 20 批）；`zn-outbox` 的一轮按理 2 分钟加最后一封（`MAIL_TIMEOUT_MS`，默认 15 秒）就停，到 3 分钟还没完说明有一封发不动（发信商的接口慢、SMTP 连不上），看发信商的状态页，不用重启 |
| `eventloop-stall-p2` | P2 | worker 的事件循环被堵住 5 秒以上 | `eventloop.stall` 前后的 `job.*` 行看是哪个队列在跑；同步的大计算、超大的 JSON 一类，按那个任务的代码查；反复出现就换 worker 并开问题单 |
| `worker-not-running-p2` | P2 | worker 10 分钟没在跑：提醒、发件箱、保存期限都停了 | 同 `web-not-running` 的 service events（换成 `worker`） |
| `mail-throttled-often-p2`、`mail-throttled-often-web-p2` | P2 | 30 分钟里被发信商限流超过 3 次，每次停几秒就好：`MAIL_RATE_PER_SEC` 设得比对方真实的限额高。程序会自己降到限额附近，信发得出去，但每次停的几秒里验证码也停 | 日志里 `mail.throttled` 的 `ratePerSec`（降到每秒几封）：把 `MAIL_RATE_PER_SEC` 改成比最近几行里最大的那个再小一点，或发信商后台写的限额 × 0.8，重新发布 web 和 worker。当天发不发得完看 `mail-behind` |
| `mail-behind-p2` | P2，**当天就要看** | 今天、明天到期的提醒按这一轮的快慢，日本时间 24 点之前发不完，过了 24 点就不发了 | 日志里 `mail.behind` 的 `n`、`perSec`、`canSend`。`perSec` 接近 `MAIL_RATE_PER_SEC`：在发信商的限额以内调高它，重新发布 worker 和 web（最低要 `n` ÷ 到 24 点的秒数）。比它低很多：在限流（看上一行）、`MAIL_CONCURRENCY` 不够或发信商变慢（第 2 节“发信的快慢”）。限额加不上去的话，今天会有人收不到，记下来给负责人（`docs/handoff/owner-inputs.md` 最后一节） |
| `mail-late-p2` | P2 | 有 10 封以上的提醒排得太久、过了日子没有发 | 日志里 `mail.late` 的 `n`、`last`（当天到期、以后不会再有邮件的）。人数用 `SELECT count(*) FROM outbox WHERE last_error='排得太久，过了日子' AND created_at > '…'`。前一天有没有 `mail-behind`；按上一行把上限调够，下一个高峰日之前改好。不要补发：说的日子已经过了 |
| `mail-throttled-p2`、`mail-throttled-web-p2` | P2 | 发信商一直说太快了（`mail.throttled` 连着 3 次以上，或一次要停 5 分钟以上）。**停着的时候验证码也发不出去**，找回账号、绑邮箱都收不到 | 日志里这一行的 `pauseMs`（这次停多久）、`streak`（连着几次）、`retryAfterMs`（对方要求等多久）；后面有没有 `mail.resumed`（自己好了）。没好：去发信商的后台看是每秒的限额还是每天的限额。每秒的：把 `MAIL_RATE_PER_SEC` 减半再发布；每天的用完了：先联系发信商提高，当天提醒发不完是正常的（第 2 节的检查单）。不用重启，也不用清库：每次停完会自己拿一封去试 |
| `job-failed-p2`、`job-failed-web-p2` | P2 | 定时任务失败（`job.failed`） | 日志里 `job.failed` 的 `queue`、`error`（已去掉邮箱和密码）；按退避重试 3 次，重试成功就只是记一下 |
| `web-unhealthy-target-p2` | P2 | 有 web 任务 `/api/ready` 不是 200 | 同 `web-no-healthy-target`，只是还有好的在顶着 |
| `alb-5xx-p2`、`target-5xx-p2` | P2 | 5 分钟 5xx 超过 20 个 | `target-5xx` 看 web 日志里 `status` 500 的 `route` 和标准错误；`alb-5xx` 是 ALB 自己回的（502：任务关连接，看 `KEEPALIVE_TIMEOUT_MS`；503：没有健康的任务；504：超时） |
| `target-p95-slow-p2` | P2 | p95 连续 15 分钟超过 1 秒 | 哪些 `route` 慢（web 日志的 `ms`）；助手的请求本来就慢；数据库的 CPU、Performance Insights |
| `db-cpu-p2`、`db-connections-p2`、`db-memory-low-p2`、`db-read-latency-p2`、`db-cpu-credits-charged-p2` | P2 | 数据库忙、连接多、内存少、读慢、突发型开始另收钱 | Performance Insights 的语句排名；连接数对照 11.2 的公式；长期如此按 12.8 升规格 |
| `db-deadlock-p2` | P2 | 数据库日志里有 `deadlock detected` | `/aws/rds/instance/zairyu-prod/postgresql` 里那一行（`terse`，只有语句没有值）；按语句找到 store 里的方法 |
| `chat-daily-cap-p2`、`ai-cost-cap-p2` | P2 | 助手全站的句数或花费上限到了，今天的助手都答 429 | 管理后台“AI 花费”；是不是被刷（按来源地址、账号的限流日志）；要放宽时按第 2 节改 `CHAT_DAILY_MAX`、`AI_*` |
| RDS 事件（P2 主题：backup、maintenance、notification、configuration change、availability） | P2 | 备份、维护、设置改动等通知 | 看一眼是不是预期的（维护窗口、自己 apply 的改动）；backup 失败时连着看 `pitr-lag` |

计划内的停机（自己要做的 RDS 升级、改规格、恢复演练以外的停机）：事先把会响的几条的通知关掉，做完再打开，免得半夜叫醒值班的人。`aws cloudwatch disable-alarm-actions --region ap-northeast-3 --alarm-names zairyu-prod-probe-ready-p1`，东京的 `zairyu-prod-web-no-healthy-target-p1`、`zairyu-prod-web-unhealthy-target-p2` 同样（不加 `--region` 的那个）；做完 `enable-alarm-actions` 同样的名字，并确认 `/api/ready` 是 200。AWS 自己安排的小版本自动升级（每周二 3:00-4:00 的窗口）不会事先关，按上面 `probe-ready-p1` 的第一步认出来；嫌吵的话可以把 `auto_minor_version_upgrade` 改成 `false`、自己挑时间升（没改，要负责人定）。
