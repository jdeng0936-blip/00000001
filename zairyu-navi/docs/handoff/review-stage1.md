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
