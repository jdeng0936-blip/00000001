# 第一次人工审代码：方案 H 第一阶段（2026-12-08）

范围：从 `1ae2f8e` 到本阶段最终提交（日语考试网页、第 0 阶段加固、存储层改异步、三路审查后的修改）。
看改动：`git diff 1ae2f8e -- zairyu-navi/<文件>`。合计 74 个文件，加 3,565 行、删 1,671 行；其中约 1,400 行只是加 `await`/`async`（测试里 `assert.throws` 改成 `assert.rejects` 也算）。
期限：12-16 前审完（`docs/tech-stack-options.md` 四之三）。

## 分工

按四之三的角色分。**带 ★ 的是“事务、并发、搬数据”类，要两个人各审一遍（E4 必审）**，每人每天 300 到 800 行；只加 `await` 的机械改动可以快速过。

### E1 数据层（约 1,000 行，★ 约 350 行）

| 文件 | 加/删 | 看什么 |
|---|---|---|
| ★ `src/store.js` | +355 / −26 | 文件头的规则（tx 回调必须同步；返回 Promise 就回滚并报错）；13 个原来在调用方开事务的地方改成的具名方法：`createChallengeWithMail`、`createSessionWithMail`、`submitApplication`、`issueInvoice`、`sendInvoiceStage`、`queueProviderNotice`（审查后加了在事务里重读 `pending_since`）、`queueReminderMail`、`recordExamResult`；`saveChat`、`recordAiUsage` 在同一个方法里确认账号还在；22 个新索引和老库补索引；`applyRetention`（新增咨询 2 年）；`inquiries.last_at` 的迁移和回填 |
| ★ `test/store-async.test.js` | +194 | 并发不交错（28 个并发请求）、事务里 await 被拒、源码扫描 |
| `test/phase0.test.js` | +400 | 索引覆盖（48 条语句的 EXPLAIN QUERY PLAN）、保存期限、费用上限 |
| `tools/sqlite-constructs.js` | +73 | 换 PostgreSQL 时要改的 SQLite 写法清单（`--write` 重写 store.js 头部） |
| `docs/TODO.md` 第 20 条 | — | 清单和还没解决的“先查再写”（换 PG 时第 ④ 步要加行锁） |

**2026-12-09 起 `src/store.js` 按业务拆开了**（只搬代码，见第二次审查的“拆分怎么核对”）。看这一阶段的改动仍用拆之前的版本：`git diff 1ae2f8e 876607d -- zairyu-navi/src/store.js`（+355 / −26，和上表一样；2026-12-10 改正：原来写的 `1ae2f8e fe98df4` 把第二阶段也算进去了，是 +495 / −129）。读现在的代码时，上面那些东西在：规则在 `src/store.js` 开头；`createChallengeWithMail` 在 `src/store/sqlite/email.js`，`createSessionWithMail` 在 `users.js`，`submitApplication`、`queueProviderNotice` 在 `providers.js`，`issueInvoice`、`sendInvoiceStage` 在 `billing.js`，`queueReminderMail` 在 `mail.js`，`recordExamResult` 在 `exams.js`，`saveChat`、`recordAiUsage` 在 `chat.js`，`applyRetention` 在 `maintenance.js`，索引、补列和 `last_at` 回填在 `schema.js`；源码扫描和 SQLite 写法清单现在扫 `src/store.js` 加 `src/store/sqlite/` 下的每个文件。

### E2 基础设施（约 250 行）

| 文件 | 加/删 | 看什么 |
|---|---|---|
| `src/jobs.js` | +50 | `JOBS_IN_WEB=0` 时网页进程不跑定时任务，`npm run jobs` 跑一轮 |
| `tools/backup.js` | +30 / −14 | 超过 14 天的备份不管份数都删；`--prune` 单独清理 |
| `compose.yaml`、`deploy/journald-zairyu.conf` | +21 / −5 | 请求日志改走 journald，最长保留 90 天（**要在主机上装好才算数**，没有 Docker 守护进程，这里只验证了配置） |
| `docs/ops.md`、`deploy/env.example`、`README.md` | — | cron 写法、环境变量、保存期限一节 |
| `test/ops.test.js` | +61 / −13 | 备份按天数清理的测试 |

### E3 产品和日语考试（约 650 行）

| 文件 | 加/删 | 看什么 |
|---|---|---|
| `web/exams.js` | +181 | 日语考试页面；默认场次选下一次未过的；已过的标“（已过）”；没日期的计划提示“提醒里不会出现”；保存后焦点；示例句只放在占位文字里 |
| `web/index.js`、`web/index.html`、`web/start.js` | +28 / −8 | 入口链接、`askExample` |
| `src/engine.js`、`src/compare.js`、`web/compare.*` | +19 / −5 | “已经按 N2 合格算进去了”的说法；排序时说明哪项优先没法比大小；来源链接分行 |
| `web/privacy.html` | +9 / −7 | 第 2、6、8 条的保存期限和删除说法（**律师要确认**） |
| `e2e/browser.js` | +127 | 日语考试一步、AI 花费一步 |
| `src/exams.js`、`test/web-pages.test.js`、`test/exams.test.js`、`test/compare.test.js` | — | |

### E4 审查负责人（★ 约 550 行，其余是机械改动）

| 文件 | 加/删 | 看什么 |
|---|---|---|
| ★ `src/server.js` | +351 / −311 | 约 300 行只是加 `await`；重点看：每个账号同时只答一句（先占位再查限流和花费）、聊天和花费不再在调用方先查账号、`app.ready`（老服务商迁移）、四处清理移出请求 |
| ★ `src/aicost.js` + `src/assistant.js` | +82 / +108 −82 | 按金额的上限（300 / 6000 / 1 美元，负责人已定）、到 429 时不调模型也不扣次数、提示缓存的两个断点、用量只记数不记内容 |
| ★ `src/billing.js`、`src/notifier.js`、`src/scheduler.js` | +71 / −107 | 改用 store 的具名方法后，重复跑会不会重复发信 |
| 其余 `src/*`、`eval/*`、`test/*` 里的 ±相等的文件 | 约 1,000 行 | 只加 `await`，抽查即可 |
| ★ E1 的 `src/store.js`、`test/store-async.test.js` | — | 第二遍 |

## 已知还没做的（不用在审查里报）

- store-pg（PostgreSQL 实现）是下一步；多台机器下的“先查再写”（限流计数、验证码次数、`claimNext`）要到第 ④ 步加行锁，清单在 TODO 第 20 条。
- 没有 API key，提示缓存的命中率和省下的钱没测；只跑了 `eval:dry`。
- 考试的费用和日期没对照官网核实，全部标“待核实”。
- 压测只是 4 核机器上 10 秒的短跑，改异步前后每秒请求数和 p95 在误差内。

---

# 第二次人工审代码：方案 H 第二阶段 PostgreSQL（2026-12-08）

范围：`b3717d9` 到本阶段最终提交。看改动：`git diff b3717d9 -- zairyu-navi .github`。合计 64 个文件，加 6,112 行、删 372 行；其中约 2,000 行是新测试，291 行是 `package-lock.json`。
状态：本机 SQLite 和 PostgreSQL 两种库、日本时间和世界标准时间都全绿；GitHub Actions 9 个任务全部通过（提交 `9dbc223`）。**还没有人审过。**

## 分工（★ = 事务、并发、搬数据，两个人各审一遍，E4 必审）

### E1 数据层（★ 约 3,400 行：入口 583 行两人都读，11 个 ★ 块两种存储并排共 2,671 行，迁移 154 行）

2026-12-09 按业务拆开了（负责人 12-09 决定“两件都先做”的第一件；只搬代码，见下面“拆分怎么核对”）。两种存储同样的 12 块、同样的文件名：`src/store/sqlite/<块>.js` 和 `src/store/pg/<块>.js` 左右并排看，方法的先后也一样。PG 那边每块文件开头写着这一块每处“先查再写”用的办法（编号 ①–⑤ 在 `src/store-pg.js` 开头），代码旁边另有注释。

| 文件 | 行数（SQLite / PG） | 看什么 |
|---|---|---|
| ★ 入口 `src/store.js` / `src/store-pg.js` | 212 / 371 | **两人都先读。** SQLite：接口和事务的规则（tx 回调必须同步、有名字的方法、按账号写之前 `mustUser`）、打开库、`tx`、`readiness`、选存储 `createStore`。PG：连接池设置、TLS 强制（`tlsProblem`）、密码不进日志和报错（`secretsOf`、`redactText`、`clean`）、`runTx`（40001/40P01 最多 3 次）、借出去的连接听 error、打开时迁移和失败后再试、`readiness`、五种办法的编号、`ops` 里各块共用的小工具（`_q`、`_lock`、`_mustUser`…）和拼装（同名方法报错） |
| `schema` | 173 / 22 | SQLite 的建表、老库补列补索引、`inquiries.last_at` 回填（原来就在 store.js 里）；PG 的表名清单、测试用的按表查 |
| ★ `users` | 152 / 150 | `deleteUser`（先锁账号、再锁这个账号的咨询、逐表删；外键兜底）、`createSession`（`FOR NO KEY UPDATE`）、`createSessionWithMail`（`FOR SHARE` 再查邮箱）、`saveUser` 的版本号和 doneLog |
| ★ `email` | 149 / 125 | `bindEmail`（按邮箱的 advisory lock）、`verifyChallenge`（次数和用掉都是条件 UPDATE）、`createProof`/`createChallenge` 先锁账号、`createChallengeWithMail` |
| ★ `maintenance` | 110 / 103 | `hit`（按 key 排好序加锁再数再记）、`applyRetention`（分批、`SKIP LOCKED`）、`purgeExpired` |
| ★ `mail` | 175 / 155 | `claimNext`（`FOR UPDATE SKIP LOCKED`）、`markFailed` 只改还在排队的、`queueReminderMail`（`FOR SHARE` + `claimReminder`）；压测后新加的 `remindablePage`、`reminderStates`（不是搬来的，见“压测后的改动”） |
| ★ `chat` | 89 / 86 | 租约 `claimChat`（`ON CONFLICT … WHERE 已过期`）、`admitChat`（全站一把锁算预留）、`saveChat`/`recordAiUsage` 确认账号还在 |
| ★ `plan` | 89 / 94 | 事件和缴费记录的条数上限（按“账号 + 表”加锁）、`logDone`、`redateDone` |
| ★ `exams` | 65 / 84 | 计划和成绩的条数上限、`recordExamResult` 一个事务 |
| ★ `inquiries` | 75 / 77 | `addInquiries`（按账号加锁查重复和三家上限）、`addReply` 先条件 UPDATE 再写回复、`viewed` 只从 `sent` 改 |
| ★ `forms` | 119 / 121 | `saveFormReview`（锁咨询 + `ON CONFLICT … WHERE confirmed_at IS NULL`）、确认和取消确认先锁咨询、草稿的版本号和份数上限 |
| ★ `providers` | 228 / 200 | `submitApplication` 和 `approveApplication`（同一把邮箱锁）、`decideApplication`（`FOR UPDATE`，只能从 pending 改）、`queueProviderNotice`（重读 `pending_since`） |
| ★ `billing` | 117 / 108 | `createInvoice`、`issueInvoice`、`sendInvoiceStage`（同一个事务里先占档再排信）、`migrateLegacyProviders` |
| ★ `src/pg/001_init.sql`、`002_chat_leases.sql`、`003_inquiry_children_fk.sql`、`src/pg/migrate.js` | +154 | 表、索引和 SQLite 一一对应；外键 `ON DELETE CASCADE`；迁移用咨询锁只跑一次、改过的迁移文件被拒绝 |
| `src/store-common.js` | 158 | 两边共用的常量、日期算法和“一行 → 返回值” |
| `test/store-parity.test.js`、`test/store-scenario.js` | +484 | 281 步同样的操作在两种库上结果逐条相同 |
| `test/store-async.test.js`、`tools/sqlite-constructs.js` | — | 扫源码的检查（tx 回调里没有 await、store 以外不开事务、调用都 await）和 SQLite 写法清单现在扫 `src/store.js` 加 `src/store/sqlite/` 下的每个文件，新加的块自动算进来；两边的块文件名对不上也报 |

行数是整个文件（拆开以后每个文件都是新的，PG 那边本来就是这一阶段新写的）。SQLite 版这一阶段的改动看拆之前的版本：`git diff b3717d9 fe98df4 -- zairyu-navi/src/store.js`（+192 / −155；连同 `src/store-common.js` 是 +350 / −155）。行数是 2026-12-10 审查修改之后 `wc -l` 的结果。

#### ★ 块两个人怎么同时审（E1、E4 各看一遍）

| 步骤 | E1 | E4 |
|---|---|---|
| 0（两人都看） | 入口 `src/store.js`、`src/store-pg.js`（583 行） | 同左 |
| 第一轮 | `users`、`email`、`maintenance`、`mail`、`chat`（SQLite + PG 共 1,294 行） | `plan`、`exams`、`inquiries`、`forms`、`providers`、`billing`（共 1,377 行） |
| 第二轮 | 换过来：E4 第一轮的六块 | 换过来：E1 第一轮的五块 |
| 其余 | `schema`（195 行，不带 ★，看一遍）、迁移文件 | `test/pg-concurrency.test.js`（见 E3 / E4） |

按每人每天 300 到 800 行，每一轮约 2 到 4 天；两轮完了每个 ★ 块都有两个人看过。第一轮看完先把问题记下，第二轮的人带着第一轮的记录看，不重复报。

#### 拆分怎么核对（只搬代码）

- **注意：拆分和压测后的改动在同一份工作树里**（两件是同一天做的，压测在拆好的文件上改），检查点提交会把两者混在一起，没有“只拆分”的提交。所以按下面的办法核对时，除了搬动还会看到压测后的改动，下面逐项列出；这些不是搬来的，按“压测后的改动”一节审。
- 方法：拆之前 SQLite 179 个、PG 181 个（PG 多的两项是 `_q`、`_useProof` 等内部小工具的两行）。拆开以后 SQLite 181 个、PG 183 个：多的就是压测后两边 `mail` 块新加的 `remindablePage`、`reminderStates`。其余 179 / 181 个名字和拆之前一样，每个方法的原文（不算前面的注释）和拆之前（`fe98df4`）逐行相同，PG 那边整体少缩进两格。SQL、事务的范围、加锁的先后都没动。
- 拆分本身改了的只有：7 句搬家后指错地方的注释（如“见文件开头第 4 条”改成“见 src/store.js 开头第 4 条”）、入口文件里不再用到的 import、原来 `src/store-pg.js` 开头逐处的清单分到了各块的文件开头。对外的方法名集合除了上面两个新方法不变（顺序变了，没有代码依赖顺序）。
- 看搬动：`git diff fe98df4 <检查点提交> --color-moved=zebra --color-moved-ws=allow-indentation-change -- zairyu-navi/src/store.js zairyu-navi/src/store-pg.js zairyu-navi/src/store`。2026-12-10 在一个临时仓库里按这个范围比（旧的两个文件对现在的入口文件加 `src/store/`）：删掉的 2,522 行里 2,473 行显示为“搬走”；没显示为搬走的 49 行是旧的文件头清单（SQLite 写法的行号、PG 逐处加锁的清单）、import、上面那 7 句注释、`lateSql` 前面那句注释（压测后加了两行说明）。新加的 2,964 行里没显示为搬来的 491 行是：每块文件开头的说明和 `require`/`module.exports`/取共用东西的几行、入口文件拼装各块的几行、重新生成的 SQLite 写法清单，以及**不是搬来的**这几处：两边 `mail` 块的 `remindablePage`、`reminderStates`（压测后，约 45 行）、`schema.js` 的 `lateSql` 最后两个部分索引和说明（压测后）、`LATE_NAMES` 一行（审查后，备份核对用）。
- 测试：两种存储、两个时区的全部测试和端到端都通过（数字见 `docs/TODO.md` 第 21 条）。

### E2 基础设施（约 900 行）

| 文件 | 行数 | 看什么 |
|---|---|---|
| ★ `src/queue.js`、`src/jobs.js` | +292 / −11 | pg-boss：多台机器每次只跑一遍、失败重试、任务里只放编号不放邮箱和内容；两个数据库账号（`migrator`、`app`）和 `pgboss` schema 的归属 |
| ★ `tools/migrate-sqlite-to-pg.js` | +197 | 目标库非空就拒绝、逐表校验行数和校验和、不往 64MB 的 tmpfs 里复制 |
| `.github/workflows/zairyu-navi.yml` | +170 | 权限只读、第三方 action 固定到提交号（来源和发布日期请人工核对）、令牌不留在工作目录、`npm ci --ignore-scripts` |
| `Dockerfile`、`compose.yaml`、`deploy/env.example`、`tools/pg-dev.js`、`tools/db-migrate.js` | — | `npm ci --omit=dev`；CA 证书挂载；不加 `sslmode` 不让连（强制 TLS）。**没有 Docker 守护进程，镜像没真正构建过** |
| `docs/ops.md` 第 11 节 | +101 | 托管 PostgreSQL 的设置：时间点恢复和大阪副本 14 天、`verify-full`、连接池大小、恢复演练 |

### E3 / E4

| 文件 | 行数 | 看什么 |
|---|---|---|
| ★ `src/server.js`、`src/aicost.js` | +117 / −45 | 跨机器的“一个账号同时只答一句”（`chat_leases` 租约，崩了到期自动放）；AI 花费每次先预留 `AI_RESERVE_USD`（默认 0.5 美元），全站超出上限最多是“正在答的句数 × 预留额”；请求里带 U+0000 字符一律 400 |
| ★ `test/pg-concurrency.test.js`、`test/pg-jobs.test.js` | +911 | 两个网页服务加一个任务进程同库对压；名额、聊天位、发信这几项演示过“改坏就报错” |

## 已知还没做的（不用在审查里报）

- 云上的部分都还没做：托管 PostgreSQL、真实 CA 的 `verify-full`、多可用区切换后重连、时间点恢复和大阪恢复演练。要等负责人开云账号。
- 本机的压测（合成 100 万用户）2026-12-09 做了，见 `docs/loadtest-2026-12.md`；云上按真实规格重跑要等云账号。压测后改的代码见下面“压测后的改动”。
- 删掉的数据在 PostgreSQL 上要等 VACUUM 才真正从磁盘上清掉，要不要定期 VACUUM 或按列加密，待定。
- 发信的防重复（Idempotency-Key、固定 Message-ID）要看选的邮件服务商支不支持。

## 压测后的改动（2026-12-09，还没有人审；`docs/loadtest-2026-12.md` 第 4 节）

按数字修的 4 处，每处有修之前会失败的测试。★ 的按上面的规矩两人审。

| 文件 | 看什么 |
|---|---|
| ★ `src/store/sqlite/mail.js`、`src/store/pg/mail.js` | 新的 `remindablePage`（按账号编号翻页）、`reminderStates`（一批账号每张表一条语句；排序要和逐个读的 `listEvents` 等完全一样，SQLite 用 rowid、PG 用 seq 收尾）。只读，不先查再写 |
| ★ `src/scheduler.js`、`src/state.js` | 提醒按页处理：一页读不出来时退回逐个读；一个账号出错不影响别的；排信 4 个同时排（每个仍是 `queueReminderMail` 的一个事务，去重照旧在 `reminder_sends`）。`state.engineStates` 和 `engineState` 用同一个 `stateOf` |
| ★ `src/engine.js` 开头 | 处理过的节点和考试资料每个进程只算一次、冻结后共用。要看的是：有没有哪里改引擎给出去的 `NODES`、考试资料（冻结后在非严格模式下改了也不报错，只是改不动）；`test/engine-cache.test.js` 比对了 31 个接口 |
| `src/pg/004_outbox_purge_idx.sql`、`src/store/sqlite/schema.js` 的 `lateSql` 最后 | 两个部分索引，两种存储同名、同样的条件；迁移在一个事务里建（上线前表是空的；上线以后再加索引要另写 `CONCURRENTLY`） |
| `src/pg/005_rate_events_vacuum.sql` | `rate_events` 的 autovacuum 存储参数 |
| `tools/gen-dataset.js`、`tools/pg-scale.js`、`tools/hot-queries.js`、`tools/loadtest.js` | 压测工具；`tools/hot-queries.js` 是从 `test/phase0.test.js` 原样挪出来的热点语句清单（两种写法一一对应） |

### 2026-12-10 审查后的修改（每处先复现、补了修之前会失败的测试）

| 文件 | 看什么 |
|---|---|
| `tools/backup.js` 的 `checkFile`、`src/store/sqlite/schema.js` 的 `LATE_NAMES` | 升级前做的备份核对不过（缺压测后加的两个部分索引）：现在只要求建表语句 `schemaSql` 里的表和索引都在，`lateSql` 里的（旧库打开时才补的）可以没有，由恢复演练补上后按完整清单做就绪检查。以后新加的表和索引放在 `lateSql` 最后。测试 `test/ops.test.js`“升级前做的备份照样核对得过” |
| `test/store-async.test.js` 最后一条、`tools/sqlite-constructs.js` | SQLite 写法清单的核对：原来只查扫出来的位置是清单文字的子串（`billing.js:20` 写成 `billing.js:207` 也能过），现在按种类取出清单里写的位置和现扫的逐条比，`docs/TODO.md` 第 20 条也一样，整段文字要和工具生成的一样 |
| `src/scheduler.js`（和 `src/server.js` 的一行日志） | 一页读不出来退回逐个读时不再悄无声息：返回值多 `fallbackPages`（只在出了时才有），一轮写一行错误日志。测试 `test/remind-batch.test.js` 最后一条 |
| `docs/loadtest-2026-12.md` | 结论加了限定：库整个在内存里、只碰 2 万个账号；合成数据时间和归属对不上的地方；修 ① 的 `reminders()` 数字没重现，换成重量的；修 ④ 的 3.3 毫秒是刚 VACUUM 完的 |


### 2026-12-10 全站助手限流改成按分钟累计（负责人同意“滚动 24 小时按分钟取整”，还没有人审；`docs/loadtest-2026-12.md` 第 4 节“报告以后修的”）

| 文件 | 行数 | 看什么 |
|---|---|---|
| ★ `src/store/sqlite/maintenance.js`、`src/store/pg/maintenance.js` 的 `hit`、`peek`、`purgeExpired` | +14 −6 / +14 −5 | 规则带 `perMinute` 的记在 `rate_minutes`（`INSERT … ON CONFLICT DO UPDATE SET n=n+1`，PG 上仍在按 key 排好序的 advisory lock 里），别的照旧一次一行、SQL 没改；同一次 hit 有一条满了两张表都不记；同一个 key 两种规则都有时两边各记；清理删整分钟都过了 24 小时的行 |
| ★ `src/store-common.js` 的 `minuteOf`、`rateFromMinute`、`rateWaitOf` | +14 −1 | 窗口的边界（分钟号 `>= floor((现在 - windowMs) / 60000)`，往严的方向偏最多 1 分钟）和 `retry-after`（最早那一分钟整个离开窗口的时刻）；两种存储同一个函数 |
| ★ `src/pg/006_rate_minutes.sql`、`src/store/sqlite/schema.js` 的 `lateSql` 和升级时抄旧行 | +17 / +23 −1 | 新表（两边同名、同样的先后）；升级时旧的 `chat-all` 行按分钟合计抄过来、原来的行留着（PG 迁移只跑一次；SQLite 只在第一次补表时、和建表同一个事务，平时只看一眼 `sqlite_master` 不开写事务）：滚动发布时还在跑的旧进程、回滚回去的旧镜像数到的不变；分钟号的向下取整两边同一个式子 |
| `src/store.js`、`src/store-pg.js` 的 `dropRate`，`src/store/*/email.js` 的 `emailFootprint` | +15 −9（含重新生成的 SQLite 写法清单）/ +5 −1 / 各 ±1 | 删号、换邮箱时两张表都按哈希删（chat-all 的 key 是 `hash('all')`，不会删到；机制是通用的）；测试用的 `rate` 计数两张表的行数相加 |
| `src/server.js` | +5 −2 | 只有 `chat-all` 这一条加 `perMinute: true`，和注释 |
| `tools/hot-queries.js`、`tools/pg-scale.js` | +7 −2 / ±1 | 数的那一句进 `HOT`（索引测试查），记一次和清理那两句进 `JOBS`（`rate_minutes` 不另建 `minute` 的索引，按小表扫） |
| `test/rate-minutes.test.js`（新）、`test/phase0.test.js`、`test/security-audit.test.js`、`test/store-scenario.js`、`test/migrate-sqlite-to-pg.test.js` | +236 / +32 / +8 −1 / +10 / +2 −1 | 计数和上限、分钟边界（注入的时钟）、`retry-after` 等到点正好放行、不带 `perMinute` 的不变、清理、删号、两种存储逐步比对、SQLite 打开旧库和 PG 006 号迁移只抄不删、不重复算、旧代码数的那一句结果不变；数的那一句走 `rate_minutes` 的主键（PG 另查主键的列是 `(bucket, minute)` 这个先后）；HTTP 上 429 的 `retry-after` 是 86460；搬库工具搬 `rate_minutes` |

审查后改的（2026-12-10）：

- 原来升级时把旧的 `chat-all` 行“搬过去、删掉原来的”：006 号迁移跑完以后，滚动发布时还在跑的旧进程、回滚回去的旧镜像在 `rate_events` 里数到 0 行，又能放过一整个 `CHAT_DAILY_MAX`（审查用上一版的代码在临时库上复现：上限 3，旧进程满了以后跑 006，旧进程又放过 3 句）。改成只抄不删（迁移只加不删）；SQLite 只在第一次补上 `rate_minutes` 时抄（和建表同一个事务，几个进程同时打开旧库也只抄一次）。`test/rate-minutes.test.js` 的两条升级测试用旧代码数的那一句核对升级前后一样，改之前两条都不过。
- `test/phase0.test.js` 在 PG 上原来只查索引名和条件里有这两列，主键写成 `(minute, bucket)` 也能过；改成整个条件按先后比，另从 `pg_index` 查主键的列是 `bucket`、`minute`（在副本上把主键改反，改之前的测试 15 条全过，改之后这一条不过；两个检查单独留一个也都不过）。

### 2026-12-11 压测报告里没修的三处（负责人选的，还没有人审；`docs/loadtest-2026-12.md` 第 4 节“报告以后修的”，数字和量法在那里）

| 文件 | 行数 | 看什么 |
|---|---|---|
| ★ `src/store-common.js` 的 `rateKeyOf`、`assertRateKey`、`rateHashExprs`、`rateHashWhere` | +25 | key 的样子（前缀不含冒号，1 到 2 个 64 位哈希）和“按第一个、第二个哈希的表达式找”与原来 `LIKE '%:哈希%'` 删同样的行的理由；`src/server.js` 里一个 key 最多两个值（来源地址 + 邮箱、账号 + 邮箱、账号 + 服务商），多了 `rateKey` 直接报错，`hit` 不记别的样子的 key |
| ★ `src/store.js`、`src/store-pg.js` 的 `dropRate`，`src/store/*/email.js` 的 `emailFootprint`，`src/store/*/maintenance.js` 的 `rateKey`、`hit` 开头 | 各几行 | 两种存储的式子只差找冒号的函数（`instr`、`strpos`），要和建索引的式子一模一样（规划器才认）；删号的事务里两张表各一句 |
| ★ `src/pg/007_rate_hash_idx.sql`、`src/store/sqlite/schema.js` 的 `lateSql` 最后 | +14 / +16 | 四个表达式索引和 `invoices_provider`（008 号），两边同名、同样的先后；SQLite 旧库打开时补上，旧版本写的行不用补数据。迁移在一个事务里建索引，建的时候那张表不能写（007 号在 100 万用户的库上约 1.2 到 1.3 秒） |
| `src/pg/008_invoices_provider_idx.sql` | +6 | 展示费按服务商取账单 |
| ★ `src/store-common.js` 的 `RETENTION_TABLES`、`RETENTION_PICKS`、`retentionCuts`、`lastKeyOf`，`src/store/*/maintenance.js` 的 `applyRetention` 和 `retentionSql` | +35 / 约 ±50 各 | 每批一条语句：按（时间列, 主键）删过期的前 batch 行，下一批从上一批删掉的最大的那一行往后（`时间列 >= 它的时间 AND (列…) > (它)`；时间列是日期的两张表审查后改成只按日期，见下面）；`lastKeyOf` 按字节比文字（和 `COLLATE "C"`、SQLite 的 BINARY 一样）；咨询和对话的几轮在 PG 上仍是一批一个事务、`FOR UPDATE SKIP LOCKED`，下一批的位置在事务外面记（事务重做时不会用重做之前的位置）；截止和条件两边同一份；返回值的形状、批数和批的大小不变 |
| `tools/hot-queries.js`、`tools/pg-scale.js` | +33 −14 / +17 −4 | `dropRate` 两句、展示费三句进 `HOT`；保存期限每张表第一批和后面的批由两边的 `retentionSql` 拼出来（和实际发出去的一字不差）；pg-scale 在库里取“上一批的最后一行”做参数；旧的 `LIKE` 留在 `JOBS` 里对比 |
| `test/rate-hash.test.js`（新）、`test/retention-order.test.js`（新）、`test/phase0.test.js` | +147 / +90 / +51 | 和原来的 LIKE 删同样的行（两个位置、两张表）、key 的检查、SQLite 旧库和 PG 迁移到 006 号的库升级后照样删得掉；积压时按（时间, 主键）删最早的、两种存储一样、下一轮接着删；灌了数据、不关整表扫描时规划器选新索引 |
| `test/ops.test.js`、`test/rate-minutes.test.js` | ±1 / ±2 | 旧备份那条删 `lateSql` 的表和索引改成 `IF EXISTS`（表上的索引随表一起没了）；PG 升级那条只迁移到 006 号（后面多了两号） |

要特别看的：保存期限这一处在本机没有量出整轮变快（自动提交的批本来就不越删越慢，死行会被下一次索引扫描标掉），改的是“另有快照开着时后面的批要回表看前面删的行”这一点（`EXPLAIN (ANALYZE, BUFFERS)` 的页数），和积压时两种存储删同样的行。审的时候看这个取舍值不值（代码多了约 30 行，每批的语句多了一个行比较和排序）。

审查后（同一天）改的四处：

| 文件 | 行数 | 看什么 |
|---|---|---|
| ★ `src/store-common.js` 的 `RETENTION_TABLES`（`reminderSends`、`aiUserSpend` 两行和上面的说明），`src/store/*/maintenance.js` 的 `afterSql`、SQLite 的 `afterArgs` | 约 +10 / 各 +3 | 提醒记录（到期日）和每人每天的助手花费（日期）原来也按（日期, 主键）排：只有单列索引 `reminder_due`、`ai_user_spend_day`，每批要把同一天的行全读出来排（PG 的 Incremental Sort、SQLite 的临时 B 树），同一天 10 万行时一轮慢 5 到 10 倍。现在只按日期排、下一批从上一批最后的那一天接着删（`日期 >= 那一天`，没有行比较），顺着单列索引读一批就停；同一天的行一轮删不完时删哪几行两边可以不一样（数一样）。另一种改法（加和排序一样的两个索引）量过，仍比原来慢 1.5 到 2.6 倍、还多两个索引，没用；数字在报告第 4 节 |
| `test/phase0.test.js` 两条（新）、`test/retention-order.test.js` | 约 +85 / ±5 | 灌一组同一天过期的 3,000 行、不关整表扫描：两张表第一批和接着的一批都不排序、顺着日期的索引读，PG 上索引里只读一批的行（用审查前的代码两边都不过）；`pg-scale explain` 过期的不到一批时那几句标“无积压”（用审查前的 `tools/pg-scale.js` 不过）；提醒记录的期望改成“先删早的那天，同一天里删几条” |
| `tools/pg-scale.js` 的 `explain` | 约 +8 | 保存期限“接着上一批”的几句：库里没有第 500 行（过期的不到一批）时不拿空参数（`时间列 >= NULL`，什么都不找）去跑，表里标“无积压”；导出 `explain` 给测试用 |
| `src/pg/007_rate_hash_idx.sql` 的注释、`docs/loadtest-2026-12.md` 第 4 节、`docs/ops.md` 11.4 | 几行 | 007 号建索引的用时、索引大小、写一行多花的时间原来是在合成数据的 key（一个值、32 位 md5）上量的，偏小；补了正式样子的 key（sha256、三成两个哈希）的数字，`hit` 等的是整个迁移事务（还没做的几号一起提交） |

## 2026-12-12 AWS 的部署（`deploy/aws`，E2 主审；还没有人审，**没有在 AWS 上 apply 过**）

方案 B：账号开好以前先把 AWS 的部署写成 Terraform，账号开好当天照 `docs/ops.md` 第 12 节建。约 3,300 行 Terraform、离线测试和脚本，约 770 行应用代码和测试。★ 的几处和隐私政策、数据安全直接相关，E4 也看一遍。

| 文件 | 行数 | 看什么 |
|---|---|---|
| ★ `deploy/aws/modules/zairyu/rds.tf`、`kms.tf` | 189 / 87 | 备份 14 天、复制到大阪 14 天（用大阪的副本密钥）、`skip_final_snapshot`、`delete_automated_backups`、不建任何快照；存储、Performance Insights、主账号密钥都用多区域密钥；参数组（`rds.force_ssl`、`log_parameter_max_length=0`：原来 11.1 说日志里没有参数值是错的）；导出日志的日志组先自己建（60 天）；`restore_to_point_in_time` 给大阪演练用 |
| ★ `deploy/aws/modules/zairyu/main.tf` 的 `guards`、`variables.tf` 的校验 | 90 / 406 | 正式环境的硬要求（多可用区、删除保护、14 天、复制、证书、`append`、不开假模型）是不是都挡住了；有没有漏掉能绕过的组合（`tests/guards.tftest.hcl` 的 15 条） |
| ★ `deploy/aws/modules/zairyu/secrets.tf`、`iam.tf`、`deploy/aws/secret.sh` | 36 / 123 / 64 | 状态文件里没有密钥的值；每种任务的执行角色只能读自己的密钥；`secret.sh` 不把值放在命令行参数里；任务没有 AWS 的角色；GitHub OIDC 角色只能往一个仓库推、只认 main |
| ★ `deploy/aws/modules/zairyu/alb.tf`、`network.tf` | 152 / 240 | `X-Forwarded-For` 的 `append`、不带端口、只有 ALB 能连 web（应用取最后一段，伪造不了，`test/deploy-aws-app.test.js`）；80 只跳 443；空闲 150 秒、摘下后等 100 秒；任务出网只开 443；数据库子网没有出网的路由 |
| `deploy/aws/modules/zairyu/ecs.tf` | 311 | 容器加固和 `compose.yaml` 对得上（uid 1000、只读根目录、`/tmp` 临时卷、去掉 capabilities、init、`stopTimeout`）；web 和 worker 的环境变量、密钥；一次性任务（建账号、迁移、压测工具）用的账号对不对；日志 60 天、KMS |
| `deploy/aws/modules/zairyu/alarms.tf` | 234 | P1、P2 分得对不对；阈值；日志里的固定说法（“助手全站限额已用完”等）和应用写的一字不差；没做到的几项写在文件开头和 12.7 |
| `deploy/aws/envs/*`、`bootstrap/` | 约 650 | 三个环境的取值（正式、压测、大阪演练）；状态桶（KMS、版本、只收 HTTPS）；锁文件 |
| `deploy/aws/run-task.sh`、`build-image.sh`、`loadtest.sh`、`fetch-rds-ca.sh` | 96 / 45 / 137 / 38 | 第 7 节的压测步骤走全了没有；`teardown` 删干净；构建前核对 CA；工作区不干净不构建 |
| ★ `tools/db-bootstrap.js`、`test/db-bootstrap.test.js` | 172 / 205 | 建账号、建库、pgboss 归 app、默认权限；SCRAM 校验值（测试按 pg 的客户端握手核过）；重跑只改密码；临时给管理员的权限收回；不是超级用户的管理员（像 RDS 的主账号）能跑 |
| `src/server.js`（`opsConfig`、`PROXY_REQUEST_ID`、`KEEPALIVE_TIMEOUT_MS`、启动时的假模型）、`src/fake-llm.js`、`tools/loadtest.js` | +27 / 38 / ±4 | 默认值和以前一样（Caddy 的部署不变）；假模型只有 `DEPLOY_ENV=loadtest`、没有真 key、只进发件箱时能开，正式环境开了不启动 |
| `test/deploy-aws.test.js`、`test/deploy-aws-app.test.js` | 288 / 178 | 按文字守住的设置够不够（改一个数会不会红：审查时可以自己改几处试） |
| `Dockerfile`、`.dockerignore`、`.github/workflows/zairyu-navi-image.yml` | +15 / +9 / 64 | 默认的构建目标仍是正式用的（最后一段 `FROM app`）；RDS 根证书包进镜像；工作流只能手动触发、权限最小、只用固定提交号的 checkout |

2026-12-12 第一轮审查（17 条）后改的，复审时看这些：
- 压测工具（`explain`、`jobs`、`run`、`cold`）原来用 RDS 主账号连库，主账号读不了归 `migrator` 的表，第二步就会失败（本机按同样的账号模型复现过）：改成任务定义的 `DATABASE_URL` 就是 `migrator` 的，不再给主账号的密码；压测环境建账号时另给 `migrator` `pg_monitor` 和清 `pg_stat_statements` 的权限（`tools/db-bootstrap.js` 第 6 步，只在 `DEPLOY_ENV=loadtest`），给不了只记下来；`loadtest.js` 清不了统计时不再退出。
- `loadtest.sh`：`up` 只建环境、填密钥（已有的不动，能重跑），推镜像以后 `prepare` 才建账号和迁移（原来 `up` 一口气跑完，镜像还不存在）；`teardown` 先停还在跑的一次性任务，`run-task.sh` 被中断时停掉自己起的任务；`run` 默认 4 个网页任务、3 个发压线程（`loadtest.js` 新加 `GEN_THREADS`），`collect` 加 web、worker、发压任务的 CPU。
- 数据库日志：`log_error_verbosity=terse`（违反约束时 `DETAIL` 里有邮箱，本机试过）；增强监控的 `RDSOSMetrics` 日志组自己建（加密、14 天，只在正式环境）；不进收费的延长支持；突发型的库有 CPU 积分另收费的告警（单独的资源：写进 `merge()` 的 `for_each` checkov 会整张表都不查）。
- `app_env` 不收 `NODE_*`、`PGSSLMODE` 一类、`OPENSSL_*`、`SSL_CERT_*`；应用在 `NODE_TLS_REJECT_UNAUTHORIZED=0` 时也不启动。密钥策略和告警主题去掉了没在用的 `budgets`、`events.amazonaws.com`。
- 文档：费用表按默认部署（web 2、NAT 2）重算，加公网 IPv4 的费用、1b 改成“1 万用户或第一个季节高峰前”并加“每秒 2,000 次”一列（约 400 / 680 / 1,100）；12.2 的 `cd ../..`、第一天的检查改用 GET（HEAD 是 404）、第一次联网 init 后提交锁文件（`build-image.sh` 只放过锁文件的改动）；`no-new-privileges` 从待核实改成已确认。

要特别看的：费用表（`docs/ops.md` 12.8）的单价没有核对过；12.9 列的“没有验证的”几项要在第一次 apply 时逐项确认；`deregistration_delay` 100 秒让每次发版多约 2 分钟，换来发版时正在答的助手答得完，这个取舍要不要。

## 2026-12-14 三处监控的缺口（`deploy/aws`、`src/queue.js`，E2 主审；**没有在 AWS 上 apply 过**）

`docs/ops.md` 12.7 的“告警”原来列为没做到的三样（TODO 第 24 条“外部拨测和 PITR 落后的告警另选办法”）：外部拨测、PITR 落后 15 分钟、worker 活着但卡住。选型和理由在 12.7，每条告警先看哪里在 12.10，费用在 12.8（每月约 6 美元）。★ 的几处和数据安全、“数据都在日本”直接相关。

| 文件 | 行数 | 看什么 |
|---|---|---|
| ★ `deploy/aws/modules/zairyu/probe.tf` | 约 230 | 拨测放在大阪（`aws.backup`），不在 VPC 里；告警只能发同区域的 SNS，所以大阪另有一个 P1 主题（副本密钥加密，订阅 P1 的邮箱）；`treat_missing_data = breaching`（拨测自己挂了也叫）、web 个数是 0 时不发通知；没选 Route 53 健康检查（告警、主题、订阅邮箱都得放 `us-east-1`）和 Synthetics（每月约 52 美元以上加 S3）这两点同不同意；证书用 ACM 的 `DaysToExpiry` |
| ★ `deploy/aws/modules/zairyu/backup_lag.tf` | 约 190 | IAM 是不是最小（一个实例、一份复制的备份、一个命名空间、自己的日志组）；P1 的阈值写死 15 分钟（11.1）、3 次里 2 次；大阪的 P2 默认 60 分钟是估的；缺数据算告警 |
| `deploy/aws/modules/zairyu/alarms.tf`（`job_queues` 以后） | +约 120 | 每个队列的窗口（每分钟的 10 分钟，`zn-billing` 2 小时，`zn-remind` 只在一天跑两个以上整点小时时建、24 小时）；只看 worker 的日志组（AWS 上 `JOBS_IN_WEB=0`）；worker 个数是 0 时缺数据不算 |
| `deploy/aws/modules/zairyu/main.tf`、`variables.tf`、`outputs.tf`、`envs/prod/main.tf` | +约 70 | guards：正式环境三样必须开，拨测要域名和大阪的副本密钥；压测、演练默认不开 |
| ★ `deploy/aws/lambda/uptime-probe/index.mjs`、`backup-lag/index.mjs` | 69 / 64 | 请求不带账号的东西；日志和指标里没有个人信息；拿不到的那一项不写指标（交给缺数据告警）；SDK 动态 import（运行时自带，不进 `package.json`） |
| `deploy/aws/lambda/build.mjs`、`*.zip` | 约 70 | 打包是定的（排序、不压缩、时间固定），zip 和源码一起提交，新 clone 直接 apply；这个取舍（仓库里放两个约 5 KB 的 zip）行不行，另一种是 apply 前先跑 `build.mjs`（plan 时缺文件就停） |
| `src/queue.js`、`src/mailer.js`（`deliverOutbox` 的 `budgetMs`）、`src/jobs.js`（`taskSet`） | +约 60 | `runJob`：`job.done` 每轮一行、`job.slow` 的计时在失败时也清掉、不打断任务；`startLoopWatchdog` 的定时器 `unref`、停的时候清掉；pg-boss 的发件箱一轮最多 2 分钟、`more` 时马上再排；`JOBS_IN_WEB=1` 时只多了日志行和发件箱的分轮，SQLite 的路径不变 |
| `test/job-watch.test.js`、`test/deploy-aws-lambda.test.js`、`test/pg-jobs.test.js`（+2 处）、`test/deploy-aws.test.js`（+4 条）、`modules/zairyu/tests/guards.tftest.hcl`（+6 条）、三个环境的 `tftest.hcl` | 约 500 | 改一个阈值、一个区域、告警发哪个主题会不会红 |

复审（同日）后改的：
- 两个 Lambda 从 `nodejs22.x` 换成 `nodejs24.x`：Node 22 上游 2027-04-30 停止维护，Lambda 随后停用并最终不让新建、更新，新账号或灾后重建的 apply 会失败（大阪有没有 `nodejs24.x` 待核实，12.9）。
- `kms.tf` 开头的注释还写着“没有 EventBridge 规则”：改成和 12.7 一样的说法，`test/deploy-aws.test.js` 加了一句查它。
- 发件箱积压时的误报：`deliverOutbox` 一轮发到空，提醒的高峰一次排几万封时一轮要几十分钟，`job.slow` 和 `job-stalled-zn-outbox` 会在正常发信时响，12.10 的第一步（重启 worker）还会让正在发的那一封 10 分钟后再发一遍。改成 pg-boss 的 `zn-outbox` 一轮最多发 2 分钟（`src/queue.js` 的 `BUDGET`，`mailer.deliverOutbox` 的 `budgetMs`），没发完结果里有 `more`、马上再排一轮；SQLite 的路径不给上限，照旧。这也顺带去掉了原来一轮超过 10 分钟会被 pg-boss 算成超时的问题。12.10 的 `job-stalled`、`job-slow` 加了“先分清积压还是卡住”的查法。测试：`test/job-watch.test.js` 两条（两种存储）、`test/pg-jobs.test.js` 一条。
- 12.10 的 `probe-ready-p1`、`web-no-healthy-target-p1` 加了第一步：是不是周二 3:00-4:00 的 RDS 维护、小版本升级（`describe-events`）；表后面加了计划内停机时怎么先关告警的通知。`auto_minor_version_upgrade` 没改，要不要关由负责人定。

要特别看的：发件箱每轮 2 分钟的上限会不会让发信变慢（轮与轮之间只隔一次领任务，约 2 秒）；拨测只有大阪的 AWS 网络一个检查点（看不到运营商、大陆线路的问题）；大阪的 Lambda 服务出问题会误报 P1；12.9 里新加的“没有验证的”几项要在第一次 apply 时逐项确认（尤其 `rds:DescribeDBInstanceAutomatedBackups` 的授权和新账号的 Lambda 并发配额）。


## 2026-12-15 压测的合成数据改得更像真实的（E1 主审；同一天审过一轮、按审查改了，还要再看一遍；`docs/loadtest-2026-12.md` 第 8 节）

负责人 12-15 定：云上重跑之前先把合成数据里和真实对不上的几处改掉（报告第 1 节 2026-12-10 那一段、第 6 节）。只改了压测工具和一处可共用的函数，应用的行为没变。
第一轮审查查出 19 条（报告 8.8 节：限流记录不是由动作推出来的、最近一天的活跃是以前的 3 倍、服务商那边的时间、失败的验证码照样用上了、缴费日晚于记下的那天、AI 花费对不上、咨询状态、提醒记录在数据记下以前占档、高峰的数字、核对漏的几类、几处工具的小问题），都改了，100 万用户重灌重量。

| 文件 | 行数 | 看什么 |
|---|---|---|
| `src/scheduler.js` | +28 −13 | 把“引擎的提醒 → 要发邮件的几条”拆成两个不带状态的函数：`mailableOf(eng)`（全部，不看日期）和 `itemsOf(eng, ms)`（0 到 7 天内，原来在 `createScheduler` 里面）。输出的字段、先后、去重和原来一样（`test/reminders.test.js`、`test/remind-batch.test.js` 照旧全过）；合成数据用同一个 `mailableOf`、`rkeyOf`、`stageOf`，rkey 才和定时任务算的一样 |
| `tools/gen-dataset.js` | 约 660（改写约 430） | 开头的模型说明（每一条都要和代码对得上）；每个账号的行都在注册之后（`cap`、`vat`）；活跃按 30 天一段、注册越早序号越小、最近一天没有另加；重度用户 1%；邮箱、验证码、找回、退信的先后和状态（用过的验证码是 `sent`，退信不会是绑邮箱那封，验证码发出后清掉正文和地址）；`reminderRuns` 按“每小时一轮、9 点以后”补占档，每条从 `from`（`markFrom`：只用那一刻以前的数据建引擎，算不出时往后推）和开提醒两者中晚的那一刻起；`withPastYears`；限流记录由动作推出（`rate()`，每个动作记的 key 和 `src/server.js` 一样）；服务商按编号陆续入驻（`bulkSql` 的 `provAt`）、`provAt()` 只挑那一刻已经入驻的；全站 AI 用量由线程汇总的每一句写（`insertAiUsage`）；出错时的建回语句（`SET search_path`、只列没建回的）；几个线程一起算、各自一个连接，确定性只看 seed 和序号 |
| `tools/dataset-check.js`（新） | 约 270 | 八项核对的 SQL 和门槛：rkey 那一项走 `store.reminderStates` + `itemsOf`（和定时任务同一条路），另逐条用那一轮以前的数据重建引擎核对占档；第 8 项逐个前缀和动作比、最近一天的活跃和前 7 天比、AI 花费和全站用量比、全站花费不到 `src/aicost.js` 默认的上限 |
| `test/dataset-check.test.js`（新） | 约 120 | 不连库的两条（挑人的规则、占档的算法和 `from`、`markFrom`、`--now` 的检查）；PostgreSQL 上 3,000 个账号：八项全过、同样参数灌两遍逐表一样、有数据的库拒绝再灌 |
| `tools/loadtest.js` | ±25 | 挑人改用 `traitsOf(…).activeNow`（和生成时同一个规则）；每个请求按来的次数挑账号（重度用户 5 倍，`HEAVY_VISITS`）；输出里多“挑到几个重度用户、占按账号的请求多少” |
| `tools/pg-scale.js`、`deploy/aws/loadtest.sh`、`Dockerfile`、`docs/ops.md` 12.5 | 几行 | `REMIND_AT`；注释；云上压测加一步 `check`（`all` 里在 `gen` 之后），`loadtest` 镜像多带 `tools/dataset-check.js` |

要特别看的：
- 合成数据的提醒记录是按“这个账号现在的数据”往回补的：以前做完的任务、以前每个月的缴费期限没有补（现在算不出来），所以历史上的提醒比真实的少一些；“每年”的几件往前补了一年、两年。“现在”之后再跑提醒，结果取决于和生成时是不是同一个日本日、是不是过了 9 点（同一天里只排上一轮以后才开提醒、才记下数据的那几条）。`markFrom` 只在离到期日 8 天以内的记录时刻重建引擎（为了生成的时间），核对第 4 项逐条兜底。
- 日活约 3%（月活的十分之一）、请求的组成、写的动作有多少是假设，限流记录由这些动作推出来（100 万用户一天约 17 万行，原来假设 200 万行；两个哈希的约 5%），没有真实的日志。
- 每句记的 AI 花费是故意压低的（不是真实的单价），只为了不用完默认的全站上限；容量模型估的单价（每句 0.05 到 0.11 美元）是它的 50 到 100 多倍。
- `traitsOf` 的“最近 30 天活跃”只看序号和 seed（不看“现在”），压测脚本不用知道生成时的 `--now`；改了这个规则要同时改压测挑人（两边用的是同一个函数）。

## 2026-12-22 高峰日的邮件怎么发（E1 主审；还没有人审；`docs/loadtest-2026-12.md` 第 9 节）

负责人同意方案 A：验证码不再排在几十万封提醒后面，几封同时发，按发信商的限额限速，被限流时一起停。发多少封、哪几档、几点发没有动（选项在 `owner-inputs.md` 最后一节）。

| 文件 | 看什么 |
|---|---|
| `src/pg/009_outbox_lanes.sql`、`src/store/sqlite/schema.js` | 加列、两个部分索引、`mail_gate` 一行、发件箱的 autovacuum 门槛；索引里的式子和 `src/store-common.js` 的 `PRIO_SQL` 一字不差（测试查）；旧库、旧备份补列 |
| `src/store-common.js` | `PRIO`（先后）、`GATE`（闸、暂停、降速的几个数）、`throttlePauseMs`、`gateStep`（现在隔多久一封）、`throttleNext`（被限一次以后停多久、降到多快） |
| `src/store/{pg,sqlite}/mail.js` | `claimNext`（每档一个子查询）、`releaseMail`（只还自己占的）、`takeMailSlot`、`mailCheck`（真的要发之前再看一眼）、`mailThrottled`、`mailProbeDone`（凭 token，只了结自己那一次）、`mailDueBacklog`；`gateStep` 在 PostgreSQL 里另有一份 SQL（`STEP_SQL`），两份要一样；PostgreSQL 的写法每一处都是为了规划器在统计信息旧的时候也走索引，注释里写了原因 |
| `src/store/{pg,sqlite}/{email,providers}.js` | `status='queued'` 换成 `status NOT IN (…)`；入驻申请的通知算服务商那一档 |
| `src/mailer.js` | `deliverOutbox` 重写（几个循环同时跑、一轮的结束原因、停机）、`mailConfig`、哪些应答算限流（SMTP 的文字先去掉收件地址）、库出错时放回去而不是算发信失败、`mail.late` |
| `src/server.js`、`src/jobs.js`、`src/scheduler.js`、`src/billing.js` | 网页进程只发最急的一档；管理员的两个“现在就跑”真实发信时不当场发提醒；停机时先停积压；cron 跑的一轮有上限；`scheduler.prepare` 分清“办完了”和“排得太久过了日子”；`jobs.js` 的 `mail.behind` |
| `deploy/aws/modules/zairyu/alarms.tf` | 六条发信的告警（一直限流、隔一会儿就限流各两条，`mail-behind`、`mail-late`），其中两条数 30 分钟（`log_alarm_windows`）；没有跑过 `terraform test` |
| `tools/hot-queries.js`、`tools/gen-dataset.js`、`tools/dataset-check.js` | 新语句、`prio` 列、`prio` 对不对的核对 |
| `test/mail-lanes.test.js`（新，35 条） | 先后、闸、限流和降速、退订和删号、过了半夜、库出错、停机、两个进程同时升级旧的 SQLite 文件、两个连接池同时发、统计信息旧时的查询计划 |

要特别看的：
- **占位行**（`kind='pad'`）和验证码是不是处处一样：同一档、排同样的时刻、停着时一样等、占的时间是最近几封急件的平均、一起过期。它不真的联网，单看一封的时间仍不会和真的一模一样，但这个时间不在请求里，外面的人看不到。
- 至少发一次没变：发出去以后、记下来以前进程死了，10 分钟后会再发一次（带同样的 `Idempotency-Key`）。
- “排了 24 小时还在被限流”的邮件改按普通的失败算：发信商停一整天的话，前一天的提醒会作废（本来也过期了）。
- 被限流时**验证码也停**：没有给验证码留单独的通道，因为多数发信商的限额是按账号算的；对方有单独通道的话另做（问题在 `owner-inputs.md` 第 4 项）。
- **自己降速**（`gateStep`、`throttleNext`）：被限一次降到七成、每分钟快一成。数是定的，不是从哪家发信商的规则来的；要看的是会不会降过头、会不会一直回不去（量的结果在 `docs/loadtest-2026-12.md` 9.4）。
- **“只有它自己被限”的邮件**：同一封被限过、这之后别的都发得出去、它又被限，按普通的失败退避，不再让大家停。防的是一封（或一个收件地址）让所有人的验证码一直停。
- 滚动发布 009 号时旧进程照旧不分先后、不限速：不要在高峰日发布。迁移期间发件箱不能读也不能写。

## 2026-12-23 确定申告的第二封提前到 3 月 8 日（E3 主审，★ 的 E1 也看；还没有人审；`docs/loadtest-2026-12.md` 第 12 节）

三封是 2 月 16 日、3 月 8 日、3 月 15 日，3 月 14 日没有了。没有迁移：账本里第二封仍是 stage 1，意思从“前一天”变成“第二封”。下面一节（第一封提前）里说到“另两封 3 月 14、15 日”“到 3 月 13 日”的，以这一节为准。

| 文件 | 看什么 |
|---|---|
| `src/engine.js` | 确定申告那一条多带 `second`（那一年的 3 月 8 日）；文字、`rkey` 没有改 |
| `src/scheduler.js` | `windowsOf`：每一档从哪天到哪天，只写在这一处，`itemsOf`、`lateOf`、`tools/gen-dataset.js` 都用它（原来的 `stageOf`、`LAST_LEFT` 没有了）；别的提醒的日子没有变。`later`（后面还有哪几封）代替了 `first` 这个标记，`keepOf` 用它的第一个日子。`lateOf` 多要引擎眼下算出的那一条，因为账本里的一行看不出是不是确定申告 |
| `src/store-common.js` ★ | `reminderPrio`、`mailLane` 看还剩几天（`daysLeft`），不看 stage：3 月 8 日的第二封在第 6 档（2 到 7 天），不在“明天到期”的第 4 档 |
| `src/mailer.js` | “后面还有两封 / 一封邮件”的日子取自 `later`；标题：一封里几件不是同一天到期、最早的是今天或明天时，写“有 2 件事快到期限，最早的今天到期”（原来写成“有 2 件事今天到期”，3 月 8 日的确定申告其实还有 7 天）。别的合在一封里的提醒也一样改 |
| `src/store-common.js` ★ 的 `retryMs` | 带 `keepUntil` 的（确定申告的第一封、第二封，年末调整、住民税）：再隔 12 小时就过了日子的，改成隔剩下时间的一半，不到 1 小时才不再试。原来发信商在最后一天下午才好的话，还有 11 个小时也不再试了。对方不收这个地址的不加试 |
| `tools/gen-dataset.js`、`tools/dataset-check.js` | 造数据用 `windowsOf`；`prioBad` 改成按排的那天还剩几天核对 |

要特别看的：
- 先后和账本的档现在是两回事：直接调 `queueReminderMail` 的地方都要给 `daysLeft`（少了会排到最后两档，不会报错）。
- 会不会发两封：用提交 edb10a6、f39ebba 的真代码和新代码轮流跑同一个库对过（两种存储）：先新后旧、先旧后新、一直混着跑都是每封一次。例外是 3 月 8 日到 13 日之间才打开提醒（或者才改回“今年不用”、取消 4-5 完成，第一封没收到过的）、又正好新旧进程一起跑：旧进程先排、先发的话当天两封。另外 f39ebba 拿到合在一封里的第二封会把它记成发过。两个提交都没有部署过，没有为它们另做办法，写在 `docs/ops.md` 的“第一次发布”里。
- 3 月 7 日才打开提醒的人 7 日、8 日、15 日各一封：两封离得近，但和“打开就马上发一封”的规则一致，没有另外处理。

## 2026-12-23 确定申告的第一封提前到 2 月 16 日（E3 主审，★ 的 E1 也看；还没有人审；`docs/loadtest-2026-12.md` 第 11 节）

另两封（3 月 14、15 日）不变，一共还是三封。没有迁移：账本里第一封仍是 stage 7。

| 文件 | 看什么 |
|---|---|
| `src/engine.js` | 确定申告那一条带 `first`（那一年的 2 月 16 日，写成日期，闰年不会差一天）；`YEARLY` 的 `txt`（去重的 `rkey`）没有改，另加 `mail`：邮件里写出“申告和纳税的期限都是3月15日” |
| `src/scheduler.js` | `itemsOf`：带 `first` 的从那一天起算，`first`（第一封）、`early`（离期限超过 7 天）两个标记；`unclaimed`：用这一页一起读出来的账本跳过占过的，只为少开事务，占没占到仍只看事务里的 `claimReminder`；`mailsOf`：离期限还有 7 天以上的单独一封；`prepare` 的 `keepUntil`（第一封到 3 月 13 日 24 点）、`left`、`missed`（合在一封里过了日子的也算进 `mail.late`） |
| `src/store/{pg,sqlite}/mail.js` ★ | `reminderStates` 多读一张 `reminder_sends`；`detachReminders`：排着的时候办完了、所以没有写进那一封的，发出或放弃时记成 `dropped`，不跟着记成 `sent`（原来会，取消完成以后就收不到第一封）；`enqueueMail` 的 `aheadMs`；`claimNext` 多返回 `was`（占之前的时间；PostgreSQL 用 `RETURNING` 里的子查询取旧的那一版），`releaseMail` 的 `at` 放回原来的位置 |
| `src/store-common.js` ★ | `mailLane`：离期限还有几周的放在最后一档 7，同一档里别的邮件的 `next_try_at` 写早 30 天，所以先发。没有加第 8 档：旧版本的进程只看到 7，退回以后那些邮件会一直排着 |
| `src/mailer.js` | 第一封的标题、开头和“后面还有两封”那一段；期限和“该留意的日子”合在一封里时，还有几天的期限也写“到期”；错误带 `rejected`（对方不收这个地址）的最多试 3 天；提醒的 `prepare` 自己出错时不因为重试用完了就放弃 |
| `tools/gen-dataset.js`、`tools/dataset-check.js`、`tools/hot-queries.js` | 合成数据的第一封从 2 月 16 日起占；核对、热点语句跟着改 |

要特别看的：
- 会不会发两封：滚动发布时旧进程拿到 2 月的邮件会当成“不需要了”丢掉（`dropped`），下一轮由新进程再排（`claimReminder` 的 `again`）；退回旧版本以后，发过的 3 月 8 日不会再发，被丢掉的 3 月 8 日由旧版本补。用提交 f39ebba 的代码和新代码轮流跑同一个库对过（两种存储）。
- 为什么第一封单独一封：和当天别的事合在一起的话，旧进程拿到时会去掉确定申告照发，账本却记成发过，这个人就没有第一封了。AWS 上滚动发布时新旧 worker 一定会一起跑几分钟，靠“先停旧的”做不到，所以改成分开。代价是当天还有别的事的人收到两封。

## 2026-12-23 每年的税务提醒（E3 主审，★ 的 E1 也看；还没有人审；`docs/handoff/owner-inputs.md` 最后一节）

年末调整、住民税只发 7 天前一封；确定申告的邮件写一般条件、带“我今年不用申告”；4-5 按完成日期算这一次办没办完。

| 文件 | 看什么 |
|---|---|
| `src/engine.js` | `YEARLY`（文字一个字没改，改了等于换一条提醒）、`taxCycle`、`taxDoneCycle`、`isMuted`、`taxYear`、`taxDoneWarn`、`taxNote`；`filingInfo` 只取已核实的行 |
| `src/scheduler.js` | `itemsOf` 的 `queued`：`once` 的只在还剩 2 到 7 天时排，排了以后到当天为止都发；`prepare` 里 `once` 的过了当天才算来不及，而且 `last` |
| `src/store/{pg,sqlite}/mail.js` ★ | `setReminderMute`：只有这一条的邮件作废；还有别的事的，把“占到什么时候”挪 1 毫秒，正拿着它的进程最后看一眼（`mailCheck`）就不发，占的时间过了再重写了发（最多晚 10 分钟）。不直接放回去，是怕对方已经在发、又被别人占到，发两遍。`updateMail` 只改还没了结的（原来会把作废了的邮件的正文写回去） |
| `src/pg/010_reminder_mutes.sql`、`src/store/sqlite/schema.js` | 新表和按到期日的索引；删号、保存期限（到期日后 13 个月）、备份、搬库 |
| `src/server.js` | `/api/tax-skip`：和退订页同样的规则（GET 不改、CSP、不解析请求体、令牌对不对同一页），另加只在当年 1 月 1 日到 3 月 15 日有用；`PUT /api/users/:id/tax-skip` |
| `src/mailer.js`、`data/nodes.json` 的 4-5 | 邮件的文字；必须申告和可以退税分开写，说的是领工资的人；和国税厅 No.1900、2020、2030、“哪些人要做确定申告”对一遍 |
| `src/assistant.js` | 第 17 条、`get_plan`（`taxNote`）、`mark_done`：不能从“不再提醒”推出“不用申告” |
| `web/tax.js`（新，用到时才加载：首页压缩后不超过 100KB）、`web/index.js` | “提醒”页的确定申告一块、4-5 详情里标完成之前的说明、“这一次也办完了”（10 月到 3 月 15 日才有）、4-4 的一句说明 |
| `tools/gen-dataset.js`（`--mute`）、`tools/dataset-check.js` | 合成数据跟着新规则造，核对四条 |

要特别看的：
- `doneDate`、`doneFrom`（`src/engine.js`）：3 月 16 日到 9 月 30 日标 4-5 完成，完成日期记刚过去的 3 月 15 日，算上一次的；这个日期可以早于建账号那天。网页、接口、助手的 `mark_done` 都走这里。
- `claimReminder` 的 `again`（两种存储 ★）：只发一封的和确定申告，账本里是 `dropped` 的那一行可以被重新占用；`sent`、`queued`、`failed` 的不行。看会不会发两遍。
- `retryMs` 的 `keepUntil`：有只发一封的事时，五次退避之后每 12 小时再试，到到期日当天 24 点。
- 4-5 的“必须确定申告的上班族”“不用做确定申告的人和住民税”两行 2026-12-23 按国税厅 No.1900 和“哪些人要做确定申告”改写、新加，请对着原文再看一遍。
- 滚动发布时旧的 worker 不认识“今年不用”和 4-5 的完成日期：不要在 3 月 8 日到 15 日、10 月 25 日前后发布。

## 2026-12-26 缴费记录：每一期按当时的回答算（E3 主审，★ 的 E1 也看；还没有人审）

起因：2026-12-25 核实了缴费的纳期，原来被“待核实”挡着的代码第一次真的给出日期。审查发现它用“现在的回答”推算以前每一个月：离职以后公司扣过的月份全变成“过了期限”，入职以后真的欠缴反而看不见；没答过社保的人（包括公司代扣的）每月收到年金催缴邮件。

- ★ `src/validate.js` 的 `ledgerHistOf`、`ledgerFixOf`、`finishProfilePatch`：历史怎么写。规则在 README“写进代码的合规规则”的“每一期按当时的回答算”。看重点：不带日期的改动什么时候算更正；`reset` 只在原来答过、现在三项都清空时成立。
- ★ `src/engine.js` 从 `setAt` 到 `prCoverage`：每一期取哪时候的回答（`setOf`）、年中加入的头两个月不给日期（`selfSince`）、住民税按 1 月 1 日住的市、按期与否重算（`rowsL`）。
- `web/ledger.js` 的 `setupCard`、`histList`，`web/index.js` 的“公司社保”勾选框（设置过以后带到缴费记录里选日子）。
- 怎么核对的：四轮 AI 审查，每条先复现再修，测试在 `test/ledger-history.test.js`；另用一个按天记录的独立模型随机跑了 3 万组改动，和代码逐日比较没有差异（故意放回一个旧错误时抓得到）。脚本没有放进仓库。
- 已知没做：一次记下将来很多期（预付一年、学生納付特例批到明年 3 月）；2027 年度住民税的纳期要等大阪市公布后补进 `data/ledger.json` 和 4-4，在 2027 年 6 月以前。
