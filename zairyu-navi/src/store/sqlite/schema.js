// 表结构的名字和测试用的按表查。
// SQLite 版；PostgreSQL 版是 src/store/pg/schema.js（同样的方法、参数、返回值和错误，并排看）。
// 建表、打开旧库时补列补索引（openSchema，在 createSqliteStore 打开库之后马上调），以及 userTables、countRows（测试用）、schemaNames（备份核对用，同步）。
// 就绪检查 readiness 在入口文件 src/store.js（要用打开库时的状态）。
// 由 src/store.js 的 createSqliteStore 拼进 impl：c 是各块共用的东西（db、now、log、mustUser…，见那里），方法里的 this 是拼好的整个 impl。
// 规则（事务回调必须同步、有名字的方法、按账号写之前 mustUser）见 src/store.js 开头。

const { rateHashExprs, PRIO_SQL } = require('../../store-common');
// 限流的 key 里第一个、第二个哈希的式子（SQLite 用 instr 找冒号；PostgreSQL 那边是 strpos）。lateSql 对它们建索引，src/store.js 的 dropRate 和
// email 块的 emailFootprint 按同样的式子查（规划器要认得出是同一个式子，见 src/store-common.js 的 rateKeyOf）
const RATE_HASH_SQL = rateHashExprs('instr');

// 打开库时调一次（busy_timeout、secure_delete 要在这之前设好，见 src/store.js）：建表、给旧库补列和索引。返回就绪检查和按表查要用的几样
function openSchema(db) {
  // 建表的语句留在一个变量里：就绪检查（readiness）按它核对每张表和索引都在
  const schemaSql = `
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, created_at TEXT NOT NULL, consent_version TEXT NOT NULL, consent_at TEXT NOT NULL, profile TEXT NOT NULL, done TEXT NOT NULL, plan TEXT NOT NULL, auth TEXT NOT NULL);
    -- 助手的对话历史：每个账号一行，存服务器按整轮裁剪后的最近几轮（assistant.trimHistory 的条数和字节上限），网页端不再保存、不再带回
    CREATE TABLE IF NOT EXISTS chat_history (user_id TEXT PRIMARY KEY, messages TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, date TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, name TEXT NOT NULL, category TEXT NOT NULL, area TEXT, langs TEXT, fee_note TEXT, license_no TEXT, fee_model TEXT NOT NULL, active INTEGER NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inquiries (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, provider_id TEXT NOT NULL, node_id TEXT, category TEXT NOT NULL, summary TEXT NOT NULL, consent_at TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS replies (id TEXT PRIMARY KEY, inquiry_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, user_id TEXT, action TEXT NOT NULL, detail TEXT);
    -- 下面几张表是邮箱绑定和找回账号用的。users 表不加列（没有迁移机制），旧的数据库文件打开后自动多出这几张表。
    -- sessions：用邮箱在别的设备上找回账号时发的令牌（只存哈希）。注册时的令牌仍在 users.token_hash。
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, via TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
    -- user_emails：只放验证过的邮箱，明文（发信要用），一个账号一个邮箱、一个邮箱一个账号。
    -- remind_opt_in_at：同意收提醒邮件的时间，空着就不发；unsub_token：退订链接里的令牌（每个邮箱一个，猜不到）；bounced_at：退信后停发（现在只能人工填）。
    CREATE TABLE IF NOT EXISTS user_emails (user_id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, verified_at TEXT NOT NULL, consent_version TEXT NOT NULL, remind_opt_in_at TEXT, unsub_token TEXT NOT NULL UNIQUE, bounced_at TEXT);
    -- email_challenges：验证码。只存 sha256(id:验证码)；purpose 是 bind 或 recover；找回时邮箱没绑定过也存一行（user_id 为空），两种情况走同样的路。
    CREATE TABLE IF NOT EXISTS email_challenges (id TEXT PRIMARY KEY, purpose TEXT NOT NULL, user_id TEXT, email TEXT NOT NULL, code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL);
    -- rate_events：限流的滑动窗口。bucket 里是来源地址、邮箱、账号的哈希，不放原文。
    CREATE TABLE IF NOT EXISTS rate_events (id INTEGER PRIMARY KEY AUTOINCREMENT, bucket TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS rate_bucket ON rate_events (bucket, at);
    -- outbox：所有要发出去的邮件先进这里。kind：code 验证码、notice 通知、reminder 期限提醒、
    -- last 发给已经换掉或解除的邮箱的最后一封通知（发出或放弃后立即清掉地址和正文）、pad 不是邮件（见 enqueuePad）；
    -- status：queued、sent、failed、dropped（发之前发现不该发了）。
    CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, user_id TEXT, kind TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, headers TEXT, status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_try_at TEXT, last_error TEXT, created_at TEXT NOT NULL, sent_at TEXT);
    -- reminder_sends：提醒邮件的去重账本。一行是“这个账号的这条提醒（rkey = sha256(标签|文字)）、这个到期日、这一档（7、1、0 天前）已经处理过”。
    -- 主键保证同一档只会有一行：重启、两轮同时跑、两个进程一起跑，都只有先写进去的那一个发邮件。
    -- status：queued 已排进发件箱、sent 已发出、failed 重试到上限仍没发出、dropped 发之前已办完或已退订、skipped 错过了这一档（只记账不发）。
    CREATE TABLE IF NOT EXISTS reminder_sends (user_id TEXT NOT NULL, rkey TEXT NOT NULL, due TEXT NOT NULL, stage INTEGER NOT NULL, status TEXT NOT NULL, outbox_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (user_id, rkey, due, stage));
    CREATE INDEX IF NOT EXISTS reminder_outbox ON reminder_sends (outbox_id);
    CREATE INDEX IF NOT EXISTS outbox_due ON outbox (status, next_try_at);
    -- 下面几张表是服务商入驻用的（docs/TODO.md 第 7 条）。providers 表不加列，旧库打开后自动多出这几张表。
    -- provider_applications：入驻申请。status：pending 审核中、approved、rejected、changes_requested 要求修改、withdrawn 撤回。
    -- email 是验证过的联系邮箱（明文，发信要用），接口和管理员页面里都打码。登录番号的核对记录（方式、日期、核对人）存在这里，不进留痕。
    CREATE TABLE IF NOT EXISTS provider_applications (id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, status TEXT NOT NULL, category TEXT NOT NULL, name TEXT NOT NULL, address TEXT NOT NULL, license_no TEXT, license_body TEXT, fee_note TEXT, area TEXT, langs TEXT, fee_model TEXT NOT NULL, email TEXT NOT NULL, email_verified_at TEXT NOT NULL, terms_version TEXT NOT NULL, agreed_at TEXT NOT NULL, review_msg TEXT, license_check_method TEXT, license_check_note TEXT, license_checked_on TEXT, license_checked_by TEXT, decided_by TEXT, decided_at TEXT, provider_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS papp_email ON provider_applications (email);
    -- provider_meta：服务商的补充资料。source：apply 经申请批准、direct 管理员直接入驻（只有测试里开着）、legacy 这套机制之前就有的、legacy-hold 之前就有但资料没过检查（不展示、不收费）。
    CREATE TABLE IF NOT EXISTS provider_meta (provider_id TEXT PRIMARY KEY, source TEXT NOT NULL, application_id TEXT, address TEXT, license_body TEXT, terms_version TEXT, claimed_at TEXT);
    -- provider_contacts：服务商的联系邮箱（验证过），领取令牌、账单和新咨询通知用；不公开。unsub_token：通知邮件里的退订令牌。
    CREATE TABLE IF NOT EXISTS provider_contacts (provider_id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, verified_at TEXT NOT NULL, notify_on INTEGER NOT NULL DEFAULT 1, unsub_token TEXT NOT NULL UNIQUE, bounced_at TEXT);
    -- invoices：展示费账单。金额只按价目表（src/billing.js 的 planFor），开票时的金额和价目表版本存在这一行里。status：issued、paid、void。
    CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, period TEXT NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL, plan TEXT NOT NULL, amount_yen INTEGER NOT NULL, tax_yen INTEGER NOT NULL, plan_version TEXT NOT NULL, method TEXT NOT NULL, ref_code TEXT NOT NULL UNIQUE, status TEXT NOT NULL, issued_at TEXT NOT NULL, due_date TEXT NOT NULL, paid_on TEXT, paid_by TEXT, paid_note TEXT, void_reason TEXT);
    -- 同一家同一期只有一张有效的账单；作废的不算，作废后可以重新开
    CREATE UNIQUE INDEX IF NOT EXISTS invoice_period ON invoices (provider_id, period) WHERE status<>'void';
    -- invoice_reminders：账单邮件的去重账本。stage：issued 开票、-7、-1、+1（过期第二天）、hidden（不再展示的告知）。
    CREATE TABLE IF NOT EXISTS invoice_reminders (invoice_id TEXT NOT NULL, stage TEXT NOT NULL, outbox_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (invoice_id, stage));
    -- provider_notices：新咨询通知。pending_since：还没通知的第一条新咨询的时间；win_start、win_end：排进发件箱的那一封统计的时间段。
    CREATE TABLE IF NOT EXISTS provider_notices (provider_id TEXT PRIMARY KEY, pending_since TEXT, last_sent_at TEXT, outbox_id TEXT, win_start TEXT, win_end TEXT);
    -- 下面三张表是“文书准备”用的（src/forms.js）。删除账号时一并删除（deleteUser）；内容不进留痕。
    -- form_drafts：用户自己的基础资料（vals：{ key: { v, src, status, reason?, at } }）和助手写的判断栏备选稿（judgment）。version 每保存一次加一。
    CREATE TABLE IF NOT EXISTS form_drafts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, form_id TEXT NOT NULL, form_checked_on TEXT NOT NULL, vals TEXT NOT NULL, judgment TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS form_drafts_user ON form_drafts (user_id);
    -- form_reviews：行政书士对快照（inquiries.form_snapshot）的核对。confirmed_by 是确认那一刻服务商名称、登录番号、所属会的副本；attested_at 是确认时的声明（已和本人联系、亲自核对）。
    CREATE TABLE IF NOT EXISTS form_reviews (inquiry_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, fields TEXT NOT NULL, judgment TEXT NOT NULL, note TEXT, confirmed_at TEXT, confirmed_by TEXT, attested_at TEXT, updated_at TEXT NOT NULL);
    -- form_pending：对话里出现过服务商的文字之后，助手写的稿不经过网页往返（不把全文发到浏览器），先存在这里，用户点确认时按编号取出（24 小时过期）。
    CREATE TABLE IF NOT EXISTS form_pending (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, draft_id TEXT, field TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
    -- done_log：用户在本应用里把任务标成已完成的日期（done_on，用户可以改成实际办完的那天，不早于建账号的日子、不晚于今天）和当时的期限（due_on，没有期限为空）。
    -- 只用来给“这一年帮你守住了什么”数“在期限之前标记完成”的件数；取消完成时删掉这一行。删除账号时一并删除。
    CREATE TABLE IF NOT EXISTS done_log (user_id TEXT NOT NULL, node_id TEXT NOT NULL, done_on TEXT NOT NULL, due_on TEXT, PRIMARY KEY (user_id, node_id));
    -- ledger_items：缴费记录，用户自己逐期记的（kind 年金 pension、医保 health、住民税 jumin；period 见 src/engine.js 的 ledgerView）。
    -- 不记金额（C 类：不算税），不收图片、账号、卡号；receipt 只写收据放在哪里（60 字以内，过敏感检查，不收 7 位以上的数字）。
    -- via：self 自己交、company 公司代扣、exempt 免除或猶予（用户自己说的）、none 不是对象。due_src：rule 按已核实的资料算的、user 用户照缴款单填的。
    -- on_time：yes、late、unknown（有缴纳日和期限时由服务器算，补记时由用户说）。backfill：补记的。删除账号时一并删除；内容不进留痕。
    CREATE TABLE IF NOT EXISTS ledger_items (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, period TEXT NOT NULL, via TEXT NOT NULL, due TEXT, due_src TEXT, paid_on TEXT, on_time TEXT, method TEXT, receipt TEXT, backfill INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (user_id, kind, period));
    -- exam_plans：日语考试的计划（用户自己建的，src/exams.js）。exam_id、session_id 指 data/exams.json；target 只收级别（N1…）或分数，没有自由文字；
    -- dates 只存用户自己填的日期 { applyOpen|applyClose|exam|result|cert: { date, src: 'user', from?: 'data'（核对官网后记下的） } }，资料里的日期读的时候按 exams.json 取。
    -- 不记受验番号。每人最多 10 份（src/exams.js 的 PLANS_MAX）。删除账号时一并删除；留痕只记动作，不记考试名和日期。
    CREATE TABLE IF NOT EXISTS exam_plans (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, exam_id TEXT NOT NULL, session_id TEXT, target TEXT, dates TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS exam_plans_user ON exam_plans (user_id);
    -- exam_results：日语考试的成绩（用户自己记的）。passed：yes 合格、no 不合格、na 没有合格不合格（BJT 等只有分数）。note 是备注（60 字以内，过敏感检查，不收受验番号和 7 位以上的数字）。
    -- applied：用这条结果改过“我的情况”里的日语水平。每人最多 30 条（RESULTS_MAX）。删除账号时一并删除。
    CREATE TABLE IF NOT EXISTS exam_results (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, exam_id TEXT NOT NULL, taken_on TEXT, session_id TEXT, level TEXT, score INTEGER, passed TEXT NOT NULL, cert_on TEXT, note TEXT, applied INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS exam_results_user ON exam_results (user_id);
    -- kb_gaps：助手回答里说了“资料库暂无”的次数，按天（日本时间）、问题类别（A 至 G 或 ?）和回答里提到的节点编号（逗号分隔，排好序）合计。
    -- 不带账号、不带对话内容、不精确到时刻：和账号没有关联，所以删除账号时不用删；保存 400 天，之后由 purgeExpired 删掉。给管理后台看哪里缺资料。
    CREATE TABLE IF NOT EXISTS kb_gaps (day TEXT NOT NULL, category TEXT NOT NULL, nodes TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, category, nodes));
    -- 助手的用量和花费（第 0 阶段，src/aicost.js）。不存对话内容。
    -- ai_usage：按天（日本时间）和模型合计的请求数、token 数和估算花费（cost_micro 是百万分之一美元）。和账号没有关联，删除账号时不用删；保存 400 天（applyRetention）。给管理后台看、算全站每天和每月的上限。
    CREATE TABLE IF NOT EXISTS ai_usage (day TEXT NOT NULL, model TEXT NOT NULL, chats INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cost_micro INTEGER NOT NULL DEFAULT 0, downgraded INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY (day, model));
    -- ai_user_spend：每个账号每天（日本时间）花了多少（算每个账号每天的额度）。删除账号时一并删除；只留 2 天（applyRetention）。
    CREATE TABLE IF NOT EXISTS ai_user_spend (user_id TEXT NOT NULL, day TEXT NOT NULL, cost_micro INTEGER NOT NULL DEFAULT 0, chats INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY (user_id, day));
    CREATE INDEX IF NOT EXISTS ai_user_spend_day ON ai_user_spend (day);
    -- 第 0 阶段补的索引（docs/tech-stack-options.md 第四节“0. 马上”第 ① 项）：删除账号、定期清理、保存期限、按账号和按服务商查的语句都要走索引（test/phase0.test.js 用 EXPLAIN QUERY PLAN 查）。
    -- 旧库打开时由 CREATE INDEX IF NOT EXISTS 补上，不用另外迁移。
    CREATE INDEX IF NOT EXISTS events_user ON events (user_id, date);
    CREATE INDEX IF NOT EXISTS audit_user ON audit (user_id);
    CREATE INDEX IF NOT EXISTS audit_action ON audit (action, detail);
    CREATE INDEX IF NOT EXISTS audit_at ON audit (at);
    CREATE INDEX IF NOT EXISTS outbox_user ON outbox (user_id);
    CREATE INDEX IF NOT EXISTS outbox_to ON outbox (to_addr);
    CREATE INDEX IF NOT EXISTS outbox_created ON outbox (created_at);
    CREATE INDEX IF NOT EXISTS rate_at ON rate_events (at);
    CREATE INDEX IF NOT EXISTS inquiries_user ON inquiries (user_id);
    CREATE INDEX IF NOT EXISTS inquiries_provider ON inquiries (provider_id, created_at);
    CREATE INDEX IF NOT EXISTS replies_inquiry ON replies (inquiry_id, created_at);
    CREATE INDEX IF NOT EXISTS challenges_user ON email_challenges (user_id);
    CREATE INDEX IF NOT EXISTS challenges_email ON email_challenges (email);
    CREATE INDEX IF NOT EXISTS challenges_code ON email_challenges (code_hash);
    CREATE INDEX IF NOT EXISTS challenges_expires ON email_challenges (expires_at);
    CREATE INDEX IF NOT EXISTS form_pending_user ON form_pending (user_id);
    CREATE INDEX IF NOT EXISTS form_pending_created ON form_pending (created_at);
    CREATE INDEX IF NOT EXISTS reminder_due ON reminder_sends (due);
    CREATE INDEX IF NOT EXISTS papp_status ON provider_applications (status, updated_at);
    CREATE INDEX IF NOT EXISTS chat_updated ON chat_history (updated_at);
  `;
  db.exec(schemaSql);
  // 多台设备同时修改：users.version 每保存一次加一，网页端带着它保存，过时了服务器返回 409 和最新的内容。
  // 旧的库文件没有这一列，打开时补上（旧账号从 0 起）。
  const cols = (t) => db.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name);
  // 给旧库补一列。几个进程可能同时打开同一个旧库（升级后 npm start 和每分钟的 npm run jobs 一起起来）：先不加锁看一眼，
  // 没有再开写事务、在里面重看一遍，不会两个进程都去加、后一个报“duplicate column name”。平时列都在，不开写事务
  const addCol = (t, name, type) => {
    if (cols(t).includes(name)) return;
    db.exec('BEGIN IMMEDIATE');
    try { if (!cols(t).includes(name)) db.exec('ALTER TABLE ' + t + ' ADD COLUMN ' + name + ' ' + type); db.exec('COMMIT'); } catch (e) {
      try { db.exec('ROLLBACK'); } catch (e2) { /* 事务已经不在了 */ }
      throw e;
    }
  };
  addCol('users', 'version', 'INTEGER NOT NULL DEFAULT 0');
  // 文书准备：咨询带上草稿编号和发出那一刻的快照。旧库没有这两列，打开时补上（旧咨询为空）。
  addCol('inquiries', 'form_draft_id', 'TEXT');
  addCol('inquiries', 'form_snapshot', 'TEXT');
  addCol('form_reviews', 'attested_at', 'TEXT');
  // 事件“我已经办了”的日期（用户自己标的）。旧库没有这一列，打开时补上（旧事件为空）。
  addCol('events', 'done_on', 'TEXT');
  // 助手对话每一轮开始的时间（JSON 数组，和存着的几轮一一对应）和其中最早的一个：对话保存 12 个月，按轮删（applyRetention）。
  // 旧库没有这两列，打开时补上；旧行按最后保存的时间算（没有真实用户，见 docs/TODO.md 第 19 条）。
  addCol('chat_history', 'round_times', 'TEXT');
  addCol('chat_history', 'oldest_at', 'TEXT');
  db.exec('UPDATE chat_history SET oldest_at=updated_at WHERE oldest_at IS NULL');
  // 咨询最后一次动静的时间（发出、回复、改状态、核对文书）：咨询保存到这之后 24 个月（applyRetention）。旧库没有这一列，打开时补上，
  // 按发出时间、最后一条回复、核对记录的更新时间里最晚的一个算。
  addCol('inquiries', 'last_at', 'TEXT');
  db.exec("UPDATE inquiries SET last_at=MAX(created_at, COALESCE((SELECT MAX(r.created_at) FROM replies r WHERE r.inquiry_id=inquiries.id), ''), COALESCE((SELECT f.updated_at FROM form_reviews f WHERE f.inquiry_id=inquiries.id), '')) WHERE last_at IS NULL");
  // 发件箱的先后（src/store-common.js 的 PRIO）。旧库没有这一列，打开时补上；旧行留空，按 kind 算（PRIO_SQL），不用补数据。
  // limited_us：这一封最近一次被发信商限流的时刻（微秒，和 mail_gate 同一个时钟；没有就空着）。
  addCol('outbox', 'prio', 'INTEGER');
  addCol('outbox', 'limited_us', 'INTEGER');
  // 建在补出来的列上的索引：要在补列之后建。以后新加的表和索引也放在这里的最后（和 PostgreSQL 迁移文件的先后一样）：
  // 旧版本的备份里可以没有这里的名字（tools/backup.js 的 checkFile），schemaSql 里的名字备份里必须都有。
  const lateSql = `
    CREATE INDEX IF NOT EXISTS chat_oldest ON chat_history (oldest_at);
    CREATE INDEX IF NOT EXISTS inquiries_last ON inquiries (last_at);
    -- chat_leases（1a 第 ④ 项）：助手“同一个账号同一时间只答一句”的租约。holder 是这一句的随机编号，expires_at（毫秒）以后作废（进程崩了也会放开）；
    -- reserve_micro：这一句先预留的花费（百万分之一美元），正在答的几句一起算进全站每天、每月的上限（admitChat）。答完删掉；删除账号时一并删除。
    -- 和 PostgreSQL 的 src/pg/002_chat_leases.sql 同一张表（名字和先后一样，放在最后）。
    CREATE TABLE IF NOT EXISTS chat_leases (user_id TEXT PRIMARY KEY, holder TEXT NOT NULL, reserve_micro INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
    -- 定期清理（purgeExpired）清发件箱正文和地址的两句用的部分索引：只收还没清的行，不用整表扫（docs/loadtest-2026-12.md）。
    -- 和 PostgreSQL 的 src/pg/004_outbox_purge_idx.sql 同名、同样的条件（名字和先后一样，放在最后）；旧库打开时补上。
    CREATE INDEX IF NOT EXISTS outbox_code_body ON outbox (created_at) WHERE kind='code' AND body<>'';
    CREATE INDEX IF NOT EXISTS outbox_addr ON outbox (created_at) WHERE to_addr<>'';
    -- rate_minutes：按分钟累计的限流（规则带 perMinute 的，现在只有助手的全站限额 chat-all；2026-12-10 负责人同意“滚动 24 小时按分钟取整”）。
    -- 每个 key 每分钟一行：minute 是 floor(毫秒 / 60000)，n 是这一分钟记了几次。窗口的算法见 src/store-common.js 的 rateWaitOf。
    -- bucket 和 rate_events 一样只有哈希。和 PostgreSQL 的 src/pg/006_rate_minutes.sql 同一张表（名字和先后一样，放在最后）；旧库打开时补上。
    CREATE TABLE IF NOT EXISTS rate_minutes (bucket TEXT NOT NULL, minute INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (bucket, minute));
    -- 删号、换绑和解除邮箱时按一个值的哈希删限流记录（dropRate）：原来是 bucket LIKE '%:哈希%' 整表扫（docs/loadtest-2026-12.md 第 4 节），
    -- 改成对 key 里的第一个、第二个哈希（两个表达式，见 src/store-common.js 的 rateKeyOf）各建一个索引，按“第一个或第二个等于这个哈希”查。
    -- 式子只看 bucket：旧库打开时补上索引，升级前写的行一起收进去，不用补数据。和 PostgreSQL 的 src/pg/007_rate_hash_idx.sql 同名（名字和先后一样）。
    CREATE INDEX IF NOT EXISTS rate_hash1 ON rate_events (${RATE_HASH_SQL[0]});
    CREATE INDEX IF NOT EXISTS rate_hash2 ON rate_events (${RATE_HASH_SQL[1]});
    CREATE INDEX IF NOT EXISTS rate_minutes_hash1 ON rate_minutes (${RATE_HASH_SQL[0]});
    CREATE INDEX IF NOT EXISTS rate_minutes_hash2 ON rate_minutes (${RATE_HASH_SQL[1]});
    -- 展示费（src/billing.js 的每小时一轮）按服务商取账单（listInvoices({ providerId })、providerListing）：原来整表扫（100 万用户的合成库上 1.7 万行，
    -- 每家 1 到 3 毫秒、一轮 4 到 5 秒）。invoice_period 是只收没作废的部分索引，不带状态条件的查法用不上。和 PostgreSQL 的 src/pg/008_invoices_provider_idx.sql 同名。
    CREATE INDEX IF NOT EXISTS invoices_provider ON invoices (provider_id);
    -- 发件箱分先后（docs/loadtest-2026-12.md 第 9 节）：outbox_lane 给“占一封”（claimNext）按先后和到时间的先后取第一行，outbox_stale 给每次占之前清掉过期的验证码和占位行。
    -- 都只收还要发的行。和 PostgreSQL 的 src/pg/009_outbox_lanes.sql 同名、同样的式子和条件（那边末尾多一个 seq，这里是 rowid，索引里本来就有）。
    CREATE INDEX IF NOT EXISTS outbox_lane ON outbox (${PRIO_SQL}, next_try_at, created_at) WHERE next_try_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS outbox_stale ON outbox (created_at) WHERE kind IN ('code','pad') AND next_try_at IS NOT NULL;
    -- mail_gate：发信的闸，只有一行（id=1，第一次用时写进去）：每秒封数的上限和“对方说太快了”的暂停，几个进程（npm start、npm run jobs、npm run remind）一起算。
    -- 时刻都是微秒。next_us 下一封最早什么时候发；paused_until_us 在这之前谁都不发；streak 连着几次被限流；
    -- slow_step_us、slow_at_us 被限流以后自己降的速（那时定的间隔、从什么时候起慢慢放快）；resumed_us 最近一次停完又发得出去的时刻。没有个人信息。和 009 号同一张表。
    CREATE TABLE IF NOT EXISTS mail_gate (id INTEGER PRIMARY KEY, next_us INTEGER NOT NULL, paused_until_us INTEGER NOT NULL, streak INTEGER NOT NULL, slow_step_us INTEGER NOT NULL, slow_at_us INTEGER NOT NULL, resumed_us INTEGER NOT NULL);
    -- reminder_mutes：用户自己说“今年不用，别再提醒这件事”（现在只有确定申告，topic 是 kakutei）。一行只管一件事的一次：due 是那一次的到期日。
    -- 改回来就删掉；到期日 13 个月以后删（applyRetention）；删除账号时一并删除。和 PostgreSQL 的 src/pg/010_reminder_mutes.sql 同名（名字和先后一样，放在最后）。
    CREATE TABLE IF NOT EXISTS reminder_mutes (user_id TEXT NOT NULL, topic TEXT NOT NULL, due TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (user_id, topic, due));
    CREATE INDEX IF NOT EXISTS reminder_mutes_due ON reminder_mutes (due);
  `;
  // 升级时不忘掉已经记下的 chat-all（不然改版后的头 24 小时最多会放过 2 倍的 CHAT_DAILY_MAX）：旧库第一次补上 rate_minutes 时，
  // 旧版本记在 rate_events 里的 chat-all 行按分钟合计抄进去，和建表在同一个事务里（几个进程同时打开旧库也只抄一次）。
  // 只抄不删、只抄这一次，和 PostgreSQL 的 006 号迁移一样：新版本按分钟的规则只读 rate_minutes，留下的行不重复算，定期清理 24 小时内删掉；
  // 回滚到上一版时旧代码数到的 chat-all 和升级前一样（数不到新版本这段时间记的），回滚以后再打开不再抄（表已经有了）。
  // 平时表已经有了：只看一眼 sqlite_master，不开写事务。'chat-all;' 是 'chat-all:' 的下一个字符（按字节比较），这个范围就是“以 chat-all: 开头”。
  const hasMinutes = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rate_minutes'").get();
  if (hasMinutes()) db.exec(lateSql);
  else {
    db.exec('BEGIN IMMEDIATE');
    try {
      const fresh = !hasMinutes();
      db.exec(lateSql);
      if (fresh) db.exec("INSERT INTO rate_minutes (bucket, minute, n) SELECT bucket, (at - ((at % 60000) + 60000) % 60000) / 60000, COUNT(*) FROM rate_events WHERE bucket>='chat-all:' AND bucket<'chat-all;' GROUP BY 1, 2");
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (e2) { /* 事务已经不在了 */ }
      throw e;
    }
  }
  // “今年不用”（reminder_mutes）没有主人的行：退回到不认识这张表的旧版本时删了号，旧代码不会删它；再升级、打开库时在这里清掉（PostgreSQL 有外键，一起删）。
  // 不清的话，搬到 PostgreSQL 时会被当成没有主人的行拒绝。平时只看一眼，没有就不写
  const lost = ' FROM reminder_mutes WHERE user_id NOT IN (SELECT id FROM users)';
  if (db.prepare('SELECT 1' + lost + ' LIMIT 1').get()) db.exec('DELETE' + lost);
  const SCHEMA_NAMES = [...(schemaSql + lateSql).matchAll(/CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  // lateSql 里的名字：旧版本代码写出的库（和它的备份）可能还没有，现在的代码打开时才补上。备份核对（tools/backup.js 的 checkFile）对这些只要求恢复演练之后有
  const LATE_NAMES = [...lateSql.matchAll(/CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  const migrated = () => cols('users').includes('version') && ['form_draft_id', 'form_snapshot', 'last_at'].every((c) => cols('inquiries').includes(c)) && cols('form_reviews').includes('attested_at') && cols('events').includes('done_on') && ['round_times', 'oldest_at'].every((c) => cols('chat_history').includes(c)) && ['prio', 'limited_us'].every((c) => cols('outbox').includes(c));
  return { cols, SCHEMA_NAMES, LATE_NAMES, migrated };
}

module.exports = function schemaArea(c) {
  const { db, cols, SCHEMA_NAMES } = c;
  return {
    // 测试用（删除账号的完整性）：带 user_id 列的表（留痕 audit 除外：删除时把 user_id 改成空）和某个账号在一张表里的行数
    userTables() { return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name).filter((t) => t !== 'audit' && /^\w+$/.test(t) && cols(t).includes('user_id')); },
    countRows(table, userId) {
      if (!/^\w+$/.test(table) || !cols(table).includes('user_id')) throw new Error('没有这张表或没有 user_id 列：' + table);
      return db.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE user_id=?').get(userId).n;
    },
    // 建表语句里的全部表和索引的名字（备份的核对用：备份里应当一个不少）
    schemaNames() { return SCHEMA_NAMES.slice(); },
  };
};
module.exports.openSchema = openSchema;
module.exports.RATE_HASH_SQL = RATE_HASH_SQL;
