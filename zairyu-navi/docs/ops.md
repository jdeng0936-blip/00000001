# 运维手册（部署、备份、压力测试、应急）

适用于第一期：一台虚拟机，`compose.yaml` 起两个容器（应用 `app` + 反向代理 `caddy`），数据库是应用容器里卷上的一个 SQLite 文件。换成托管 PostgreSQL（方案 H，2026-12-08 决定）以后的做法见第 11 节“PostgreSQL”：库交给托管服务，定时任务交给 pg-boss，备份交给托管服务的时间点恢复。这份手册写于 2026-11-28；这一会话没有真实的云账号，下面的内容在本机的 Docker 上跑过（见各节的“验证过的”），真实上线时按“部署”一节从头走一遍。

## 1. 组成

| 部分 | 说明 |
|---|---|
| `Dockerfile` | `node:22.23.5-bookworm-slim`（固定到具体版本的 tag，升级时改这一行并跑 `npm test`、`npm run e2e`）。复制 `package.json` 和 `package-lock.json` 后跑 `npm ci --omit=dev`（只装两个运行时依赖 `pg`、`pg-boss` 和它们的依赖，严格按锁文件，装完清掉 npm 缓存），再复制 `src/`、`web/`、`data/`、`tools/backup.js`、`tools/db-migrate.js`、`tools/migrate-sqlite-to-pg.js`。依赖在构建时装好，运行时根目录照旧只读。用镜像自带的非 root 用户 `node`（uid 1000）运行；库在 `/data`、备份在 `/backups`（两个卷，目录权限 700）；`HEALTHCHECK` 每 30 秒请求一次 `/api/health`；`CMD ["node", "src/server.js"]`（不经过 npm，SIGTERM 直接到服务器） |
| `compose.yaml` | `app`：根目录只读（`read_only: true`），`/tmp` 挂 64MB 的 tmpfs（SQLite 的临时文件），`cap_drop: ALL`、`no-new-privileges`、`init: true`，不对外开端口，只给 Caddy 连；`TRUST_PROXY=1`、`SHUTDOWN_TIMEOUT_MS=25000`、`stop_grace_period: 35s`（要比前者长）；两个容器的日志都用 `journald` 驱动（`cache-disabled`，不另存本地缓存），由主机的 journald 按时间删（见下一行和“请求日志”）。`caddy`：`caddy:2.11.9-alpine`，开 80、443（含 HTTP/3 的 443/udp）。两个可选的（profile，不加 `--profile` 不起）：`worker`（`--profile worker`，同一个镜像跑 `node src/jobs.js`，PostgreSQL 时是常驻的 pg-boss 工作者，没有 HTTP 所以关掉镜像的存活检查）；`postgres`（`--profile pg`，**只给本机开发**：`postgres:16.15-bookworm`，`pg_isready` 健康检查，数据在卷 `pgdata`，不对外开端口，密码取 `deploy/.env` 的 `PG_DEV_PASSWORD`）。`app`、`worker` 对 `postgres` 是 `required: false` 的依赖：起了就等它健康，没起不等 |
| `deploy/journald-zairyu.conf` | 主机 journald 的设置：`MaxRetentionSec=89day`、`MaxFileSec=1day`（每天换一个文件、删掉最新一条也早于 89 天的文件，任何一条最多留 90 天）。**部署时必须装**（“部署”第 1 步）：Docker 的 `json-file` 只能按大小轮换，按大小留的话人少的时候会留好几个月，和隐私政策第 2 条“保存 90 天”不符。这是整台主机的设置，主机自己的系统日志也按这个期限删 |
| `deploy/Caddyfile` | 自动申请和续期证书（Let's Encrypt）、80 跳到 443、gzip/zstd、给每个请求加 `X-Request-Id`（应用在 `TRUST_PROXY=1` 时沿用它）、主动健康检查 `/api/ready`（10 秒一次，应用没就绪或在停机收尾时不往那边转）。Caddy 不写访问日志（完整地址里可能有退订令牌），访问日志由应用写 |
| `deploy/env.example` | 环境变量的样板，复制成 `deploy/.env`（`chmod 600`，不要提交；`.gitignore` 已挡 `.env`，`.dockerignore` 挡住 `deploy/.env`） |

### 环境变量

应用的全部变量见 README“运行”。部署相关的几项：

| 名称 | 在哪里设 | 说明 |
|---|---|---|
| `SITE_DOMAIN` | `deploy/.env` | 对外的域名，Caddy 用它申请证书。compose 的变量替换要读它，所以命令一律带 `--env-file deploy/.env`（没带的话 compose 直接报错说明） |
| `APP_URL` | `deploy/.env` | `https://` 加域名，邮件里的链接用。`MAIL_SENDER` 是 `http`、`smtp` 时必填 |
| `ADMIN_TOKENS` | `deploy/.env` | `名字:令牌`，令牌用 `openssl rand -base64 33` 生成；见“轮换管理员令牌” |
| `ANTHROPIC_API_KEY` | `deploy/.env` | 助手用；见“轮换 API key” |
| `MAIL_*`、`SMTP_*`、`BILLING_*`、`REMINDERS_ENABLED` 等 | `deploy/.env` | 见 README。`MAIL_SENDER=http` 时 `APP_URL`、`BILLING_PLANS`、`BILLING_BANK_TEXT` 不填不启动（有意的） |
| `PORT`、`DB_FILE`、`BACKUP_DIR`、`TRUST_PROXY`、`SHUTDOWN_TIMEOUT_MS` | `compose.yaml` | 由部署方式决定，不放进 `.env` |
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
- **停机收尾**（SIGTERM、SIGINT）：先停定时器（提醒、展示费、发件箱重试），不再接新连接，`/api/ready` 变 503；手上的请求在 `SHUTDOWN_TIMEOUT_MS`（默认 25 秒）之内照常回答（回答后关掉连接），超时的强制断开；等正在发的那一轮邮件发完（同样有时限）；关数据库，以 0 退出。日志里有 `{"msg":"shutdown"}` 和 `{"msg":"stopped","forced":N}`（`forced` 是被强制断开的请求数）。再收到一次信号就不等了（退出码 1）。助手的一轮最长 120 秒，停机时正在回答的会被断开，用户重发即可。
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

  **PostgreSQL 时（设了 `DATABASE_URL`）不用上面这两行 cron，也不用进程里的定时器**，交给 pg-boss（`src/queue.js`）：五个队列 `zn-notify`（每分钟）、`zn-billing`（每小时第 7 分）、`zn-maintain`（每分钟，清理和保存期限）、`zn-outbox`（每分钟，另外别的任务排了邮件时马上排一次）、`zn-remind`（`REMINDERS_ENABLED=1` 时，按 `REMINDER_INTERVAL_MIN` 换算成日本时间 `REMINDER_HOUR` 点到 23 点的 cron）。`JOBS_IN_WEB=1` 时网页进程同时是工作者；`JOBS_IN_WEB=0` 时起 `worker`（`docker compose --env-file deploy/.env --profile worker up -d worker`，可以起几个）。几台网页机、几个 worker 同时在跑时每一轮只跑一次（定时由 pg-boss 在库里抢租约只排一个任务，任务用 `SKIP LOCKED` 只交给一个工作者，队列策略不让两轮叠在一起），失败的按指数退避重试 3 次（30 秒起、最长 10 分钟），日志只有数量（`{"msg":"job", queue, ms, …}`，出错是 `{"msg":"job.failed", queue, retry, error}`，错误说明去掉邮箱和库的密码）。`npm run jobs -- --once` 照旧只跑一轮就退出（手动补跑）。所有进程的定时设置（`REMINDERS_ENABLED`、`REMINDER_INTERVAL_MIN`、`REMINDER_HOUR`）要一样：每个进程启动时都把定时写进库里，最后启动的那个说了算。
- **保存期限**（2026-12-08 负责人决定，隐私政策第 6 条；`src/store-common.js` 的 `RETENTION`，`src/store/sqlite/maintenance.js` 和 `src/store/pg/maintenance.js` 的 `applyRetention`）：操作记录 13 个月；发件箱的收件地址和正文 30 天清空、整行 13 个月删除（还在排队的不删）；提醒发送记录（`reminder_sends`）到期日以后 13 个月；助手对话每一轮 12 个月（按轮删，最后一次对话超过 12 个月的整行删）；每个账号每天的 AI 花费 2 天；全站每天的 AI 用量和“资料库暂无”统计 400 天；咨询（连同回复和行政书士的核对）在最后一次动静（发出、回复、改状态、核对；`inquiries.last_at`，旧库打开时按发出、最后一条回复、核对的更新时间补）之后 24 个月（“咨询结束后 2 年或删号”）；验证码和限流记录照旧（失效后 24 小时、24 小时）。每批最多 500 行、一个短事务，一轮最多 20 批，删不完的下一轮接着删；每批按（时间, 主键）的先后删最早的那些、从上一批停下的地方往后接着找（2026-12-11 起，以前每批从头找，PostgreSQL 上有别的长事务开着时后面的批越读越多，`docs/loadtest-2026-12.md` 第 4 节），积压时两种存储删的是同样的行（提醒发送记录和每天的 AI 花费只按日期：先删早的那几天，同一天的一轮删不完时删哪几行两边可以不一样，删的数一样）；日志里写“保存期限：删掉 audit N，…”（只有数量）。按期限删的语句都有索引（`test/phase0.test.js` 用 `EXPLAIN QUERY PLAN` 查）。
- **助手的花费**（`src/aicost.js`）：每次对话（含工具循环里的几次请求）结束后，按天和模型把请求数、输入、输出、缓存写入、缓存读取的 token 数和按价目表估算的花费记进 `ai_usage`，并记到这个账号当天的花费上（`ai_user_spend`，2 天）；标准输出写一行 `{"msg":"chat.usage", model, downgraded, ok, requests, inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, usd}`（没有账号、没有内容）。管理后台“AI 花费”页按天看（`GET /api/admin/ai-usage`），包括缓存读取占输入的比例（提示缓存的命中情况，上线后用两周真实数据重算每月的花费）。
- **限流**（README“写进代码的合规规则”里的“限流”）：次数存在库里的 `rate_events`（全站的助手限额按分钟累计，存在 `rate_minutes`），重启、发布新版本都不清零，每分钟清掉 24 小时以前的。改成按分钟累计的那一版（2026-12-10，`src/pg/006_rate_minutes.sql`）升级时把旧的全站助手限额的记录按分钟抄进 `rate_minutes`，原来的留着（24 小时内清掉）；之后两边各记各的（滚动发布时新旧进程互相数不到那几分钟记的）：回滚到它之前的版本时，旧版本数得到升级前记的，数不到新版本这段时间记的（最多再放过新版本跑的那段时间里问的句数），回滚以后再升级也不再抄回滚期间记的。删号、换绑和解除邮箱时按账号和邮箱的哈希删掉它们的限流记录，走 key 里第一个、第二个哈希的两个表达式索引（2026-12-11，`src/pg/007_rate_hash_idx.sql`，SQLite 旧库打开时补上；以前是整表扫）。放在 Caddy 后面要开 `TRUST_PROXY=1`（`compose.yaml` 已开），否则所有人的来源地址都是 Caddy、一起被限。

## 3. 部署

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
2. 库的结构只会加表、加列（`createStore` 打开时补），旧代码能用新库，回滚一般不用动库（全站助手限额回滚到按分钟累计以前的版本时的情况见第 2 节“限流”）。新版本改了数据的写法、旧代码读不了时，按“恢复”用发布前的那份备份，并说明这期间的写入会丢。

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

方案 H（2026-12-08 负责人决定，`docs/tech-stack-options.md`“四之三”）：上线前换成托管 PostgreSQL 16。代码这边已经能用（`npm run test:pg`、`npm run e2e:pg` 全过）；云账号还没有（负责人 12-11 定云厂商），下面的托管设置是要求，开好账号后按它配，**每一项配好后在这一节记下实际的值和日期**。数字后面写“待核实”的，要在云厂商的文档或控制台上确认。

### 11.1 托管 PG 的设置（要求）

| 项 | 设成 | 说明 |
|---|---|---|
| 版本 | PostgreSQL 16（小版本自动升级打开，维护窗口放在日本时间周二 3 点到 4 点一类的低峰） | 和 CI、`tools/pg-dev.js`、`compose.yaml` 的 `postgres:16.15-bookworm` 一致 |
| 部署 | 多可用区（主备自动切换），东京区域 | 故障切换时连接会断几十秒：store 和 pg-boss 都会重连，正在跑的请求失败一次 |
| 自动备份和时间点恢复（PITR） | 保留 **14 天** | 隐私政策第 8 条“备份最长保留 14 天”（2026-12-08 决定，律师 2027-01-15 前确认）。不要设得更长 |
| 跨区域备份复制 | 复制到**大阪**，保留 **14 天** | 大阪那边要能解开：存储加密用 KMS 多区域密钥（或在大阪有副本密钥），演练时确认（11.4） |
| 手动快照 | 发布前做的手动快照 **14 天内删除**；不留长期快照；删除实例时**不保留**最终快照和自动备份；AWS Backup 一类只用连续备份或保留不超过 14 天的计划 | 手动快照、最终快照、复制出的快照不会自动过期（待核实），不这样做“最迟约 15 天”就不成立。每周查一次快照列表，超过 14 天的删掉（P2 告警） |
| 存储加密 | 打开（KMS 客户管理的多区域密钥） | |
| TLS | 服务器强制 TLS（例如 `rds.force_ssl=1`）；应用一律 `sslmode=verify-full&sslrootcert=/run/secrets/db-ca.pem` | `verify-full` 同时校验证书链和主机名。不用 `require`（只加密、不校验对方）、`prefer`、`disable`（`disable` 只用于本机的 `--profile pg`）。CA 文件（云厂商的根证书包）只读挂进容器；换 CA 时先把新旧两份合在一个文件里 |
| 网络 | 只在私有子网，只允许应用机和运维机的安全组连 5432，不开公网访问 | |
| 账号 | 应用用的账号（`app`）对应用的表只有读写（`PG_MIGRATE=0`，没有建表权限）；迁移用另一个账号（`migrator`，应用的表的属主），只在部署时用。`pgboss` schema 归 `app`：建库时由管理员账号（不是 `migrator`，它不是 `app` 的成员）执行一次 `CREATE SCHEMA pgboss AUTHORIZATION app`。pg-boss 维护时要建按天的分区表、重建自己的索引，它的迁移也由 `app` 做：进程启动时（和 `PG_MIGRATE` 无关；`PGBOSS_MIGRATE=0` 才不做），或部署时 `db-migrate` 带 `PGBOSS_MIGRATE_URL`（11.4）。schema 已经在时 pg-boss 不再执行 `CREATE SCHEMA`（那一句要库上建 schema 的权限，`app` 没有）。没先建的话 `db-migrate` 用 `migrator` 建出来归 `migrator`，`app` 的 worker 起不来（报 permission denied，并提示看这一行） | 两个账号的密码放密钥管理，进 `deploy/.env` 的只有 `app` 的。`migrator` 给 `app` 授权：`GRANT USAGE ON SCHEMA public TO app; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app; ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app`（identity 列另要 `GRANT USAGE ON ALL SEQUENCES …`）。上线前用 `app` 账号跑一遍 `npm run test:pg` 的子集确认权限够。这一套（管理员建 pgboss、`migrator` 迁移并授权、`app` 的 worker 在 `PG_MIGRATE=0` 下起来）在本机的 PostgreSQL 16 上由 `test/pg-jobs.test.js` 最后一条按原样跑 |
| 参数组 | `idle_in_transaction_session_timeout` 60 秒（兜底；应用自己设 30 秒）、`log_min_duration_statement` 1000 毫秒、`log_connections`/`log_disconnections` 打开、`shared_preload_libraries` 含 `pg_stat_statements` | 数据库的日志里有语句文字，没有参数值（参数化查询）；日志保留期不超过 90 天（和请求日志一样，隐私政策第 2 条） |
| 监控和告警 | CPU、连接数（超过 `max_connections` 的 80% 时 P2）、可用存储、复制延迟、死锁数、慢查询数；PITR 最新可恢复时间落后 15 分钟以上时 P1 | 和 `docs/tech-stack-options.md` 第六部分的 P1、P2 一致 |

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
- 看工作者在不在：`SELECT name, host, heartbeat_on FROM pgboss.instance WHERE stopped_on IS NULL AND heartbeat_on > now() - interval '90 seconds'`（心跳 30 秒一次，90 秒是漏了三次）。正常停（`SIGTERM`）的进程会填上 `stopped_on`；被 `kill -9`、机器掉电这样崩掉的进程不会，它那一行的 `stopped_on` 一直是空的、`heartbeat_on` 停在崩的那一刻，所以只看 `stopped_on IS NULL` 会把它算成在跑（2026-12-08 实测：`kill -9` 之后 10 分钟还是空的）。`stopped_on IS NULL` 而心跳超过 90 秒的行就是崩掉的进程。告警（P2）：上面的查询一行都没有（没有活着的工作者）。看有没有失败：`SELECT name, state, count(*) FROM pgboss.job WHERE name LIKE 'zn-%' GROUP BY 1, 2`。告警（P2）：`zn-notify`、`zn-outbox`、`zn-maintain` 10 分钟没有一个 `completed`；任何队列出现 `failed`。日志里的 `job.failed` 行也可以直接告警。
- 升级 pg-boss（改 `package.json` 的版本、重跑 `npm install` 更新锁文件）要跑全部测试并有人审（负责人 2026-12-08 的决定）；部署时先 `npm run db:migrate`，它会把 pg-boss 的 schema 升级到新版本。

### 11.4 部署和发布（PostgreSQL 时）

1. 先迁移，再换版本：`docker compose --env-file deploy/.env run --rm --no-deps -e DATABASE_URL="$MIGRATOR_URL" -e PGBOSS_MIGRATE_URL="$APP_URL" app node tools/db-migrate.js`（`MIGRATOR_URL` 是迁移账号的连接串，从密钥管理取，不写进 `.env`；`APP_URL` 是 `app` 账号的，和 `.env` 里的 `DATABASE_URL` 一样）。应用的表用 `migrator` 迁移，pg-boss 的表用 `app` 迁移（pgboss 归 `app`，11.1）；不带 `PGBOSS_MIGRATE_URL` 时 pg-boss 的表跳过，由 `app` 的进程启动时迁移（升级 pg-boss 版本时要带上，先升级好再换版本）。迁移在一个事务里，失败整个回滚；建索引的那几号（004、007、008）从建索引到整个迁移事务提交，那张表只能读不能写（007 号：100 万用户的合成库上约 1.3 秒，但合成数据的 key 偏短；按正式样子的 key 每百万行 `rate_events` 约 1.1 到 1.3 秒，有旧进程一直在写时审查量到它最长等了 2.1 秒；这期间限流的 `hit` 等着，`lock_timeout` 是 10 秒；008 号约 0.01 秒，数字见 `docs/loadtest-2026-12.md` 第 4 节），表很大时要改成另写 `CREATE INDEX CONCURRENTLY` 的步骤。迁移只加不删：还在跑的旧版本看到库比自己新仍算就绪；要删的旧列、旧表等旧版本全换掉以后再写下一号迁移。
2. 再滚动换网页机（一台一台：摘下、`SIGTERM` 收尾、起新版本、`/api/ready` 200 再挂回去）和 worker（`SIGTERM` 时做完手上的那一轮再退出，`stop_grace_period` 35 秒）。
3. 回滚：换回上一版的镜像；库不用动（只加不删；全站助手限额回滚到按分钟累计以前的版本时的情况见第 2 节“限流”）。改了数据写法、旧代码读不了时，按 11.5 用发布前的时刻做时间点恢复，并说明这期间的写入会丢。

### 11.5 恢复和演练（计时，留一次重做）

两种演练都在**新实例**上做，不碰正式库；做完删掉新实例（不留最终快照）。记下每一步的时刻，算出 RPO（要恢复的时刻和实际能恢复到的时刻差多少）和 RTO（从开始恢复到 `/api/ready` 200 用了多久），写进这一节。

**同区时间点恢复（PITR）**

1. 记下要恢复到的时刻 T（日本时间和 UTC 都写），以及那一刻前后的一个可以核对的数（例如 `SELECT max(id) FROM audit`、`SELECT count(*) FROM users`）。
2. 在控制台或 IaC 里把正式库恢复到 T，新实例名 `zairyu-pitr-YYYYMMDD`：同一个 VPC 和子网、同一个参数组、同一个 KMS 密钥、不开公网。
3. 在运维机上起一个**不发信、不跑定时任务**的应用：`DATABASE_URL` 指向新实例，`MAIL_SENDER=outbox`、`JOBS_IN_WEB=0`、`REMINDERS_ENABLED=0`，不起 worker（恢复出来的库里有排着的邮件和任务，不能真的发出去）。先 `node tools/db-migrate.js`（应输出 `applied: []`），再 `curl /api/ready` 是 200，核对第 1 步记下的数。
4. 真的出事要切过去时：把正式的 `DATABASE_URL` 换成新实例、`db:migrate`、起网页机，确认没问题后再起 worker（这时排着的邮件会发出去）。看第 4 节“恢复的副作用”：T 之后删掉的账号会回来。
5. 演练结束删掉新实例（不留最终快照、不留自动备份）。

**大阪完整恢复**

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
