// 持久化层。用 Node 自带的 SQLite（node:sqlite），不需要安装任何依赖。
// 以后换成 PostgreSQL（store-pg，docs/tech-stack-options.md 第四节 1a 第 ③ 项）时按同一套接口另写一份；调用方已经全部 await，不用再改。
//
// ==== 接口和事务的规则（第 1a 阶段第 ② 项，2026-12） ====
// 1. 对外的每个方法都返回 Promise（createStore 返回的对象见文件末尾 api），调用方一律 await。只有三个例外不碰库、仍是同步的：
//    rateKey（只算哈希）、configureListing（只记一个设置）、schemaNames（建表语句里的名字，固定的清单）。
// 2. 调用方不持有事务：没有对外的 tx。要“几次写入要么都成、要么都不成”的，在本文件里写一个有名字的方法（例如 createChallengeWithMail、
//    issueInvoice、queueReminderMail、recordExamResult），在里面用内部的 tx。
// 3. tx() 的回调必须完全同步：不能 await、不能返回 Promise。现在只有一个连接，回调里一旦 await，别的请求的语句就会跑进这个没提交的事务里，
//    被一起提交或回滚。tx 发现回调返回了 Promise 会回滚并报错；test/store-async.test.js 另有一条扫源码的检查（tx 回调里不许出现 await）。
// 4. 有名字的方法可以收一个“生成邮件”之类的回调（mailFor、render）：它必须是纯函数，不碰 store。事务里调用对外的接口会直接抛错（见 api）。
// 5. 里面的实现（impl）仍是同步的 node:sqlite；对外的方法在调用的那一刻同步执行完，再把结果包成 Promise，所以一个方法本身不会和别的请求交错。
//    但调用方两次 await 之间可能插进别的请求：先查再写、必须一起成的，放进同一个方法（例如 addEvent 的 max、addInquiries 的重复检查）。
//
// ==== 还在用的 SQLite 专用写法（写 store-pg 时逐条改；docs/TODO.md 第 20 条有同一份清单） ====
// SQLITE-LIST-BEGIN
// - INSERT OR IGNORE（4 处）：store.js:524 store.js:1113 store.js:1153 store.js:1168
// - INSERT OR REPLACE（1 处）：store.js:836
// - rowid（21 处）：store.js:404 store.js:423 store.js:655 store.js:689 store.js:725 store.js:729 store.js:730 store.js:973 store.js:977 store.js:1009 store.js:1015 store.js:1151 store.js:1156 store.js:1233
//     store.js:1236 store.js:1275
// - AUTOINCREMENT（2 处）：store.js:100 store.js:111
// - .changes（39 处）：store.js:263 store.js:312 store.js:342 store.js:432 store.js:498 store.js:524 store.js:558 store.js:564 store.js:658 store.js:716 store.js:826 store.js:829 store.js:838 store.js:871
//     store.js:872 store.js:888 store.js:892 store.js:906 store.js:910 store.js:911 store.js:1022 store.js:1023 store.js:1027 store.js:1028 store.js:1038 store.js:1040 store.js:1090 store.js:1115
//     store.js:1137 store.js:1138 store.js:1142 store.js:1143 store.js:1153 store.js:1168 store.js:1252 store.js:1257 store.js:1272 store.js:1308 store.js:1313
// - BEGIN IMMEDIATE / COMMIT / ROLLBACK（5 处）：store.js:389 store.js:391 store.js:393 store.js:1454 store.js:1455
// - db.isTransaction（1 处）：store.js:1452
// - PRAGMA（6 处）：store.js:89 store.js:90 store.js:200 store.js:202 backup.js:48 backup.js:69
// - sqlite_master（3 处）：store.js:1449 store.js:1461 backup.js:50
// - VACUUM INTO（1 处）：backup.js:70
// - DatabaseSync（驱动）（5 处）：store.js:33 store.js:84 backup.js:19 backup.js:46 backup.js:67
// （以上是 2026-12 的位置；改了 store.js 之后用 node tools/sqlite-constructs.js --write 重新生成。另外：全部语句用 ? 占位，pg 要改成 $1、$2…；布尔值存成 0/1 整数。）
// SQLITE-LIST-END
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

// setup 以后的几项是“开始的四个问题”（长期打算、家庭类别、条件）。pay 只为旧的客户端保留：永驻体检不再按它判断（缴费记录逐期记）。
// 旧账号的概况里没有新加的键：读出来时用这里的值补上（见 row）。
const EMPTY_PROFILE = { status: 'none', entry: '', addr: '', exp: '', ins: false, age: true, lic: false, pr: false,
  arrive: '', work: '', married: '', hsp: '0', jp: '', pay: true, trips: [],
  setup: '', lifeGoal: '', goalYears: '', spouseKind: '', kids: '', parents: '', job: '', cond: {}, condOn: '',
  // 缴费记录的设置：住在哪个市、住民税怎么交、第一次设置的日子（服务器记）
  city: '', jumin: '', ledgerOn: '',
  // 你最看重什么（多选、有先后，见 validate.PRIORITY_KEYS）：只用来排列比较的顺序
  priorities: [] };

// 验证码错几次作废、每个账号最多留几个找回登录、邮件发送失败后隔多久重试（分钟）
const MAX_ATTEMPTS = 5, MAX_SESSIONS = 10, BACKOFF_MIN = [1, 5, 30, 120, 720];
// 每个账号最多存几期缴费记录（3 种 × 5 年多的每月一期还有余）
const LEDGER_MAX = 800;
const DAY = 24 * 60 * 60 * 1000;
// “资料库暂无”的统计保存 400 天（含今天，日本时间）：更早的删掉
const KB_GAP_DAYS = 400;
const KB_GAP_KEEP_FROM = (ms) => new Date(ms + 9 * 60 * 60 * 1000 - (KB_GAP_DAYS - 1) * DAY).toISOString().slice(0, 10);
// 验证码 10 分钟失效。验证码邮件过了这个时间还没发出去就不再发（发出去也用不了）。
const CODE_TTL_MS = 10 * 60 * 1000;
// 原来的邮箱验证过之后拿到的确认（更换、解除邮箱要用）15 分钟内有效：换绑时还要再收一次新邮箱的验证码，留出时间。
const PROOF_TTL_MS = 15 * 60 * 1000;
// 不用登录就能索取的验证码：找回账号、入驻申请（papply）、服务商领取令牌（pclaim）。
// 谁都能对着一个邮箱点“发送”，所以重新发送不作废旧的，核对时也不看发起的账号。
const UNAUTH_PURPOSES = new Set(['recover', 'papply', 'pclaim']);
// 日历日（YYYY-MM-DD）加减天数，按 UTC 算，和服务器的时区无关
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
// 日本时间的今天
const jstToday = (ms) => new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
// 参考编号、申请编号用的字符：去掉容易看错的 0 O 1 I L
// 保存期限（2026-12-08 负责人决定，docs/handoff/owner-inputs.md；隐私政策第 6 条）。由定时任务调 applyRetention，按批删。
// 操作记录 13 个月；发件箱的地址和正文 30 天（purgeExpired）、整行 13 个月；提醒发送记录到期日以后 13 个月；助手对话 12 个月（按轮）；
// 每个账号每天的 AI 花费 2 天（只用来算当天的额度）；全站每天的 AI 用量 400 天（和账号无关）；
// 咨询（连同回复和行政书士的核对）在最后一次动静（发出、对方回复、改状态如“结束”、核对）之后 24 个月删（“咨询结束后 2 年或删号”）。
const RETENTION = { auditMonths: 13, outboxRowMonths: 13, reminderMonthsAfterDue: 13, chatMonths: 12, aiUserSpendDays: 2, aiUsageDays: 400, inquiryMonths: 24 };
// ms 往前推 n 个月（UTC 的日历月）
const monthsBefore = (ms, n) => { const d = new Date(ms); d.setUTCMonth(d.getUTCMonth() - n); return d.getTime(); };
// 一轮的开头：user 的文字消息（和 assistant.trimHistory 下刀的地方一样）
const isRoundStart = (m) => !!m && m.role === 'user' && typeof m.content === 'string';
const SAFE = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const safeCode = (n) => Array.from(crypto.randomBytes(n), (b) => SAFE[b % SAFE.length]).join('');

// opts.clock：返回毫秒时间的函数，测试里用它拨时间（验证码过期、限流窗口）。
// opts.trace（只给测试用）：trace('begin' | 'commit' | 'rollback') 在最外层事务的开始和结束时调，trace('call', 方法名) 在每次调用对外的接口时调。
// opts.testTx（只给测试用）：对外多一个 _testTx(fn)，在内部事务里调 fn(impl)，用来证明“回调是异步的会被拒绝并回滚”（test/store-async.test.js）。
function createStore(file, opts) {
  const clock = (opts && opts.clock) || (() => Date.now());
  const trace = (opts && typeof opts.trace === 'function') ? opts.trace : null;
  const db = new DatabaseSync(file || ':memory:');
  // 这两项要在建表之前设好。
  // busy_timeout：定时提醒可以由另一个进程跑（npm run remind），对方正在写的时候等一等，不直接报“数据库忙”（建表那一步也要读库，同样会撞上）。
  // secure_delete：删掉的行（邮箱、备注、邮件正文）在文件里用零盖掉，不留在空闲页里。备份文件不归这里管，要按同样的期限清理。
  // opts.busyTimeoutMs 只给测试用（库被别的连接占着时，就绪检查不用等满 10 秒）
  db.exec('PRAGMA busy_timeout = ' + (opts && Number.isInteger(opts.busyTimeoutMs) ? opts.busyTimeoutMs : 10000));
  db.exec('PRAGMA secure_delete = ON');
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
  if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'version')) db.exec('ALTER TABLE users ADD COLUMN version INTEGER NOT NULL DEFAULT 0');
  // 文书准备：咨询带上草稿编号和发出那一刻的快照。旧库没有这两列，打开时补上（旧咨询为空）。
  const cols = (t) => db.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name);
  const icols = cols('inquiries');
  if (!icols.includes('form_draft_id')) db.exec('ALTER TABLE inquiries ADD COLUMN form_draft_id TEXT');
  if (!icols.includes('form_snapshot')) db.exec('ALTER TABLE inquiries ADD COLUMN form_snapshot TEXT');
  if (!cols('form_reviews').includes('attested_at')) db.exec('ALTER TABLE form_reviews ADD COLUMN attested_at TEXT');
  // 事件“我已经办了”的日期（用户自己标的）。旧库没有这一列，打开时补上（旧事件为空）。
  if (!cols('events').includes('done_on')) db.exec('ALTER TABLE events ADD COLUMN done_on TEXT');
  // 助手对话每一轮开始的时间（JSON 数组，和存着的几轮一一对应）和其中最早的一个：对话保存 12 个月，按轮删（applyRetention）。
  // 旧库没有这两列，打开时补上；旧行按最后保存的时间算（没有真实用户，见 docs/TODO.md 第 19 条）。
  const ccols = cols('chat_history');
  if (!ccols.includes('round_times')) db.exec('ALTER TABLE chat_history ADD COLUMN round_times TEXT');
  if (!ccols.includes('oldest_at')) db.exec('ALTER TABLE chat_history ADD COLUMN oldest_at TEXT');
  db.exec('UPDATE chat_history SET oldest_at=updated_at WHERE oldest_at IS NULL');
  // 咨询最后一次动静的时间（发出、回复、改状态、核对文书）：咨询保存到这之后 24 个月（applyRetention）。旧库没有这一列，打开时补上，
  // 按发出时间、最后一条回复、核对记录的更新时间里最晚的一个算。
  if (!cols('inquiries').includes('last_at')) db.exec('ALTER TABLE inquiries ADD COLUMN last_at TEXT');
  db.exec("UPDATE inquiries SET last_at=MAX(created_at, COALESCE((SELECT MAX(r.created_at) FROM replies r WHERE r.inquiry_id=inquiries.id), ''), COALESCE((SELECT f.updated_at FROM form_reviews f WHERE f.inquiry_id=inquiries.id), '')) WHERE last_at IS NULL");
  // 建在补出来的列上的索引：要在补列之后建
  const lateSql = `
    CREATE INDEX IF NOT EXISTS chat_oldest ON chat_history (oldest_at);
    CREATE INDEX IF NOT EXISTS inquiries_last ON inquiries (last_at);
  `;
  db.exec(lateSql);
  const SCHEMA_NAMES = [...(schemaSql + lateSql).matchAll(/CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  const migrated = () => cols('users').includes('version') && ['form_draft_id', 'form_snapshot', 'last_at'].every((c) => cols('inquiries').includes(c)) && cols('form_reviews').includes('attested_at') && cols('events').includes('done_on') && ['round_times', 'oldest_at'].every((c) => cols('chat_history').includes(c));
  const now = () => new Date(clock()).toISOString();
  let txDepth = 0;
  const isoOf = (ms) => new Date(ms).toISOString();
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const newToken = () => crypto.randomBytes(32).toString('base64url');
  const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const row = (u) => u && { id: u.id, createdAt: u.created_at, consentVersion: u.consent_version, profile: Object.assign({}, EMPTY_PROFILE, { cond: {} }, JSON.parse(u.profile)), done: JSON.parse(u.done), plan: JSON.parse(u.plan), auth: JSON.parse(u.auth), version: u.version || 0 };
  // 缴费记录的一行。不带 user_id
  const lrow = (r) => r ? { kind: r.kind, period: r.period, via: r.via, due: r.due || null, dueSrc: r.due_src || null, paidOn: r.paid_on || null, onTime: r.on_time || null, method: r.method || null, receipt: r.receipt || '', backfill: !!r.backfill, updatedAt: r.updated_at } : null;
  // 日语考试的计划和成绩的一行。不带 user_id
  const jsonOr = (t, d) => { try { const v = JSON.parse(t); return v && typeof v === 'object' ? v : d; } catch (e) { return d; } };
  const eprow = (r) => r ? { id: r.id, examId: r.exam_id, sessionId: r.session_id || null, target: r.target || null, dates: jsonOr(r.dates, {}), createdAt: r.created_at, updatedAt: r.updated_at } : null;
  const errow = (r) => r ? { id: r.id, examId: r.exam_id, takenOn: r.taken_on || null, sessionId: r.session_id || null, level: r.level || null, score: r.score == null ? null : r.score, passed: r.passed, certOn: r.cert_on || null, note: r.note || '', applied: !!r.applied, createdAt: r.created_at, updatedAt: r.updated_at } : null;
  const ledgerWrite = (userId, it, had) => {
    const t = now(), v = [it.via, it.due || null, it.due ? (it.dueSrc || null) : null, it.paidOn || null, it.onTime || null, it.method || null, it.receipt || null, it.backfill ? 1 : 0];
    if (had) db.prepare('UPDATE ledger_items SET via=?, due=?, due_src=?, paid_on=?, on_time=?, method=?, receipt=?, backfill=?, updated_at=? WHERE id=?').run(...v, t, had.id);
    else db.prepare('INSERT INTO ledger_items (via, due, due_src, paid_on, on_time, method, receipt, backfill, updated_at, id, user_id, kind, period, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...v, t, crypto.randomUUID(), userId, it.kind, it.period, t);
  };
  // 宽限天数（展示规则用），由 configureListing 设
  const listing = { graceDays: 7 };
  // 审核看到的版本：申请里会公开或会核对的内容加上状态和修改时间的哈希。批准、拒绝、要求修改都要带上它，
  // 管理员看完之后申请人又改过（哪怕时钟没走），就对不上，不会把核对记录记到没人看过的登录番号上。
  const reviewKeyOf = (a) => hash(JSON.stringify([a.status, a.category, a.name, a.address, a.license_no, a.license_body, a.fee_note, a.area, a.langs, a.email, a.terms_version, a.updated_at])).slice(0, 16);
  const arow = (a) => !a ? null : { id: a.id, ref: a.ref, status: a.status, category: a.category, name: a.name, address: a.address, licenseNo: a.license_no || '', licenseBody: a.license_body || '', feeNote: a.fee_note || '', area: a.area || '', langs: a.langs || '', feeModel: a.fee_model, email: a.email, termsVersion: a.terms_version, agreedAt: a.agreed_at, reviewMsg: a.review_msg || '', licenseCheck: a.license_check_method ? { method: a.license_check_method, note: a.license_check_note || '', checkedOn: a.license_checked_on, checkedBy: a.license_checked_by } : null, decidedBy: a.decided_by, decidedAt: a.decided_at, providerId: a.provider_id, createdAt: a.created_at, updatedAt: a.updated_at, reviewKey: reviewKeyOf(a) };
  const irow = (i) => !i ? null : { id: i.id, providerId: i.provider_id, period: i.period, periodStart: i.period_start, periodEnd: i.period_end, plan: i.plan, amountYen: i.amount_yen, taxYen: i.tax_yen, planVersion: i.plan_version, method: i.method, refCode: i.ref_code, status: i.status, issuedAt: i.issued_at, dueDate: i.due_date, paidOn: i.paid_on, paidBy: i.paid_by, paidNote: i.paid_note || '', voidReason: i.void_reason || '' };
  const prow = (p) => p && { id: p.id, name: p.name, category: p.category, area: p.area || '', langs: p.langs || '', feeNote: p.fee_note || '', licenseNo: p.license_no || '', feeModel: p.fee_model, active: !!p.active };
  const log = (userId, action, detail) => db.prepare('INSERT INTO audit (at,user_id,action,detail) VALUES (?,?,?,?)').run(now(), userId || null, action, detail ? JSON.stringify(detail) : null);
  // 限流记录里按这个值（账号、邮箱）记的全部删掉。bucket 是“前缀:哈希”或“前缀:哈希:哈希”
  // 原邮箱的确认（见 createProof）。findProof 只查，useProof 查到就用掉（要在事务里调）。
  const findProof = (userId, action, token, email) => {
    if (typeof token !== 'string' || !token || token.length > 100 || !['change', 'remove'].includes(action)) return null;
    return db.prepare('SELECT id FROM email_challenges WHERE code_hash=? AND purpose=? AND user_id=? AND email=? AND used_at IS NULL AND expires_at>?')
      .get(hash('proof:' + token), 'ok-' + action, userId, email, isoOf(clock())) || null;
  };
  const useProof = (userId, action, token, email) => {
    const r = findProof(userId, action, token, email);
    return !!r && db.prepare('UPDATE email_challenges SET used_at=? WHERE id=? AND used_at IS NULL').run(now(), r.id).changes === 1;
  };
  const dropRate = (v) => db.prepare("DELETE FROM rate_events WHERE bucket LIKE '%:' || ? || '%'").run(hash(v));
  const repliesOf = (id) => db.prepare('SELECT text, created_at AS createdAt FROM replies WHERE inquiry_id=? ORDER BY created_at').all(id);
  // 文书准备
  const drow = (d) => d && { id: d.id, userId: d.user_id, formId: d.form_id, formCheckedOn: d.form_checked_on, vals: JSON.parse(d.vals), judgment: JSON.parse(d.judgment), createdAt: d.created_at, updatedAt: d.updated_at, version: d.version };
  const rrow = (r) => ({ fields: JSON.parse(r.fields), judgment: JSON.parse(r.judgment), note: r.note || '', confirmedAt: r.confirmed_at || null, confirmedBy: r.confirmed_by ? JSON.parse(r.confirmed_by) : null, attestedAt: r.attested_at || null });
  // 咨询列表里的 form（表格名）和 review（确认时间和名称）；快照本身不放进列表
  const touchInquiry = (id) => db.prepare('UPDATE inquiries SET last_at=? WHERE id=?').run(now(), id);
  const inqUser = (id) => { const r = db.prepare('SELECT user_id FROM inquiries WHERE id=?').get(id); return r ? r.user_id : null; };
  const formTag = (q) => {
    const snap = q.snap ? JSON.parse(q.snap) : null; delete q.snap;
    const r = snap ? db.prepare('SELECT confirmed_at, confirmed_by FROM form_reviews WHERE inquiry_id=?').get(q.id) : null;
    return Object.assign(q, { form: snap ? { formId: snap.formId, ja: snap.ja, zh: snap.zh } : null, review: r && r.confirmed_at ? { confirmedAt: r.confirmed_at, by: { name: JSON.parse(r.confirmed_by).name } } : null });
  };

  const impl = {
    EMPTY_PROFILE,
    // ---- 用户 ----
    createUser(consentVersion) {
      const id = crypto.randomUUID(), token = newToken(); // 令牌只在创建时返回一次，库里只存它的哈希
      db.prepare('INSERT INTO users (id,token_hash,created_at,consent_version,consent_at,profile,done,plan,auth) VALUES (?,?,?,?,?,?,?,?,?)').run(id, hash(token), now(), consentVersion || 'test', now(), JSON.stringify(EMPTY_PROFILE), '{}', '{}', JSON.stringify({ mail: false, cal: false, push: false }));
      log(id, 'user.create', { consentVersion: consentVersion || 'test' });
      return Object.assign(this.getUser(id), { token });
    },
    getUser(id) { return row(db.prepare('SELECT * FROM users WHERE id=?').get(id)); },
    // 令牌对得上注册时的令牌，或者对得上这个账号的某个找回登录，都算登录。
    checkToken(id, token) {
      const u = db.prepare('SELECT token_hash FROM users WHERE id=?').get(id);
      if (!u || typeof token !== 'string') return false;
      const h = hash(token);
      if (same(u.token_hash, h)) return true;
      const s = db.prepare('SELECT last_used_at FROM sessions WHERE token_hash=? AND user_id=?').get(h, id);
      if (!s) return false;
      // 最后使用时间只用来给用户看“哪台设备还在用”，一分钟最多写一次
      if (!s.last_used_at || Date.parse(s.last_used_at) < clock() - 60 * 1000) db.prepare('UPDATE sessions SET last_used_at=? WHERE token_hash=?').run(now(), h);
      return true;
    },
    // 条款改版后重新同意：只更新版本和时间
    renewConsent(id, version) {
      db.prepare('UPDATE users SET consent_version=?, consent_at=? WHERE id=?').run(version, now(), id);
      log(id, 'consent.renew', { consentVersion: version });
    },
    // 保存概况、进度等，version 加一，返回新的 version。
    // expected 是调用方读到的 version：传了就只在库里还是这个 version 时才保存（比较和保存是同一条语句），对不上返回 null、什么都不改。
    saveUser(u, action, detail, expected) {
      const vals = [JSON.stringify(u.profile), JSON.stringify(u.done), JSON.stringify(u.plan), JSON.stringify(u.auth), u.id];
      const r = expected == null ? db.prepare('UPDATE users SET profile=?, done=?, plan=?, auth=?, version=version+1 WHERE id=?').run(...vals)
        : db.prepare('UPDATE users SET profile=?, done=?, plan=?, auth=?, version=version+1 WHERE id=? AND version=?').run(...vals, expected);
      if (r.changes !== 1) return null;
      u.version = db.prepare('SELECT version FROM users WHERE id=?').get(u.id).version;
      log(u.id, action, detail);
      return u.version;
    },
    // ---- 助手的对话历史 ----
    // 内容不进留痕；删除账号时一并删掉（deleteUser）。存进来的已经按整轮裁剪过。
    getChat(userId) {
      const r = db.prepare('SELECT messages FROM chat_history WHERE user_id=?').get(userId);
      if (!r) return [];
      try { const m = JSON.parse(r.messages); return Array.isArray(m) ? m : []; } catch (e) { return []; }
    },
    // opts.newRound：这次保存比上次多了一轮（新问的一句）。每一轮开始的时间记在 round_times（和存着的几轮从后往前对齐），
    // 最早的一个记在 oldest_at：保存期限到了按轮删（applyRetention）。缺时间的轮（旧行）按上次保存的时间补。
    // 账号已经删了（例如这一轮回答的中途被删）就不写，返回 false：查和写在同一个方法里，调用方不用先 getUser（换 store-pg 时两次往返之间会插进删除）。
    saveChat(userId, messages, opts) {
      if (!messages || !messages.length) { db.prepare('DELETE FROM chat_history WHERE user_id=?').run(userId); return true; }
      if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) return false;
      const r = db.prepare('SELECT round_times, updated_at FROM chat_history WHERE user_id=?').get(userId);
      const t = now(), n = Math.max(1, messages.filter(isRoundStart).length);
      let times = r ? jsonOr(r.round_times, []) : [];
      if (!Array.isArray(times)) times = [];
      if (opts && opts.newRound) times = times.concat([t]);
      if (times.length < n) times = Array(n - times.length).fill(r ? r.updated_at : t).concat(times);
      times = times.slice(-n);
      db.prepare('INSERT INTO chat_history (user_id, messages, updated_at, round_times, oldest_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET messages=excluded.messages, updated_at=excluded.updated_at, round_times=excluded.round_times, oldest_at=excluded.oldest_at')
        .run(userId, JSON.stringify(messages), t, JSON.stringify(times), times[0]);
    },
    // 测试用：每一轮开始的时间
    chatRoundTimes(userId) { const r = db.prepare('SELECT round_times FROM chat_history WHERE user_id=?').get(userId); return r ? jsonOr(r.round_times, []) : []; },
    clearChat(userId) { return db.prepare('DELETE FROM chat_history WHERE user_id=?').run(userId).changes > 0; },
    // 删除账号：一个事务里删掉全部数据，并把留痕表里这个用户的痕迹抹掉。
    // 留痕只保留“什么时候发生过什么动作”，用户 id 和细节（改了哪些字段、发给了哪家服务商、咨询 id）都清空。
    deleteUser(id) {
      this.tx(() => {
        for (const q of db.prepare('SELECT id FROM inquiries WHERE user_id=?').all(id)) {
          db.prepare('DELETE FROM replies WHERE inquiry_id=?').run(q.id);
          db.prepare('DELETE FROM form_reviews WHERE inquiry_id=?').run(q.id);
          // 服务商回复、核对文书准备时留下的痕迹不带用户 id，但带咨询 id，一并清掉
          db.prepare("UPDATE audit SET detail=NULL WHERE action IN ('inquiry.reply','form.review.save','form.review.confirm','form.review.unconfirm') AND detail=?").run(JSON.stringify({ id: q.id }));
        }
        // 文书准备的草稿和等确认的稿；发出去的快照在 inquiries 那一行里，下面随咨询一起删
        db.prepare('DELETE FROM form_drafts WHERE user_id=?').run(id);
        db.prepare('DELETE FROM form_pending WHERE user_id=?').run(id);
        db.prepare('DELETE FROM inquiries WHERE user_id=?').run(id);
        db.prepare('DELETE FROM events WHERE user_id=?').run(id);
        db.prepare('DELETE FROM done_log WHERE user_id=?').run(id);
        db.prepare('DELETE FROM ledger_items WHERE user_id=?').run(id);
        db.prepare('DELETE FROM exam_plans WHERE user_id=?').run(id);
        db.prepare('DELETE FROM exam_results WHERE user_id=?').run(id);
        db.prepare('DELETE FROM chat_history WHERE user_id=?').run(id);
        db.prepare('DELETE FROM ai_user_spend WHERE user_id=?').run(id);
        // 邮箱、验证码、别的设备的登录、发给这个邮箱的邮件、按这个邮箱和账号记的限流次数，全部删掉
        const em = db.prepare('SELECT email FROM user_emails WHERE user_id=?').get(id);
        const addr = em ? em.email : '';
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        db.prepare('DELETE FROM email_challenges WHERE user_id=?').run(id);
        db.prepare('DELETE FROM outbox WHERE user_id=?').run(id);
        // 按地址删的只在有地址时做：发完或不用发的邮件记录地址是空的，不能因为这个账号没绑邮箱就把别人的记录一起删掉
        if (addr) {
          db.prepare('DELETE FROM email_challenges WHERE email=?').run(addr);
          db.prepare('DELETE FROM outbox WHERE to_addr=?').run(addr);
        }
        db.prepare('DELETE FROM user_emails WHERE user_id=?').run(id);
        db.prepare('DELETE FROM reminder_sends WHERE user_id=?').run(id);
        for (const v of [id].concat(addr ? [addr] : [])) dropRate(v);
        db.prepare('DELETE FROM users WHERE id=?').run(id);
        db.prepare('UPDATE audit SET user_id=NULL, detail=NULL WHERE user_id=?').run(id);
        log(null, 'user.delete');
      });
    },
    // ---- 事务：fn 里的几次写入要么都成，要么都不成 ----
    // 可以套用：已经在 tx 里时直接执行（日语考试的“记结果并改我的情况”在外层开事务，里面的增删改也各自用 tx）
    // 只在本文件里用（不对外）。回调必须完全同步：返回了 Promise（async 函数、里面有 await）就回滚并抛错，见文件开头第 3 条。
    tx(fn) {
      const notAsync = (r) => { if (r && typeof r.then === 'function') throw new Error('store.tx：事务回调不能是异步的（不能 await、不能返回 Promise）'); return r; };
      if (txDepth > 0) { txDepth++; try { return notAsync(fn()); } finally { txDepth--; } }
      db.exec('BEGIN IMMEDIATE'); txDepth = 1;
      if (trace) trace('begin');
      try { const r = notAsync(fn()); txDepth = 0; db.exec('COMMIT'); if (trace) trace('commit'); return r; } catch (e) {
        txDepth = 0;
        try { db.exec('ROLLBACK'); } catch (e2) { /* 事务已经不在了 */ }
        if (trace) trace('rollback');
        throw e;
      }
    },
    // ---- 别的设备的登录 ----
    // 找回账号时发一个新令牌（只返回这一次，库里存哈希）。注册时的令牌不动，原来的设备不掉线。
    createSession(userId, via) {
      const token = newToken();
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run(hash(token), userId, now(), null, via);
      // 一个账号最多留 MAX_SESSIONS 个找回登录，多出来的把最早的去掉
      db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?)').run(userId, userId, MAX_SESSIONS);
      log(userId, 'session.recover');
      return token;
    },
    // 发请求的这个令牌是怎么来的：{ via: 'signup' 或 'recover', createdAt }。对不上返回 null。
    sessionOf(userId, token) {
      const u = db.prepare('SELECT token_hash, created_at FROM users WHERE id=?').get(userId);
      if (!u || typeof token !== 'string') return null;
      const h = hash(token);
      if (same(u.token_hash, h)) return { via: 'signup', createdAt: u.created_at };
      const s = db.prepare('SELECT via, created_at FROM sessions WHERE token_hash=? AND user_id=?').get(h, userId);
      return s ? { via: s.via, createdAt: s.created_at } : null;
    },
    // 列出这个账号的登录。current 标出发请求的这一个。不返回令牌和哈希。
    listSessions(userId, token) {
      const u = db.prepare('SELECT token_hash, created_at FROM users WHERE id=?').get(userId);
      if (!u) return [];
      const h = typeof token === 'string' ? hash(token) : '';
      const out = u.token_hash.startsWith('revoked:') ? [] : [{ createdAt: u.created_at, lastUsedAt: null, via: 'signup', current: same(u.token_hash, h) }];
      for (const s of db.prepare('SELECT token_hash, created_at, last_used_at, via FROM sessions WHERE user_id=? ORDER BY created_at, rowid').all(userId)) out.push({ createdAt: s.created_at, lastUsedAt: s.last_used_at, via: s.via, current: same(s.token_hash, h) });
      return out;
    },
    // 让其他设备退出登录：只留下发请求的这个令牌。返回退出了几个。
    revokeOtherSessions(userId, token) {
      const u = db.prepare('SELECT token_hash FROM users WHERE id=?').get(userId);
      if (!u || typeof token !== 'string') return 0;
      const h = hash(token);
      return this.tx(() => {
        let n = db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(userId, h).changes;
        // 发请求的不是注册时的令牌：把注册时的令牌换成一个谁也用不了的值
        if (!same(u.token_hash, h) && !u.token_hash.startsWith('revoked:')) { db.prepare('UPDATE users SET token_hash=? WHERE id=?').run('revoked:' + newToken(), userId); n++; }
        log(userId, 'session.revoke', { count: n });
        return n;
      });
    },
    // ---- 邮箱 ----
    getEmail(userId) {
      const r = db.prepare('SELECT email, verified_at, remind_opt_in_at FROM user_emails WHERE user_id=?').get(userId);
      return r ? { email: r.email, verifiedAt: r.verified_at, remindOptIn: !!r.remind_opt_in_at } : null;
    },
    userByEmail(email) { const r = db.prepare('SELECT user_id FROM user_emails WHERE email=?').get(email); return r ? r.user_id : null; },
    // 绑定（换绑时替换原来的）。邮箱已经绑在别的账号上时返回 false，什么都不改。留痕里不写邮箱。
    // notice：{ subject, body }，换了邮箱时发给原来那个邮箱的告知（不传就不发）。
    // proof：账号上已经绑着邮箱时必须有，是原来的邮箱验证过“更换”之后拿到的确认（createProof），在同一个事务里用掉；
    //   没有、不对、过期、用过、不是这个账号或不是现在这个邮箱的，返回 false，什么都不改。
    bindEmail(userId, email, consentVersion, notice, proof) {
      const owner = this.userByEmail(email);
      if (owner && owner !== userId) return false;
      return this.tx(() => {
        const old = db.prepare('SELECT email FROM user_emails WHERE user_id=?').get(userId);
        if (old && !useProof(userId, 'change', proof, old.email)) return false;
        if (old && old.email !== email) this.forgetAddress(userId, old.email, notice);
        if (old && old.email === email) db.prepare('UPDATE user_emails SET verified_at=?, consent_version=? WHERE user_id=?').run(now(), consentVersion, userId); // 同一个邮箱再验证一次：其他设置不动
        else {
          db.prepare('DELETE FROM user_emails WHERE user_id=?').run(userId);
          db.prepare('INSERT INTO user_emails VALUES (?,?,?,?,?,?,?)').run(userId, email, now(), consentVersion, null, newToken(), null);
        }
        log(userId, 'email.bind');
        return true;
      });
    },
    // 一个邮箱不再属于这个账号（换绑、解除）时清理：验证码、发完的邮件记录、按它记的限流次数都删掉，排着队的提醒邮件不发。
    // 还没发出去的通知（例如“有新设备登录”）照发，再加一封 notice 告知“邮箱已更换或解除”：
    // 这几封记为 last，发出或放弃后立即清掉地址和正文。原来的邮箱因此一定会收到消息，不会被人悄悄换掉。
    forgetAddress(userId, addr, notice) {
      db.prepare('DELETE FROM email_challenges WHERE email=?').run(addr);
      this.dropReminderMails(userId, '邮箱已更换或解除');
      db.prepare("DELETE FROM outbox WHERE to_addr=? AND (status<>'queued' OR kind='code')").run(addr);
      db.prepare("UPDATE outbox SET kind='last' WHERE to_addr=? AND status='queued'").run(addr);
      if (notice) {
        db.prepare('INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at) VALUES (?,?,?,?,?,?,NULL,?,0,?,NULL,?,NULL)')
          .run(crypto.randomUUID(), userId, 'last', addr, notice.subject, notice.body, 'queued', now(), now());
      }
      dropRate(addr);
    },
    // 解除绑定：邮箱、没用完的验证码、发给这个邮箱的邮件记录一并删掉（最后一封告知发出后也清掉）。账号还在。
    // proof：原来的邮箱验证过“解除”之后拿到的确认，在同一个事务里用掉。绑着邮箱而确认不对时返回 false，什么都不改。
    removeEmail(userId, notice, proof) {
      return this.tx(() => {
        const old = db.prepare('SELECT email FROM user_emails WHERE user_id=?').get(userId);
        if (old && !useProof(userId, 'remove', proof, old.email)) return false;
        db.prepare('DELETE FROM email_challenges WHERE user_id=?').run(userId); // 这个账号正在绑定别的邮箱的验证码也作废
        if (!old) return false;
        this.forgetAddress(userId, old.email, notice);
        db.prepare("DELETE FROM outbox WHERE user_id=? AND kind='code'").run(userId);
        db.prepare('DELETE FROM user_emails WHERE user_id=?').run(userId);
        log(userId, 'email.remove');
        return true;
      });
    },
    // ---- 提醒邮件：开关、退订、去重账本 ----
    // 打开或关掉提醒邮件。没有绑定邮箱时返回 false。
    setRemindOptIn(userId, on) {
      const r = db.prepare('UPDATE user_emails SET remind_opt_in_at=? WHERE user_id=?').run(on ? now() : null, userId);
      if (r.changes !== 1) return false;
      // 关掉时，还在排队的提醒邮件不再发
      if (!on) this.dropReminderMails(userId, '已关闭提醒');
      log(userId, 'email.remind', { on: !!on });
      return true;
    },
    // 凭邮件里的退订令牌关掉提醒，不用登录。令牌不存在、已经关掉的，什么都不改；返回有没有改动（接口不把它告诉对方）。
    unsubscribeByToken(token) {
      const r = typeof token === 'string' && token ? db.prepare('SELECT user_id FROM user_emails WHERE unsub_token=? AND remind_opt_in_at IS NOT NULL').get(token) : null;
      if (!r) return false;
      return this.tx(() => {
        db.prepare('UPDATE user_emails SET remind_opt_in_at=NULL WHERE user_id=?').run(r.user_id);
        this.dropReminderMails(r.user_id, '已退订');
        log(r.user_id, 'email.unsubscribe');
        return true;
      });
    },
    // 定时任务用：同意收提醒、邮箱没有退信的账号
    remindableUsers() { return db.prepare('SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL').all().map((r) => r.user_id); },
    // 发提醒邮件要用的收件信息。没开提醒、退信了的返回 null。
    remindTarget(userId) {
      const r = db.prepare('SELECT email, unsub_token FROM user_emails WHERE user_id=? AND remind_opt_in_at IS NOT NULL AND bounced_at IS NULL').get(userId);
      return r ? { email: r.email, unsubToken: r.unsub_token } : null;
    },
    // 占下“这条提醒、这个到期日、这一档”。占到了返回 true（只有这一次会是 true），已经有人占过返回 false。
    claimReminder(userId, rkey, due, stage, status) {
      return db.prepare('INSERT OR IGNORE INTO reminder_sends (user_id,rkey,due,stage,status,outbox_id,created_at) VALUES (?,?,?,?,?,NULL,?)').run(userId, rkey, due, stage, status, now()).changes === 1;
    },
    // 把刚占下的几条记到同一封邮件名下
    attachReminders(userId, items, outboxId) {
      for (const it of items) db.prepare("UPDATE reminder_sends SET outbox_id=? WHERE user_id=? AND rkey=? AND due=? AND stage=?").run(outboxId, userId, it.rkey, it.due, it.stage);
    },
    // 一封提醒邮件里有哪几条
    remindersOfMail(outboxId) { return db.prepare('SELECT rkey, due, stage FROM reminder_sends WHERE outbox_id=?').all(outboxId); },
    // 账本（测试和排查用）
    listReminderSends(userId) { return db.prepare('SELECT rkey, due, stage, status, outbox_id AS outboxId FROM reminder_sends WHERE user_id=? ORDER BY due, stage DESC, rkey').all(userId); },
    // 用户关掉提醒、退订、换掉或解除邮箱：还在排队的提醒邮件不发了，清掉正文和地址，记为 dropped。
    // 账本里这几条（从没发出去过）直接删掉，不记成 dropped：用户马上又打开提醒的话，这一档还能重新排上，不会白白少一封。
    dropReminderMails(userId, why) {
      for (const r of db.prepare("SELECT id FROM outbox WHERE user_id=? AND kind='reminder' AND status='queued'").all(userId)) {
        db.prepare("DELETE FROM reminder_sends WHERE outbox_id=? AND status='queued'").run(r.id);
        this.dropMail(r.id, why);
      }
    },
    // ---- 验证码 ----
    // code 为空时存一个谁也猜不到的哈希：这行验证码永远验不过（邮箱没绑定过、或已绑在别的账号上时用）。
    // purpose：bind（绑定新邮箱）、recover（找回）、old-change / old-remove（更换、解除之前验证原来的邮箱）。
    // 重新发送时作废旧验证码，只限“同一个账号发起的同一种”（绑定、验证原邮箱）。找回是不登录的，谁都能对着一个邮箱点“发送”：
    // 要是新的一发就作废旧的，知道邮箱的人就能让本人手里的验证码一直失效。所以找回的验证码各自有效到过期或用掉（一个邮箱能同时有几个，由发送的限流管住）。
    createChallenge(c, ttlMs) {
      const id = crypto.randomUUID(), t = clock();
      if (!UNAUTH_PURPOSES.has(c.purpose) && c.userId) db.prepare('UPDATE email_challenges SET used_at=? WHERE used_at IS NULL AND purpose=? AND user_id=?').run(isoOf(t), c.purpose, c.userId);
      db.prepare('INSERT INTO email_challenges (id,purpose,user_id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES (?,?,?,?,?,0,?,NULL,?)')
        .run(id, c.purpose, c.userId || null, c.email, hash(id + ':' + (c.code || newToken())), isoOf(t + ttlMs), isoOf(t));
      return id;
    },
    // 核对验证码。对了返回 { userId, email } 并作废这一行；其余情况（没有这一行、用途不对、不是这个账号的、过期、用过、错满次数、验证码不对）一律返回 null。
    // 每次核对先记一次尝试，再比较，所以同时发来的多个请求也超不过次数。次数记在这一行验证码上：别人不知道这一行的 id，耗不掉它的次数。
    verifyChallenge(id, purpose, code, userId) {
      const t = isoOf(clock());
      const hit = db.prepare('UPDATE email_challenges SET attempts=attempts+1 WHERE id=? AND purpose=? AND used_at IS NULL AND expires_at>? AND attempts<?').run(String(id), purpose, t, MAX_ATTEMPTS).changes === 1;
      const c = db.prepare('SELECT user_id, email, code_hash FROM email_challenges WHERE id=?').get(String(id));
      // 没有这一行时也做一次同样的比较
      const ok = same(c ? c.code_hash : hash('none'), hash(String(id) + ':' + String(code)));
      if (!hit || !c || !ok) return null;
      if (!UNAUTH_PURPOSES.has(purpose) && c.user_id !== userId) return null; // 绑定、验证原邮箱：只能是发起的那个账号
      if (db.prepare('UPDATE email_challenges SET used_at=? WHERE id=? AND used_at IS NULL').run(t, String(id)).changes !== 1) return null;
      // 用掉一个之后，同一用途、同一邮箱（绑定时还要同一账号）其余没用的一并作废
      db.prepare("UPDATE email_challenges SET used_at=? WHERE used_at IS NULL AND purpose=? AND email=? AND (purpose IN ('recover','papply','pclaim') OR user_id=?)").run(t, purpose, c.email, c.user_id || '');
      return { userId: c.user_id, email: c.email };
    },
    // ---- 原邮箱的确认 ----
    // 原来的邮箱验证过之后发一个确认（32 字节随机，只返回这一次，库里存哈希），存在验证码表里，purpose 是 ok-change 或 ok-remove。
    // 凭它才能更换（action 'change'）或解除（'remove'）现在这个邮箱；只能用一次，ttlMs 后失效。邮箱换掉、解除、账号删掉时随验证码一起删。
    createProof(userId, email, action, ttlMs) {
      const token = newToken(), t = clock();
      return this.tx(() => {
        db.prepare('UPDATE email_challenges SET used_at=? WHERE used_at IS NULL AND purpose=? AND user_id=?').run(isoOf(t), 'ok-' + action, userId);
        db.prepare('INSERT INTO email_challenges (id,purpose,user_id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES (?,?,?,?,?,0,?,NULL,?)')
          .run(crypto.randomUUID(), 'ok-' + action, userId, email, hash('proof:' + token), isoOf(t + ttlMs), isoOf(t));
        log(userId, 'email.confirm', { action });
        return token;
      });
    },
    // 确认还能不能用（不用掉）：是这个账号的、这种操作的、没过期、没用过，而且验证的就是账号现在绑着的邮箱。
    proofOk(userId, action, token) {
      const cur = db.prepare('SELECT email FROM user_emails WHERE user_id=?').get(userId);
      return !!cur && !!findProof(userId, action, token, cur.email);
    },
    // ---- 入驻申请的确认 ----
    // 用 papply 验证码验证过申请人的邮箱之后发一个确认（32 字节随机，只返回这一次，库里存哈希），凭它查看、修改（要求修改时）、撤回这一份申请。
    // ttlMs 内可以用多次（改完再撤回不用再收一次验证码）；存在验证码表里，purpose 是 ok-papply。
    createApplyProof(appId, email, ttlMs) {
      const token = newToken(), t = clock();
      db.prepare('INSERT INTO email_challenges (id,purpose,user_id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES (?,?,?,?,?,0,?,NULL,?)')
        .run(crypto.randomUUID(), 'ok-papply', appId, email, hash('proof:' + token), isoOf(t + ttlMs), isoOf(t));
      return token;
    },
    applyProofOk(appId, token) {
      if (typeof token !== 'string' || !token || token.length > 100) return false;
      const a = db.prepare('SELECT email FROM provider_applications WHERE id=?').get(String(appId));
      return !!a && !!db.prepare("SELECT 1 FROM email_challenges WHERE code_hash=? AND purpose='ok-papply' AND user_id=? AND email=? AND expires_at>?").get(hash('proof:' + token), String(appId), a.email, isoOf(clock()));
    },
    // ---- 限流 ----
    // rules：[{ key, max, windowMs }]，key 的冒号后面是哈希（不放来源地址和邮箱的原文）。
    // 任何一条满了就返回还要等多少秒，这次不计数；都没满才给每个 key 记一次，返回 0。
    hit(rules) {
      const wait = this.peek(rules);
      if (wait) return wait;
      const t = clock();
      for (const k of new Set(rules.map((r) => r.key))) db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?,?)').run(k, t);
      return 0;
    },
    // 只看不记：有哪条满了就返回要等的秒数，否则 0。用来分清是哪一组满了（hit 是同步的，看完紧接着 hit 中间不会插进别的请求）
    peek(rules) {
      const t = clock(); let wait = 0;
      for (const r of rules) {
        const q = db.prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_events WHERE bucket=? AND at>?').get(r.key, t - r.windowMs);
        if (q.n >= r.max) wait = Math.max(wait, Math.max(1, Math.ceil((q.first + r.windowMs - t) / 1000)));
      }
      return wait;
    },
    // 几个值各自哈希后用冒号连起来（例如 来源地址 + 邮箱）；删除账号、解除邮箱时按其中一段找出来删掉
    rateKey(prefix, ...values) { return prefix + ':' + values.map((v) => hash(String(v))).join(':'); },
    // ---- 发件箱 ----
    enqueueMail(m) {
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at) VALUES (?,?,?,?,?,?,?,?,0,?,NULL,?,NULL)')
        .run(id, m.userId || null, m.kind, m.to, m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, 'queued', now(), now());
      return id;
    },
    // 不是邮件的占位行。找回账号时邮箱没绑定过就不发邮件，但发邮件那一步要写几次库、会占住进程几毫秒，
    // 外面的人紧跟着再发一个请求就能量出来“这个邮箱绑定过”。所以没绑定过时也排一行占位，发送那一步对它做同样多的读写，然后删掉。
    enqueuePad() {
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at) VALUES (?,?,?,?,?,?,?,?,0,?,NULL,?,NULL)')
        .run(id, null, 'pad', '', '', '', null, 'queued', now(), now());
      return id;
    },
    finishPad(id) {
      this.tx(() => {
        db.prepare('SELECT kind FROM outbox WHERE id=?').get(id);
        db.prepare("DELETE FROM outbox WHERE id=? AND kind='pad'").run(id);
        db.prepare("UPDATE reminder_sends SET status='sent' WHERE outbox_id=?").run(id);
      });
    },
    // 验证码过期以后，还没发出去的验证码邮件不再发：记为 dropped，清掉正文和地址
    dropStaleCodes() {
      db.prepare("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error='验证码已过期' WHERE kind='code' AND status='queued' AND created_at<=?").run(isoOf(clock() - CODE_TTL_MS));
    },
    // 取出一封到时间该发的邮件（没有就返回 null），并把它的下次重试时间先推后 leaseMs（默认 10 分钟，要比发一封最慢的情况长）。
    // 一封一封地占：占下之后马上就发，所以这一轮发得再久，排在后面的邮件也不会因为“占得太久”被另一个进程再发一遍；
    // 发到一半进程退出的，过了这段时间会再试。
    claimNext(leaseMs) {
      this.dropStaleCodes();
      const t = now(), later = isoOf(clock() + (leaseMs || 10 * 60 * 1000));
      for (;;) {
        const r = db.prepare("SELECT id, user_id AS userId, kind, to_addr AS \"to\", subject, body, headers FROM outbox WHERE status='queued' AND next_try_at<=? ORDER BY next_try_at, created_at, rowid LIMIT 1").get(t);
        if (!r) return null;
        // 别的进程刚好先占了这一封：再取下一封
        if (db.prepare("UPDATE outbox SET next_try_at=? WHERE id=? AND status='queued' AND next_try_at<=?").run(later, r.id, t).changes === 1) return Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null });
      }
    },
    // blankCode：真实发信时，验证码邮件发完就把正文和收件地址清掉。发给已换掉的邮箱的最后一封（last）不管哪种发件方式都清。
    markSent(id, blankCode) {
      this.tx(() => {
        const r = db.prepare('SELECT kind FROM outbox WHERE id=?').get(id);
        const blank = r && (r.kind === 'last' || (blankCode && r.kind === 'code'));
        db.prepare("UPDATE outbox SET status='sent', sent_at=?, tries=tries+1, next_try_at=NULL, last_error=NULL" + (blank ? ", body='', to_addr=''" : '') + ' WHERE id=?').run(now(), id);
        db.prepare("UPDATE reminder_sends SET status='sent' WHERE outbox_id=?").run(id);
      });
    },
    // 发之前发现不该发了（已办完、已退订、邮箱换了）：不发，清掉正文和地址，只留一条记录
    dropMail(id, why) {
      db.prepare("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error=? WHERE id=? AND status='queued'").run(String(why || '').slice(0, 300), id);
      db.prepare("UPDATE reminder_sends SET status='dropped' WHERE outbox_id=? AND status='queued'").run(id);
    },
    // 发之前按最新情况重写了标题和正文
    updateMail(id, m) { db.prepare('UPDATE outbox SET subject=?, body=?, headers=? WHERE id=?').run(m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, id); },
    // 发送失败：1 分钟、5 分钟、30 分钟、2 小时、12 小时后各重试一次，第 5 次重试还失败就记为 failed，不再发
    markFailed(id, err) {
      const r = db.prepare('SELECT tries, kind FROM outbox WHERE id=?').get(id); if (!r) return;
      const tries = r.tries + 1, giveUp = tries > BACKOFF_MIN.length;
      db.prepare('UPDATE outbox SET status=?, tries=?, next_try_at=?, last_error=? WHERE id=?').run(giveUp ? 'failed' : 'queued', tries, giveUp ? null : isoOf(clock() + BACKOFF_MIN[tries - 1] * 60 * 1000), String(err).slice(0, 300), id);
      if (giveUp) db.prepare("UPDATE reminder_sends SET status='failed' WHERE outbox_id=?").run(id);
      // 放弃的验证码邮件、发给已换掉的邮箱的最后一封：地址和正文不留
      if (giveUp && (r.kind === 'code' || r.kind === 'last')) db.prepare("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE id=?").run(id);
    },
    // 测试、本地开发和运维排查用。f：{ status, to }
    listOutbox(f) {
      f = f || {};
      return db.prepare('SELECT id, user_id AS userId, kind, to_addr AS "to", subject, body, headers, status, tries, next_try_at AS nextTryAt, last_error AS lastError, created_at AS createdAt, sent_at AS sentAt FROM outbox WHERE kind<>\'pad\' ORDER BY created_at, rowid').all()
        .filter((r) => (!f.status || r.status === f.status) && (!f.to || r.to === f.to)).map((r) => Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null }));
    },
    // 定期清理：验证码过期 24 小时后删掉；限流记录留 24 小时；验证码邮件的正文 1 小时后清空（还在排队的不清空，过期就整封不发了）；
    // 发完或失败的邮件 30 天后清掉正文和收件地址，只留“发过一封什么类型的邮件”。
    purgeExpired() {
      const t = clock();
      db.prepare('DELETE FROM email_challenges WHERE expires_at<?').run(isoOf(t - DAY));
      db.prepare('DELETE FROM rate_events WHERE at<?').run(t - DAY);
      this.dropStaleCodes();
      db.prepare("UPDATE outbox SET body='' WHERE kind='code' AND status<>'queued' AND body<>'' AND created_at<?").run(isoOf(t - 60 * 60 * 1000));
      db.prepare("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE status<>'queued' AND to_addr<>'' AND created_at<?").run(isoOf(t - 30 * DAY));
      // 助手写的、等用户确认的稿 24 小时后删掉
      db.prepare('DELETE FROM form_pending WHERE created_at<?').run(isoOf(t - DAY));
      // 被拒绝、撤回的入驻申请 90 天后整行删掉（邮箱、地址、理由都不留）
      db.prepare("DELETE FROM provider_applications WHERE status IN ('rejected','withdrawn') AND updated_at<?").run(isoOf(t - 90 * DAY));
      // “资料库暂无”的按天统计保存 400 天（按日本时间的日期）
      db.prepare('DELETE FROM kb_gaps WHERE day<?').run(KB_GAP_KEEP_FROM(t));
    },
    // 保存期限（RETENTION，见文件开头）。按批删：每批最多 batch 行、一个短事务，一次最多 maxBatches 批（删不完的下一轮接着删），
    // 不会一次锁住库很久。由定时任务（npm start 的每分钟一轮，或 npm run jobs）调；返回每种删了几行（不带内容）。
    applyRetention(o) {
      o = o || {};
      const batch = o.batch || 500, maxBatches = o.maxBatches || 20, t = clock();
      const iso = (ms) => isoOf(ms), day = (ms) => jstToday(ms);
      const del = (sql, ...args) => {
        let n = 0;
        for (let i = 0; i < maxBatches; i++) { const c = db.prepare(sql).run(...args, batch).changes; n += c; if (c < batch) break; }
        return n;
      };
      const chatCut = iso(monthsBefore(t, RETENTION.chatMonths));
      const out = {
        audit: del('DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at<? LIMIT ?)', iso(monthsBefore(t, RETENTION.auditMonths))),
        // 还在排队的不删（照常发或放弃之后再按期限删）
        outbox: del("DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE created_at<? AND status<>'queued' LIMIT ?)", iso(monthsBefore(t, RETENTION.outboxRowMonths))),
        // 到期日（日本时间的日历日）以后 13 个月：这一档早就不会再发，去重用不上了
        reminderSends: del('DELETE FROM reminder_sends WHERE rowid IN (SELECT rowid FROM reminder_sends WHERE due<? LIMIT ?)', day(monthsBefore(t, RETENTION.reminderMonthsAfterDue))),
        // 助手对话：最后一次对话已经超过 12 个月的整行删掉；还在用的，删掉超过 12 个月的那几轮
        chat: del('DELETE FROM chat_history WHERE user_id IN (SELECT user_id FROM chat_history WHERE updated_at<? LIMIT ?)', chatCut),
        chatRounds: 0,
        aiUserSpend: del('DELETE FROM ai_user_spend WHERE rowid IN (SELECT rowid FROM ai_user_spend WHERE day<? LIMIT ?)', day(t - (RETENTION.aiUserSpendDays - 1) * DAY)),
        aiUsage: del('DELETE FROM ai_usage WHERE rowid IN (SELECT rowid FROM ai_usage WHERE day<? LIMIT ?)', day(t - (RETENTION.aiUsageDays - 1) * DAY)),
        inquiries: 0
      };
      // 咨询：最后一次动静之后 24 个月，连同回复和行政书士的核对一起删（一批一个事务）。用户和服务商两边都看不到了；
      // 操作记录里带咨询 id 的几条只留 13 个月，早就删掉了。
      const inqCut = iso(monthsBefore(t, RETENTION.inquiryMonths));
      for (let i = 0; i < maxBatches; i++) {
        const ids = db.prepare('SELECT id FROM inquiries WHERE last_at<? LIMIT ?').all(inqCut, batch).map((r) => r.id);
        this.tx(() => {
          for (const id of ids) {
            db.prepare('DELETE FROM replies WHERE inquiry_id=?').run(id);
            db.prepare('DELETE FROM form_reviews WHERE inquiry_id=?').run(id);
            db.prepare('DELETE FROM inquiries WHERE id=?').run(id);
          }
        });
        out.inquiries += ids.length;
        if (ids.length < batch) break;
      }
      for (let i = 0; i < maxBatches; i++) {
        const rows = db.prepare('SELECT user_id, messages, round_times FROM chat_history WHERE oldest_at<? LIMIT ?').all(chatCut, batch);
        this.tx(() => {
          for (const r of rows) {
            let ms; try { ms = JSON.parse(r.messages); } catch (e) { ms = []; }
            if (!Array.isArray(ms)) ms = [];
            const starts = []; ms.forEach((m, k) => { if (isRoundStart(m)) starts.push(k); });
            let times = jsonOr(r.round_times, []); if (!Array.isArray(times)) times = [];
            // 对不上的（缺时间）按“最早的那几轮”补成过期，宁可多删
            if (times.length < starts.length) times = Array(starts.length - times.length).fill('').concat(times);
            times = times.slice(-starts.length);
            const keep = times.findIndex((x) => typeof x === 'string' && x >= chatCut);
            if (keep < 0 || !starts.length) { db.prepare('DELETE FROM chat_history WHERE user_id=?').run(r.user_id); out.chatRounds++; continue; }
            const kept = times.slice(keep);
            db.prepare('UPDATE chat_history SET messages=?, round_times=?, oldest_at=? WHERE user_id=?').run(JSON.stringify(ms.slice(starts[keep])), JSON.stringify(kept), kept[0], r.user_id);
            out.chatRounds++;
          }
        });
        if (rows.length < batch) break;
      }
      return out;
    },
    // ---- 助手的用量和花费（src/aicost.js；不存对话内容） ----
    // 一次对话（含工具循环里的几次请求）用完以后记一笔：按天和模型合计（ai_usage），并记到这个账号当天的花费上（ai_user_spend）。
    // userId 为空、或账号已经删了（这一轮回答的中途被删）时只记全站的：账号在不在由这里在同一个事务里查，调用方不用先 getUser。costMicro 是百万分之一美元（整数）。
    recordAiUsage(userId, day, model, u, costMicro, downgraded) {
      const n = (k) => (u && Number.isFinite(u[k]) ? Math.max(0, Math.round(u[k])) : 0), c = Math.max(0, Math.round(costMicro || 0)), t = now();
      this.tx(() => {
        db.prepare('INSERT INTO ai_usage (day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded, created_at) VALUES (?,?,1,?,?,?,?,?,?,?,?) ' +
          'ON CONFLICT (day, model) DO UPDATE SET chats=chats+1, requests=requests+excluded.requests, input_tokens=input_tokens+excluded.input_tokens, output_tokens=output_tokens+excluded.output_tokens, ' +
          'cache_write_tokens=cache_write_tokens+excluded.cache_write_tokens, cache_read_tokens=cache_read_tokens+excluded.cache_read_tokens, cost_micro=cost_micro+excluded.cost_micro, downgraded=downgraded+excluded.downgraded')
          .run(day, String(model).slice(0, 80), n('requests'), n('input_tokens'), n('output_tokens'), n('cache_creation_input_tokens'), n('cache_read_input_tokens'), c, downgraded ? 1 : 0, t);
        if (userId && db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) db.prepare('INSERT INTO ai_user_spend (user_id, day, cost_micro, chats, created_at) VALUES (?,?,?,1,?) ON CONFLICT (user_id, day) DO UPDATE SET cost_micro=cost_micro+excluded.cost_micro, chats=chats+1').run(userId, day, c, t);
      });
    },
    // 全站这一天、这个月（monthStart 到 day）花了多少；userId 给了的话再加这个账号这一天的。都是百万分之一美元。
    aiSpend(day, monthStart, userId) {
      const sum = (sql, ...a) => (db.prepare(sql).get(...a) || {}).n || 0;
      return {
        day: sum('SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day=?', day),
        month: sum('SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day>=? AND day<=?', monthStart, day),
        user: userId ? sum('SELECT cost_micro AS n FROM ai_user_spend WHERE user_id=? AND day=?', userId, day) : 0
      };
    },
    listAiUsage(from, to) {
      return db.prepare('SELECT day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded FROM ai_usage WHERE day>=? AND day<=? ORDER BY day DESC, model').all(from, to)
        .map((r) => ({ day: r.day, model: r.model, chats: r.chats, requests: r.requests, inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheWriteTokens: r.cache_write_tokens, cacheReadTokens: r.cache_read_tokens, costMicro: r.cost_micro, downgraded: r.downgraded }));
    },
    // ---- “资料库暂无”的按天统计（kb_gaps）：只有日期、类别、节点编号和次数 ----
    bumpKbGap(day, category, nodes) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^[A-G?]$/.test(category) || typeof nodes !== 'string' || !/^([0-6]-\d{1,2}(,[0-6]-\d{1,2}){0,9})?$/.test(nodes)) throw new Error('kb_gaps 的值不对');
      db.prepare('INSERT INTO kb_gaps (day, category, nodes, n) VALUES (?,?,?,1) ON CONFLICT (day, category, nodes) DO UPDATE SET n=n+1').run(day, category, nodes);
    },
    listKbGaps(from, to) { return db.prepare('SELECT day, category, nodes, n FROM kb_gaps WHERE day>=? AND day<=? ORDER BY day DESC, category, nodes').all(from, to).map((r) => ({ day: r.day, category: r.category, nodes: r.nodes, n: r.n })); },
    // 测试用：每张新表里和这个账号、这个邮箱有关的行数
    emailFootprint(userId, email) {
      const n = (sql, ...a) => db.prepare(sql).get(...a).n;
      return {
        sessions: n('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?', userId),
        emails: n('SELECT COUNT(*) AS n FROM user_emails WHERE user_id=? OR email=?', userId, email || ''),
        challenges: n('SELECT COUNT(*) AS n FROM email_challenges WHERE user_id=? OR email=?', userId, email || ''),
        outbox: n('SELECT COUNT(*) AS n FROM outbox WHERE user_id=? OR to_addr=?', userId, email || ''),
        reminders: n('SELECT COUNT(*) AS n FROM reminder_sends WHERE user_id=?', userId),
        rate: n("SELECT COUNT(*) AS n FROM rate_events WHERE bucket LIKE '%:' || ? || '%' OR bucket LIKE '%:' || ? || '%'", hash(userId), hash(email || '\0'))
      };
    },
    // ---- 事件 ----
    // max：给了就在同一个方法里先数再写（满了抛 409），并发的请求也超不过
    addEvent(userId, ev, max) {
      if (max && this.countEvents(userId) >= max) throw Object.assign(new Error('记录的事件已经有 ' + max + ' 条了，请先删掉不需要的再记'), { status: 409 });
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO events (id, user_id, type, date, note, created_at) VALUES (?,?,?,?,?,?)').run(id, userId, ev.type, ev.date, ev.note || null, now());
      log(userId, 'event.create', { type: ev.type });
      return id;
    },
    countEvents(userId) { return db.prepare('SELECT COUNT(*) AS n FROM events WHERE user_id=?').get(userId).n; },
    // doneOn：用户标“我已经办了”的日期，没标为 null
    listEvents(userId) { return db.prepare('SELECT id, type, date, note, done_on AS doneOn FROM events WHERE user_id=? ORDER BY date').all(userId); },
    deleteEvent(userId, id) { return db.prepare('DELETE FROM events WHERE user_id=? AND id=?').run(userId, id).changes > 0; },
    // 标记（doneOn 为日期）或取消（null）“我已经办了”。不是这个账号的事件返回 false。
    setEventDone(userId, id, doneOn) {
      const ok = db.prepare('UPDATE events SET done_on=? WHERE user_id=? AND id=?').run(doneOn || null, userId, id).changes > 0;
      if (ok) log(userId, 'event.done', { on: !!doneOn });
      return ok;
    },
    // ---- 任务完成的日期（done_log） ----
    // 留痕只记“标了或取消了哪个任务”，不记日期
    logDone(userId, nodeId, dueOn, doneOn) {
      db.prepare('INSERT OR REPLACE INTO done_log (user_id, node_id, done_on, due_on) VALUES (?,?,?,?)').run(userId, nodeId, doneOn, dueOn || null);
    },
    unlogDone(userId, nodeId) { return db.prepare('DELETE FROM done_log WHERE user_id=? AND node_id=?').run(userId, nodeId).changes > 0; },
    listDoneLog(userId) { return db.prepare('SELECT node_id AS nodeId, done_on AS doneOn, due_on AS dueOn FROM done_log WHERE user_id=? ORDER BY node_id').all(userId); },
    getDoneLog(userId, nodeId) { return db.prepare('SELECT node_id AS nodeId, done_on AS doneOn, due_on AS dueOn FROM done_log WHERE user_id=? AND node_id=?').get(userId, nodeId) || null; },
    // ---- 缴费记录（ledger_items） ----
    // 留痕只记动作和条数，不记期、日期和收据放在哪里
    LEDGER_MAX,
    listLedger(userId) { return db.prepare('SELECT * FROM ledger_items WHERE user_id=? ORDER BY kind, period').all(userId).map(lrow); },
    getLedger(userId, kind, period) { return lrow(db.prepare('SELECT * FROM ledger_items WHERE user_id=? AND kind=? AND period=?').get(userId, kind, period)); },
    countLedger(userId) { return db.prepare('SELECT COUNT(*) AS n FROM ledger_items WHERE user_id=?').get(userId).n; },
    // item：{ kind, period, via, due, dueSrc, paidOn, onTime, method, receipt, backfill }。已有同一期的就整行换掉。超过 LEDGER_MAX 期抛 409
    upsertLedger(userId, item) {
      return this.tx(() => {
        const had = db.prepare('SELECT id, created_at FROM ledger_items WHERE user_id=? AND kind=? AND period=?').get(userId, item.kind, item.period);
        if (!had && this.countLedger(userId) >= LEDGER_MAX) throw Object.assign(new Error('缴费记录已经有 ' + LEDGER_MAX + ' 期了，请先删掉不需要的再记'), { status: 409 });
        ledgerWrite(userId, item, had);
        log(userId, 'ledger.save', { n: 1 });
        return this.getLedger(userId, item.kind, item.period);
      });
    },
    // 补记：一个事务里写好几期。已有的期 overwrite 为 false 时跳过。返回写了几期
    backfillLedger(userId, items, overwrite) {
      return this.tx(() => {
        let n = 0;
        for (const item of items) {
          const had = db.prepare('SELECT id, created_at FROM ledger_items WHERE user_id=? AND kind=? AND period=?').get(userId, item.kind, item.period);
          if (had && !overwrite) continue;
          if (!had && this.countLedger(userId) >= LEDGER_MAX) throw Object.assign(new Error('缴费记录已经有 ' + LEDGER_MAX + ' 期了，请先删掉不需要的再记'), { status: 409 });
          ledgerWrite(userId, Object.assign({}, item, { backfill: true }), had); n++;
        }
        log(userId, 'ledger.backfill', { n });
        return n;
      });
    },
    deleteLedger(userId, kind, period) { const ok = db.prepare('DELETE FROM ledger_items WHERE user_id=? AND kind=? AND period=?').run(userId, kind, period).changes > 0; if (ok) log(userId, 'ledger.delete'); return ok; },
    clearLedger(userId) { const n = db.prepare('DELETE FROM ledger_items WHERE user_id=?').run(userId).changes; log(userId, 'ledger.clear', { n }); return n; },
    // ---- 日语考试的计划和成绩（exam_plans、exam_results） ----
    // 留痕只记动作（exam.plan.save 等），不记考试名、日期、级别
    listExamPlans(userId) { return db.prepare('SELECT * FROM exam_plans WHERE user_id=? ORDER BY created_at, id').all(userId).map(eprow); },
    getExamPlan(userId, id) { return eprow(db.prepare('SELECT * FROM exam_plans WHERE user_id=? AND id=?').get(userId, String(id))); },
    // p：{ examId, sessionId, target, dates }；超过 max 份抛 409
    addExamPlan(userId, p, max) {
      return this.tx(() => {
        if (max && db.prepare('SELECT COUNT(*) AS n FROM exam_plans WHERE user_id=?').get(userId).n >= max) throw Object.assign(new Error('考试计划最多存 ' + max + ' 份，请先删掉不需要的'), { status: 409 });
        const id = crypto.randomUUID(), t = now();
        db.prepare('INSERT INTO exam_plans (id, user_id, exam_id, session_id, target, dates, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').run(id, userId, p.examId, p.sessionId || null, p.target || null, JSON.stringify(p.dates || {}), t, t);
        log(userId, 'exam.plan.save');
        return this.getExamPlan(userId, id);
      });
    },
    updateExamPlan(userId, id, p) {
      const ok = db.prepare('UPDATE exam_plans SET target=?, dates=?, updated_at=? WHERE user_id=? AND id=?').run(p.target || null, JSON.stringify(p.dates || {}), now(), userId, String(id)).changes > 0;
      if (ok) log(userId, 'exam.plan.save');
      return ok ? this.getExamPlan(userId, id) : null;
    },
    deleteExamPlan(userId, id) { const ok = db.prepare('DELETE FROM exam_plans WHERE user_id=? AND id=?').run(userId, String(id)).changes > 0; if (ok) log(userId, 'exam.plan.delete'); return ok; },
    listExamResults(userId) { return db.prepare('SELECT * FROM exam_results WHERE user_id=? ORDER BY COALESCE(taken_on, substr(created_at,1,10)), created_at').all(userId).map(errow); },
    getExamResult(userId, id) { return errow(db.prepare('SELECT * FROM exam_results WHERE user_id=? AND id=?').get(userId, String(id))); },
    // r：{ examId, takenOn, sessionId, level, score, passed, certOn, note }；超过 max 条抛 409
    addExamResult(userId, r, max) {
      return this.tx(() => {
        if (max && db.prepare('SELECT COUNT(*) AS n FROM exam_results WHERE user_id=?').get(userId).n >= max) throw Object.assign(new Error('考试记录最多存 ' + max + ' 条，请先删掉不需要的'), { status: 409 });
        const id = crypto.randomUUID(), t = now();
        db.prepare('INSERT INTO exam_results (id, user_id, exam_id, taken_on, session_id, level, score, passed, cert_on, note, applied, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?)').run(id, userId, r.examId, r.takenOn || null, r.sessionId || null, r.level || null, r.score == null ? null : r.score, r.passed, r.certOn || null, r.note || null, t, t);
        log(userId, 'exam.result.save');
        return this.getExamResult(userId, id);
      });
    },
    updateExamResult(userId, id, r) {
      const ok = db.prepare('UPDATE exam_results SET exam_id=?, taken_on=?, session_id=?, level=?, score=?, passed=?, cert_on=?, note=?, updated_at=? WHERE user_id=? AND id=?').run(r.examId, r.takenOn || null, r.sessionId || null, r.level || null, r.score == null ? null : r.score, r.passed, r.certOn || null, r.note || null, now(), userId, String(id)).changes > 0;
      if (ok) log(userId, 'exam.result.save');
      return ok ? this.getExamResult(userId, id) : null;
    },
    markExamResultApplied(userId, id) { return db.prepare('UPDATE exam_results SET applied=1 WHERE user_id=? AND id=?').run(userId, String(id)).changes > 0; },
    deleteExamResult(userId, id) { const ok = db.prepare('DELETE FROM exam_results WHERE user_id=? AND id=?').run(userId, String(id)).changes > 0; if (ok) log(userId, 'exam.result.delete'); return ok; },
    // ---- 服务商 ----
    // 管理员直接入驻（只有 createApp({ allowDirectProvider: true }) 时接口才开，测试和端到端用）。会返回令牌，所以正式环境不开。
    // source 记为 direct：不收展示费、在架就展示。
    createProvider(p) {
      const id = crypto.randomUUID(), token = newToken();
      this.tx(() => {
        db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id, hash(token), p.name, p.category, p.area || null, p.langs || null, p.feeNote || null, p.licenseNo || null, p.feeModel, 1, now());
        db.prepare('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES (?,?,?,?,?,?,?)').run(id, 'direct', null, p.address || null, p.licenseBody || null, null, now());
        log(null, 'provider.create', { id, category: p.category });
      });
      return Object.assign(this.getProvider(id), { token });
    },
    getProvider(id) { return prow(db.prepare('SELECT * FROM providers WHERE id=?').get(id)); },
    providerByToken(token) { return typeof token === 'string' && token ? prow(db.prepare('SELECT * FROM providers WHERE token_hash=? AND active=1').get(hash(token))) : null; },
    providerMeta(id) {
      const m = db.prepare('SELECT * FROM provider_meta WHERE provider_id=?').get(id);
      return m ? { source: m.source, applicationId: m.application_id, address: m.address || '', licenseBody: m.license_body || '', termsVersion: m.terms_version, claimedAt: m.claimed_at } : null;
    },
    // 展示规则：在架（active=1），并且 direct（不收费），或者今天落在一段“已付款的覆盖”里。
    // 覆盖按账单的期间先后接起来（作废的不算）：
    // - 已付款的一张：接得上前一段（开始日不晚于前一段结束的第二天）就把这段延到它的 本期结束 + 宽限天数，接不上就另起一段。
    //   所以下架再上架、作废了中间一期、拖欠了几期之后，只要付了当期，当期就展示，不会被以前的旧覆盖挡住。
    // - 已开出还没付的一张：只能接在已付款的一段后面，把这段延到它的 付款期限 + 宽限天数（期限没过就不因为它下架；
    //   和 src/billing.js 发“不再展示”告知的条件 付款期限 + 宽限天数 < 今天 一致）。没有付过款的那一段不展示。
    // legacy-hold（老服务商迁移时资料没过检查）不展示；经申请批准、还没领取令牌的不展示。
    // 30 天免费期（src/billing.js 的 firstInvoice）记成一张金额 0 的已付款记录（period_start 批准日、period_end 批准日 + 30 天），按同一套规则接，
    // 只是它本身只覆盖到免费期最后一天、不加宽限（“展示到批准日 + 30 天”）；第一张账单的期限就是免费期最后一天，没付的照常再宽限 BILLING_GRACE_DAYS 天。
    // 免费期之后按天折算的第一期从免费期结束的第二天开始，正好接上。
    // 宽限天数由 configureListing 设（src/billing.js 按 BILLING_GRACE_DAYS 设好），默认 7。返回 { listed, listedUntil }，listedUntil 是展示到哪一天（direct 为 null）。
    configureListing(cfg) { if (cfg && Number.isInteger(cfg.graceDays)) listing.graceDays = cfg.graceDays; },
    providerListing(id, today) {
      today = today || jstToday(clock());
      const p = db.prepare('SELECT p.active, m.source, m.claimed_at FROM providers p LEFT JOIN provider_meta m ON m.provider_id=p.id WHERE p.id=?').get(id);
      if (!p) return { listed: false, listedUntil: null };
      if (p.source === 'direct') return { listed: !!p.active, listedUntil: null };
      if (p.source === 'legacy-hold') return { listed: false, listedUntil: null };
      // 经申请批准的：领取令牌之前看不到咨询，不展示（免费期的覆盖也要等领取之后）
      if (p.source === 'apply' && !p.claimed_at) return { listed: false, listedUntil: null };
      const g = listing.graceDays, runs = [];
      // 免费期过后才领取的，第一期从领取那天起收费（src/billing.js 的 billStartOf），接不上免费期；这一期还没付时照样从领取那天起展示到 期限 + 宽限，
      // 和免费期里领取、第一期接在免费期后面的服务商一样（领取在哪个月都一样）
      const claimDay = p.source === 'apply' && p.claimed_at ? jstToday(Date.parse(p.claimed_at)) : null;
      let cur = null; // { from, until }
      for (const inv of db.prepare("SELECT period_start, period_end, due_date, status, method FROM invoices WHERE provider_id=? AND status IN ('paid','issued') ORDER BY period_start").all(id)) {
        const joins = cur && inv.period_start <= addDays(cur.until, 1);
        if (inv.status === 'paid') {
          // 免费期（method first_month_free，见 src/billing.js 的 FREE）只到免费期最后一天，本身不加宽限：宽限从第一张账单的期限（就是免费期最后一天）起算
          const e = inv.method === 'first_month_free' ? inv.period_end : addDays(inv.period_end, g);
          if (joins) { if (e > cur.until) cur.until = e; } else { cur = { from: inv.period_start, until: e }; runs.push(cur); }
        } else if (joins) {
          const e = addDays(inv.due_date, g);
          if (e > cur.until) cur.until = e;
        } else if (claimDay && inv.period_start === claimDay) {
          cur = { from: inv.period_start, until: addDays(inv.due_date, g) }; runs.push(cur);
        }
      }
      const hit = runs.find((r) => r.from <= today && today <= r.until);
      return { listed: !!p.active && !!hit, listedUntil: hit ? hit.until : null };
    },
    // 公开名单：按展示规则过滤，排列按入驻先后
    listProviders(category, today) {
      const rows = category ? db.prepare('SELECT * FROM providers WHERE active=1 AND category=? ORDER BY created_at, rowid').all(category) : db.prepare('SELECT * FROM providers WHERE active=1 ORDER BY created_at, rowid').all();
      return rows.filter((r) => this.providerListing(r.id, today).listed).map((r) => Object.assign(prow(r), (({ address, licenseBody }) => ({ address, licenseBody }))(this.providerMeta(r.id) || { address: '', licenseBody: '' })));
    },
    // 管理员看的全部服务商（含下架的）
    listAllProviders() { return db.prepare('SELECT * FROM providers ORDER BY created_at, rowid').all().map(prow); },
    // 上架或下架。下架时换掉令牌（谁也用不了的值），重新上架后要重新领取；还在排队的新咨询通知和账单邮件不再发。
    setProviderActive(id, on) {
      this.tx(() => {
        db.prepare('UPDATE providers SET active=? WHERE id=?').run(on ? 1 : 0, id);
        if (!on) {
          db.prepare('UPDATE providers SET token_hash=? WHERE id=?').run('revoked:' + newToken(), id);
          this.dropProviderMails(id, '服务商已下架');
          db.prepare('UPDATE provider_notices SET pending_since=NULL WHERE provider_id=?').run(id);
          log(null, 'provider.revoke', { id });
        }
        log(null, 'provider.active', { id, on: !!on });
      });
    },
    // 发给这家服务商、还在排队的新咨询通知（pnotice）和账单邮件（billing）不再发
    dropProviderMails(id, why) {
      const c = db.prepare('SELECT email FROM provider_contacts WHERE provider_id=?').get(id);
      if (!c) return;
      for (const r of db.prepare("SELECT id FROM outbox WHERE to_addr=? AND kind IN ('pnotice','billing') AND status='queued'").all(c.email)) this.dropMail(r.id, why);
    },
    // ---- 入驻申请 ----
    // a：validateApplication 整理好的字段，加上 email、termsVersion。返回 { id, ref }。
    createApplication(a) {
      const id = crypto.randomUUID(), ref = 'A' + safeCode(7), t = now();
      db.prepare('INSERT INTO provider_applications (id,ref,status,category,name,address,license_no,license_body,fee_note,area,langs,fee_model,email,email_verified_at,terms_version,agreed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, ref, 'pending', a.category, a.name, a.address, a.licenseNo || null, a.licenseBody || null, a.feeNote || null, a.area || null, a.langs || null, a.feeModel, a.email, t, a.termsVersion, t, t, t);
      log(null, 'papply.submit', { id, category: a.category });
      return { id, ref };
    },
    getApplication(id) { return arow(db.prepare('SELECT * FROM provider_applications WHERE id=?').get(String(id))); },
    applicationByRef(ref) { return arow(db.prepare('SELECT * FROM provider_applications WHERE ref=?').get(String(ref))); },
    // 这个邮箱最近的一份申请（查看或修改申请用）
    latestApplicationByEmail(email) { return arow(db.prepare('SELECT * FROM provider_applications WHERE email=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(email)); },
    // 这个邮箱有没有还在审核中（pending）或等着修改（changes_requested）的申请
    openApplicationByEmail(email) { return arow(db.prepare("SELECT * FROM provider_applications WHERE email=? AND status IN ('pending','changes_requested') LIMIT 1").get(email)); },
    // 这个邮箱是不是已经是某家服务商的联系邮箱
    providerByContact(email) { const r = db.prepare('SELECT provider_id FROM provider_contacts WHERE email=?').get(email); return r ? r.provider_id : null; },
    listApplications(status) {
      const rows = status ? db.prepare('SELECT * FROM provider_applications WHERE status=? ORDER BY created_at, rowid').all(status) : db.prepare('SELECT * FROM provider_applications ORDER BY created_at, rowid').all();
      return rows.map(arow);
    },
    // 要求修改后重新提交：只在 changes_requested 时能改，状态回到 pending。返回是否改成了。
    resubmitApplication(id, a, termsVersion) {
      const r = db.prepare("UPDATE provider_applications SET status='pending', category=?, name=?, address=?, license_no=?, license_body=?, fee_note=?, area=?, langs=?, fee_model=?, terms_version=?, agreed_at=?, updated_at=? WHERE id=? AND status='changes_requested'")
        .run(a.category, a.name, a.address, a.licenseNo || null, a.licenseBody || null, a.feeNote || null, a.area || null, a.langs || null, a.feeModel, termsVersion, now(), now(), id);
      if (r.changes === 1) log(null, 'papply.resubmit', { id });
      return r.changes === 1;
    },
    withdrawApplication(id) {
      const r = db.prepare("UPDATE provider_applications SET status='withdrawn', updated_at=?, decided_at=? WHERE id=? AND status IN ('pending','changes_requested')").run(now(), now(), id);
      if (r.changes === 1) log(null, 'papply.withdraw', { id });
      return r.changes === 1;
    },
    // 拒绝（rejected）或要求修改（changes_requested）。只能从 pending 改。理由存在申请里（发邮件要用），不进留痕。
    // notice：{ to, subject, body }，同一个事务里排进发件箱。
    // key：管理员看到的 reviewKey，和库里的对不上时不改，返回 false。
    decideApplication(id, status, by, msg, notice, key) {
      return this.tx(() => {
        const a = db.prepare("SELECT * FROM provider_applications WHERE id=? AND status='pending'").get(id);
        if (!a || reviewKeyOf(a) !== key) return false;
        const r = db.prepare("UPDATE provider_applications SET status=?, review_msg=?, decided_by=?, decided_at=?, updated_at=? WHERE id=? AND status='pending'").run(status, msg, by, now(), now(), id);
        if (r.changes !== 1) return false;
        if (notice) this.enqueueMail({ kind: 'notice', to: notice.to, subject: notice.subject, body: notice.body });
        log(null, status === 'rejected' ? 'papply.reject' : 'papply.changes', { id, by });
        return true;
      });
    },
    // 批准：一个事务里建服务商（不发令牌：token_hash 是谁也用不了的 unclaimed:随机值，用联系邮箱领取）、补充资料、联系邮箱和免费期的覆盖记录，
    // 再排一封批准邮件。check：{ method, checkedOn, note } 登录番号的核对记录。invoice：billing.firstInvoice 算好的免费期记录。mail(inv)：返回 { subject, body }。
    // 只能从 pending 批准；key（管理员看到的 reviewKey）对不上、联系邮箱已经是别家服务商的时返回 null。返回 { providerId, freeUntil }（免费期的最后一天：批准日 + 30 天，日本时间）。
    approveApplication(id, by, check, invoice, mail, key) {
      return this.tx(() => {
        const a = db.prepare("SELECT * FROM provider_applications WHERE id=? AND status='pending'").get(id);
        if (!a || reviewKeyOf(a) !== key || db.prepare('SELECT 1 FROM provider_contacts WHERE email=?').get(a.email)) return null;
        const pid = crypto.randomUUID(), t = now();
        db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(pid, 'unclaimed:' + newToken(), a.name, a.category, a.area, a.langs, a.fee_note, a.license_no, a.fee_model, 1, t);
        db.prepare('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES (?,?,?,?,?,?,NULL)').run(pid, 'apply', id, a.address, a.license_body, a.terms_version);
        db.prepare('INSERT INTO provider_contacts (provider_id,email,verified_at,notify_on,unsub_token,bounced_at) VALUES (?,?,?,1,?,NULL)').run(pid, a.email, a.email_verified_at, newToken());
        db.prepare("UPDATE provider_applications SET status='approved', provider_id=?, license_check_method=?, license_check_note=?, license_checked_on=?, license_checked_by=?, decided_by=?, decided_at=?, updated_at=? WHERE id=?")
          .run(pid, check ? check.method : null, check ? check.note || null : null, check ? check.checkedOn : null, check ? by : null, by, t, t, id);
        const inv = this.createInvoice(Object.assign({}, invoice, { providerId: pid }));
        const m = mail(this.getInvoice(inv));
        this.enqueueMail({ kind: 'notice', to: a.email, subject: m.subject, body: m.body });
        log(null, 'papply.approve', { id, providerId: pid, by, method: check ? check.method : null });
        return { providerId: pid, freeUntil: invoice.periodEnd };
      });
    },
    // ---- 服务商的联系邮箱和令牌 ----
    providerContact(id) {
      const c = db.prepare('SELECT email, notify_on, unsub_token, bounced_at FROM provider_contacts WHERE provider_id=?').get(id);
      return c ? { email: c.email, notify: !!c.notify_on, unsubToken: c.unsub_token, bounced: !!c.bounced_at } : null;
    },
    // 能用联系邮箱领取令牌的服务商：经申请批准、在架、联系邮箱是这个。没有返回 null。
    claimableProviderByEmail(email) {
      const r = db.prepare("SELECT p.id FROM provider_contacts c JOIN providers p ON p.id=c.provider_id JOIN provider_meta m ON m.provider_id=p.id WHERE c.email=? AND p.active=1 AND m.source='apply'").get(email);
      return r ? r.id : null;
    },
    // 发新令牌（只返回这一次，库里存哈希），旧令牌立即失效。notice：{ to, subject, body } 同一事务里排进发件箱。
    claimProviderToken(id, notice) {
      const token = newToken();
      this.tx(() => {
        db.prepare('UPDATE providers SET token_hash=? WHERE id=?').run(hash(token), id);
        // claimed_at 只记第一次领取（换令牌不改）：展示费从第一次领取那天算（src/billing.js 的 claimDayOf）
        db.prepare('UPDATE provider_meta SET claimed_at=COALESCE(claimed_at, ?) WHERE provider_id=?').run(now(), id);
        if (notice) this.enqueueMail({ kind: 'notice', to: notice.to, subject: notice.subject, body: notice.body });
        log(null, 'provider.claim', { id });
      });
      return token;
    },
    // 新咨询通知的开关。关掉时还在排队的通知不发。没有联系邮箱返回 false。
    setProviderNotify(id, on) {
      return this.tx(() => {
        const r = db.prepare('UPDATE provider_contacts SET notify_on=? WHERE provider_id=?').run(on ? 1 : 0, id);
        if (r.changes !== 1) return false;
        if (!on) {
          const c = db.prepare('SELECT email FROM provider_contacts WHERE provider_id=?').get(id);
          for (const m of db.prepare("SELECT id FROM outbox WHERE to_addr=? AND kind='pnotice' AND status='queued'").all(c.email)) this.dropMail(m.id, '已关闭新咨询通知');
          db.prepare('UPDATE provider_notices SET pending_since=NULL WHERE provider_id=?').run(id);
        }
        log(null, 'provider.notify', { id, on: !!on });
        return true;
      });
    },
    // 凭通知邮件里的退订令牌关掉新咨询通知。令牌不存在、已经关掉的什么都不改。
    providerUnsubscribe(token) {
      const r = typeof token === 'string' && token ? db.prepare('SELECT provider_id FROM provider_contacts WHERE unsub_token=? AND notify_on=1').get(token) : null;
      return r ? this.setProviderNotify(r.provider_id, false) : false;
    },
    // ---- 账单 ----
    // inv：{ providerId, period, periodStart, periodEnd, plan, amountYen, taxYen, planVersion, method, dueDate, status?, paidOn?, paidBy? }。
    // 同一家同一期只有一张有效的（作废的不算），已经有了返回 null。参考编号形如 ZN2612-7KQ4MX。
    createInvoice(inv) {
      const id = crypto.randomUUID();
      for (let i = 0; ; i++) {
        const ref = 'ZN' + inv.period.slice(2, 4) + inv.period.slice(5, 7) + '-' + safeCode(6);
        {
          const r = db.prepare('INSERT OR IGNORE INTO invoices (id,provider_id,period,period_start,period_end,plan,amount_yen,tax_yen,plan_version,method,ref_code,status,issued_at,due_date,paid_on,paid_by,paid_note,void_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)')
            .run(id, inv.providerId, inv.period, inv.periodStart, inv.periodEnd, inv.plan, inv.amountYen, inv.taxYen, inv.planVersion, inv.method, ref, inv.status || 'issued', now(), inv.dueDate, inv.paidOn || null, inv.paidBy || null);
          if (r.changes !== 1) {
            if (db.prepare("SELECT 1 FROM invoices WHERE provider_id=? AND period=? AND status<>'void'").get(inv.providerId, inv.period)) return null;
            if (i < 5) continue; // 参考编号撞上了：换一个再试
            throw new Error('参考编号生成失败');
          }
          log(null, 'invoice.issue', { id, providerId: inv.providerId, period: inv.period });
          return id;
        }
      }
    },
    getInvoice(id) { return irow(db.prepare('SELECT * FROM invoices WHERE id=?').get(String(id))); },
    invoiceFor(providerId, period) { return irow(db.prepare("SELECT * FROM invoices WHERE provider_id=? AND period=? AND status<>'void'").get(providerId, period)); },
    listInvoices(f) {
      f = f || {};
      const where = [], args = [];
      if (f.status) { where.push('status=?'); args.push(f.status); }
      if (f.providerId) { where.push('provider_id=?'); args.push(f.providerId); }
      return db.prepare('SELECT * FROM invoices' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY period DESC, issued_at DESC').all(...args).map(irow);
    },
    // 标记已付款：只能从 issued 改。返回是否改成了。备注不进留痕。
    markInvoicePaid(id, paidOn, by, note) {
      const r = db.prepare("UPDATE invoices SET status='paid', paid_on=?, paid_by=?, paid_note=? WHERE id=? AND status='issued'").run(paidOn, by, note || null, String(id));
      if (r.changes === 1) { this.dropInvoiceMails(id, '账单已付款'); log(null, 'invoice.paid', { id, by }); }
      return r.changes === 1;
    },
    voidInvoice(id, reason, by) {
      const r = db.prepare("UPDATE invoices SET status='void', void_reason=? WHERE id=? AND status='issued'").run(reason, String(id));
      if (r.changes === 1) { this.dropInvoiceMails(id, '账单已作废'); log(null, 'invoice.void', { id, by }); }
      return r.changes === 1;
    },
    // 这张账单还在排队的提醒邮件不再发
    dropInvoiceMails(id, why) {
      for (const r of db.prepare("SELECT outbox_id FROM invoice_reminders WHERE invoice_id=? AND outbox_id IS NOT NULL AND stage<>'hidden'").all(String(id))) this.dropMail(r.outbox_id, why);
    },
    // 收展示费的服务商（经申请批准的和老服务商），在架的。经申请批准、还没领取令牌的不算：不展示、看不到咨询，
    // 所以不开账单、不发付款提醒，也不会收到“不再展示”的告知（领取之后下一轮 runOnce 再按普通规则开当期和下一期的账单）。
    billableProviders() { return db.prepare("SELECT p.id, p.category FROM providers p JOIN provider_meta m ON m.provider_id=p.id WHERE p.active=1 AND (m.source='legacy' OR (m.source='apply' AND m.claimed_at IS NOT NULL)) ORDER BY p.created_at, p.rowid").all(); },
    // 占下“这张账单的这一档邮件”。占到了返回 true（只有一次）。
    claimInvoiceReminder(invoiceId, stage) { return db.prepare('INSERT OR IGNORE INTO invoice_reminders (invoice_id,stage,outbox_id,created_at) VALUES (?,?,NULL,?)').run(invoiceId, String(stage), now()).changes === 1; },
    attachInvoiceReminder(invoiceId, stage, outboxId) { db.prepare('UPDATE invoice_reminders SET outbox_id=? WHERE invoice_id=? AND stage=?').run(outboxId, invoiceId, String(stage)); },
    invoiceReminderOfMail(outboxId) { const r = db.prepare('SELECT invoice_id AS invoiceId, stage FROM invoice_reminders WHERE outbox_id=?').get(outboxId); return r || null; },
    listInvoiceReminders(invoiceId) { return db.prepare('SELECT stage, outbox_id AS outboxId FROM invoice_reminders WHERE invoice_id=? ORDER BY created_at, rowid').all(invoiceId); },
    // 这套机制之前就有的服务商（没有 provider_meta 的）。check(row) 返回资料的问题（数组，空表示没问题；src/billing.js 按入驻申请的规则查：
    // 类别、登录番号的格式、所属会、保证类用语），feeModel(category) 返回按类别定的收费方式（不信库里存的值）。
    // - 没问题的：记为 legacy，补一张免费的当期账单（method migration），从下一期起照常收费。
    // - 有问题的：记为 legacy-hold，不展示、不开账单，令牌照常能用（还能回复以前的咨询）；要重新展示须走入驻申请（README“老服务商”）。
    // createApp 建好时和每一轮 runOnce 都会跑。返回 [{ id, held }]。留痕只写编号和问题的代号。
    migrateLegacyProviders(period, periodStart, periodEnd, check, feeModel) {
      const out = [];
      for (const p of db.prepare('SELECT * FROM providers WHERE id NOT IN (SELECT provider_id FROM provider_meta)').all()) {
        this.tx(() => {
          const issues = check ? check(prow(p)) : [];
          if (feeModel) db.prepare('UPDATE providers SET fee_model=? WHERE id=?').run(feeModel(p.category), p.id);
          if (db.prepare('INSERT OR IGNORE INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES (?,?,NULL,NULL,NULL,NULL,NULL)').run(p.id, issues.length ? 'legacy-hold' : 'legacy').changes !== 1) return;
          if (issues.length) {
            log(null, 'provider.migrate', { id: p.id, held: issues });
            out.push({ id: p.id, held: issues });
            return;
          }
          const inv = this.createInvoice({ providerId: p.id, period, periodStart, periodEnd, plan: 'migration', amountYen: 0, taxYen: 0, planVersion: 'migration', method: 'migration', dueDate: periodStart, status: 'paid', paidOn: jstToday(clock()), paidBy: 'migration' });
          log(null, 'provider.migrate', { id: p.id, invoiceId: inv });
          out.push({ id: p.id, held: null });
        });
      }
      return out;
    },
    // ---- 新咨询通知 ----
    // 到时间该排一封通知的服务商：第一条新咨询之后过了 delayMs，离上一封过了 intervalMs，没有还在排队的一封
    dueNotices(delayMs, intervalMs) {
      const t = clock();
      return db.prepare("SELECT n.provider_id AS providerId, n.pending_since AS pendingSince FROM provider_notices n WHERE n.pending_since IS NOT NULL AND n.pending_since<=? AND (n.last_sent_at IS NULL OR n.last_sent_at<=?) AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.id=n.outbox_id AND o.status='queued')")
        .all(isoOf(t - delayMs), isoOf(t - intervalMs));
    },
    // 这段时间里发给这家的新咨询有几条（用户删了账号的已经不在了）
    countInquiries(providerId, from, to) { return db.prepare('SELECT COUNT(*) AS n FROM inquiries WHERE provider_id=? AND created_at>=? AND created_at<=?').get(providerId, from, to).n; },
    // 记下“这一封通知统计的是 from 到 to”，清掉 pending_since。outboxId 为空表示数量是 0、不发。
    noticeQueued(providerId, from, to, outboxId) {
      db.prepare('UPDATE provider_notices SET pending_since=NULL, last_sent_at=CASE WHEN ? IS NULL THEN last_sent_at ELSE ? END, outbox_id=COALESCE(?, outbox_id), win_start=?, win_end=? WHERE provider_id=?').run(outboxId, now(), outboxId, from, to, providerId);
    },
    noticeOfMail(outboxId) { const r = db.prepare('SELECT provider_id AS providerId, win_start AS winStart, win_end AS winEnd FROM provider_notices WHERE outbox_id=?').get(outboxId); return r || null; },
    // ---- 咨询 ----
    // 和“记下有新咨询要通知”在同一个事务里：服务商开着通知、有联系邮箱、没退信时才记；已经记着的不动（合成一封）。
    addInquiry(userId, q) {
      const id = crypto.randomUUID(), t = now(); // 咨询的时间和“要通知”的起点用同一个时刻，通知统计的时间段才一定包含这一条
      this.tx(() => {
        db.prepare('INSERT INTO inquiries (id,user_id,provider_id,node_id,category,summary,consent_at,status,created_at,form_draft_id,form_snapshot,last_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id, userId, q.providerId, q.nodeId || null, q.category, q.summary, t, 'sent', t, q.formDraftId || null, q.formSnapshot ? JSON.stringify(q.formSnapshot) : null, t);
        if (db.prepare('SELECT 1 FROM provider_contacts WHERE provider_id=? AND notify_on=1 AND bounced_at IS NULL').get(q.providerId)) {
          db.prepare('INSERT INTO provider_notices (provider_id,pending_since) VALUES (?,?) ON CONFLICT(provider_id) DO UPDATE SET pending_since=COALESCE(pending_since, excluded.pending_since)').run(q.providerId, t);
        }
        log(userId, 'inquiry.create', Object.assign({ id, category: q.category, providerId: q.providerId }, q.formSnapshot ? { form: true } : {})); // 不写表格名（“保育”这类名字本身就透露有孩子）
      });
      return id;
    },
    // 这个账号已经把同样的摘要发给过这家服务商、对方还没关掉（重复发的不再收）
    hasOpenInquiry(userId, providerId, summary) { return !!db.prepare("SELECT 1 FROM inquiries WHERE user_id=? AND provider_id=? AND summary=? AND status<>'closed'").get(userId, providerId, summary); },
    // form：带着文书准备的那条写表格名；review：行政书士确认过的写确认时间和名称
    listInquiries(userId) {
      return db.prepare('SELECT i.id, i.node_id AS nodeId, i.category, i.summary, i.status, i.created_at AS createdAt, i.form_draft_id AS formDraftId, i.form_snapshot AS snap, p.name AS providerName FROM inquiries i JOIN providers p ON p.id=i.provider_id WHERE i.user_id=? ORDER BY i.created_at').all(userId)
        .map((q) => formTag(Object.assign(q, { replies: repliesOf(q.id) })));
    },
    // 服务商看到的咨询不带用户的 id，只有咨询本身。
    listInquiriesFor(providerId) {
      return db.prepare('SELECT id, node_id AS nodeId, category, summary, status, created_at AS createdAt, form_snapshot AS snap FROM inquiries WHERE provider_id=? ORDER BY created_at DESC').all(providerId)
        .map((q) => formTag(Object.assign(q, { replies: repliesOf(q.id) })));
    },
    inquiryOf(providerId, id) { return db.prepare('SELECT id, status FROM inquiries WHERE provider_id=? AND id=?').get(providerId, id); },
    // ---- 文书准备 ----
    // max：同 addEvent（满了抛 409）
    createFormDraft(userId, formId, checkedOn, vals, max) {
      if (max && this.countFormDrafts(userId) >= max) throw Object.assign(new Error('文书准备最多存 ' + max + ' 份，请先删掉不需要的'), { status: 409 });
      const id = crypto.randomUUID(), t = now();
      db.prepare('INSERT INTO form_drafts (id,user_id,form_id,form_checked_on,vals,judgment,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,0)').run(id, userId, formId, checkedOn, JSON.stringify(vals || {}), '{}', t, t);
      log(userId, 'form.draft.create', {}); // 不写表格名
      return this.getFormDraft(userId, id);
    },
    countFormDrafts(userId) { return db.prepare('SELECT COUNT(*) AS n FROM form_drafts WHERE user_id=?').get(userId).n; },
    // 不是这个用户的返回 null
    getFormDraft(userId, id) { return drow(db.prepare('SELECT * FROM form_drafts WHERE id=? AND user_id=?').get(String(id), userId)); },
    latestFormDraft(userId, formId) { return drow(db.prepare('SELECT * FROM form_drafts WHERE user_id=? AND form_id=? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(userId, formId)); },
    // 列表只给编号、表格、修改时间、版本和填了几栏（filled：有值或写明空着的栏数；judgment：有写法的判断栏数）
    listFormDrafts(userId) {
      return db.prepare('SELECT * FROM form_drafts WHERE user_id=? ORDER BY updated_at DESC, rowid DESC').all(userId).map(drow)
        .map((d) => ({ id: d.id, formId: d.formId, updatedAt: d.updatedAt, version: d.version, filled: Object.keys(d.vals).filter((k) => !k.startsWith('_')).length, judgment: Object.keys(d.judgment).length }));
    },
    // 这个账号全部草稿的判断栏，加上还没确认的稿（聊天的泄露兜底用）
    judgmentsOf(userId) {
      const out = [];
      for (const r of db.prepare('SELECT judgment FROM form_drafts WHERE user_id=?').all(userId)) out.push(...Object.values(JSON.parse(r.judgment)));
      for (const r of db.prepare('SELECT payload FROM form_pending WHERE user_id=?').all(userId)) { const p = JSON.parse(r.payload); if (p.entry) out.push(p.entry); }
      return out;
    },
    // 同一条语句比对 version 并加一，对不上返回 null。patch：{ vals?, judgment? }（整份替换）；action、detail 写进留痕（不写内容）
    updateFormDraft(userId, id, patch, expected, action, detail) {
      const d = this.getFormDraft(userId, id);
      if (!d || (expected != null && d.version !== expected)) return null;
      const r = db.prepare('UPDATE form_drafts SET vals=?, judgment=?, updated_at=?, version=version+1 WHERE id=? AND user_id=? AND version=?')
        .run(JSON.stringify(patch.vals || d.vals), JSON.stringify(patch.judgment || d.judgment), now(), d.id, userId, d.version);
      if (r.changes !== 1) return null;
      if (action) log(userId, action, detail || null);
      return this.getFormDraft(userId, id);
    },
    deleteFormDraft(userId, id) {
      const ok = db.prepare('DELETE FROM form_drafts WHERE id=? AND user_id=?').run(String(id), userId).changes > 0;
      if (ok) { db.prepare('DELETE FROM form_pending WHERE draft_id=? AND user_id=?').run(String(id), userId); log(userId, 'form.draft.delete'); }
      return ok;
    },
    // 等用户确认的稿（见建表处的说明）
    addFormPending(userId, draftId, field, payload) {
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO form_pending (id,user_id,draft_id,field,payload,created_at) VALUES (?,?,?,?,?,?)').run(id, userId, draftId || null, field, JSON.stringify(payload), now());
      return id;
    },
    // 只读出来，不删：写库成功之后再用 dropFormPending 删（写失败时这份稿还在，用户可以再确认）
    getFormPending(userId, id) {
      const r = db.prepare('SELECT * FROM form_pending WHERE id=? AND user_id=? AND created_at>=?').get(String(id), userId, isoOf(clock() - DAY));
      return r ? JSON.parse(r.payload) : null;
    },
    dropFormPending(userId, id) { return db.prepare('DELETE FROM form_pending WHERE id=? AND user_id=?').run(String(id), userId).changes > 0; },
    // 这个用户还没过期的、等确认的稿，按存进来的先后：[{ id, draftId, field, payload }]
    listFormPending(userId) {
      return db.prepare('SELECT * FROM form_pending WHERE user_id=? AND created_at>=? ORDER BY created_at, rowid').all(userId, isoOf(clock() - DAY))
        .map((r) => ({ id: r.id, draftId: r.draft_id, field: r.field, payload: JSON.parse(r.payload) }));
    },
    takeFormPending(userId, id) {
      const p = this.getFormPending(userId, id);
      if (p) this.dropFormPending(userId, id);
      return p;
    },
    // 这份草稿发出的咨询（含快照和行政书士的核对），给用户看
    formReviewsOfDraft(userId, draftId) {
      return db.prepare('SELECT i.id, i.status, i.form_snapshot AS snap, p.name AS providerName, r.fields, r.judgment, r.note, r.confirmed_at, r.confirmed_by, r.attested_at FROM inquiries i JOIN providers p ON p.id=i.provider_id LEFT JOIN form_reviews r ON r.inquiry_id=i.id WHERE i.user_id=? AND i.form_draft_id=? ORDER BY i.created_at').all(userId, draftId)
        .map((x) => ({ inquiryId: x.id, status: x.status, providerName: x.providerName, snapshot: x.snap ? JSON.parse(x.snap) : null, review: x.fields ? rrow(x) : null }));
    },
    // 同一份草稿发给过哪几家（不论结束与否）
    formInquiryProviders(userId, draftId) { return db.prepare('SELECT DISTINCT provider_id AS p FROM inquiries WHERE user_id=? AND form_draft_id=?').all(userId, draftId).map((r) => r.p); },
    hasOpenFormInquiry(userId, providerId, draftId) { return !!db.prepare("SELECT 1 FROM inquiries WHERE user_id=? AND provider_id=? AND form_draft_id=? AND status<>'closed'").get(userId, providerId, draftId); },
    // 服务商：自己的这条咨询和快照（不带快照的返回 null）
    inquiryFormOf(providerId, inquiryId) {
      const r = db.prepare('SELECT id, status, form_snapshot AS snap FROM inquiries WHERE provider_id=? AND id=?').get(providerId, String(inquiryId));
      return r && r.snap ? { id: r.id, status: r.status, snapshot: JSON.parse(r.snap) } : null;
    },
    // 核对的留痕记在发咨询的用户名下（删除账号时一起清空详情）
    getFormReview(inquiryId) { const r = db.prepare('SELECT * FROM form_reviews WHERE inquiry_id=?').get(inquiryId); return r ? rrow(r) : null; },
    saveFormReview(inquiryId, providerId, r) {
      db.prepare('INSERT INTO form_reviews (inquiry_id,provider_id,fields,judgment,note,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(inquiry_id) DO UPDATE SET fields=excluded.fields, judgment=excluded.judgment, note=excluded.note, updated_at=excluded.updated_at')
        .run(inquiryId, providerId, JSON.stringify(r.fields), JSON.stringify(r.judgment), r.note || null, now());
      touchInquiry(inquiryId);
      log(inqUser(inquiryId), 'form.review.save', { id: inquiryId });
      return this.getFormReview(inquiryId);
    },
    // by：确认那一刻的服务商资料副本 { providerId, name, licenseNo, licenseBody }。没确认过才写，返回是否写上
    confirmFormReview(inquiryId, by) {
      const t = now();
      const ok = db.prepare('UPDATE form_reviews SET confirmed_at=?, confirmed_by=?, attested_at=?, updated_at=? WHERE inquiry_id=? AND confirmed_at IS NULL').run(t, JSON.stringify(by), t, t, inquiryId).changes === 1;
      if (ok) { touchInquiry(inquiryId); log(inqUser(inquiryId), 'form.review.confirm', { id: inquiryId }); }
      return ok;
    },
    unconfirmFormReview(inquiryId) {
      const ok = db.prepare('UPDATE form_reviews SET confirmed_at=NULL, confirmed_by=NULL, attested_at=NULL, updated_at=? WHERE inquiry_id=? AND confirmed_at IS NOT NULL').run(now(), inquiryId).changes === 1;
      if (ok) { touchInquiry(inquiryId); log(inqUser(inquiryId), 'form.review.unconfirm', { id: inquiryId }); }
      return ok;
    },
    // last_at：最后一次动静，咨询按它保存 24 个月（RETENTION.inquiryMonths）
    setInquiryStatus(id, status) { db.prepare('UPDATE inquiries SET status=?, last_at=? WHERE id=?').run(status, now(), id); },
    addReply(inquiryId, text) {
      const t = now();
      db.prepare('INSERT INTO replies VALUES (?,?,?,?)').run(crypto.randomUUID(), inquiryId, text, t);
      db.prepare("UPDATE inquiries SET status='replied', last_at=? WHERE id=?").run(t, inquiryId);
      log(null, 'inquiry.reply', { id: inquiryId });
    },
    // ---- 有名字的事务方法：调用方原来自己开事务的几处（第 1a 阶段第 ② 项），都挪到这里 ----
    // 回调参数（mailFor、mail、render）必须是纯函数：只拼文字，不碰 store（见文件开头第 4 条）。
    // 存验证码并排一封邮件（同一个事务）。mail 为空时排一行占位（enqueuePad）：邮箱没绑定过时也写一样多的行。返回验证码的 id
    createChallengeWithMail(c, ttlMs, mail) {
      return this.tx(() => { const id = this.createChallenge(c, ttlMs); if (mail) this.enqueueMail(mail); else this.enqueuePad(); return id; });
    },
    // 用邮箱找回登录：发新令牌，并在同一个事务里排一封“有新设备登录”的通知。mail：{ userId, kind, to, subject, body }
    createSessionWithMail(userId, via, mail) {
      return this.tx(() => { const token = this.createSession(userId, via); this.enqueueMail(mail); return token; });
    },
    // 提交入驻申请并排一封“已收到”的邮件（同一个事务）。mailFor(ref) 返回 { subject, body }。
    // 事务里再查一次：这个邮箱已经有审核中或等修改的申请、或已经是服务商的联系邮箱时什么都不写，返回 { conflict: 'open' 或 'provider' }
    submitApplication(a, mailFor) {
      return this.tx(() => {
        if (this.openApplicationByEmail(a.email)) return { conflict: 'open' };
        if (this.providerByContact(a.email)) return { conflict: 'provider' };
        const x = this.createApplication(a), m = mailFor(x.ref);
        this.enqueueMail({ kind: 'notice', to: a.email, subject: m.subject, body: m.body });
        return x;
      });
    },
    // 开一张账单（createInvoice）；有联系邮箱、没退信时在同一个事务里排一封账单邮件（invoice_reminders 的 issued 一档）。
    // mailFor(账单) 返回 { subject, body }。同一期已经有了返回 null，否则返回新账单的 id
    issueInvoice(inv, mailFor) {
      return this.tx(() => {
        const id = this.createInvoice(inv);
        if (!id) return null;
        const c = this.providerContact(inv.providerId);
        if (c && !c.bounced && this.claimInvoiceReminder(id, 'issued')) {
          const m = mailFor(this.getInvoice(id));
          this.attachInvoiceReminder(id, 'issued', this.enqueueMail({ kind: 'billing', to: c.email, subject: m.subject, body: m.body }));
        }
        return id;
      });
    },
    // 账单的一档邮件（付款提醒 -7、-1、+1，不再展示 hidden），一个事务。o：{ missed, stage, skipOnly, to, mail, audit }：
    // missed 里的档记成“错过”（只占不发）；skipOnly 时这一档也只占不发，返回 false；这一档已经占过返回 false；
    // 否则 mail()（返回 { subject, body }）排进发件箱，有 audit（[动作, 细节]）时写一条留痕，返回 true
    sendInvoiceStage(invoiceId, o) {
      return this.tx(() => {
        for (const s of o.missed || []) this.claimInvoiceReminder(invoiceId, s);
        if (o.skipOnly) { this.claimInvoiceReminder(invoiceId, o.stage); return false; }
        if (!this.claimInvoiceReminder(invoiceId, o.stage)) return false;
        const m = o.mail();
        this.attachInvoiceReminder(invoiceId, o.stage, this.enqueueMail({ kind: 'billing', to: o.to, subject: m.subject, body: m.body }));
        if (o.audit) log(null, o.audit[0], o.audit[1]);
        return true;
      });
    },
    // 现在能不能给这家发新咨询通知：在架、有联系邮箱、开着通知、没退信。能的话返回 { p, c }（getProvider、providerContact 的结果）
    noticeTarget(providerId) {
      const p = this.getProvider(providerId), c = p && p.active ? this.providerContact(providerId) : null;
      return c && c.notify && !c.bounced ? { p, c } : null;
    },
    // 排一封新咨询通知（一个事务，notifier.runOnce 用）：from 到 to 的新咨询是 0 条、或现在不能发，只清掉 pending_since，返回 false。
    // mailFor(条数, 类别, 退订令牌) 返回 { subject, body, headers }
    // 事务里先再看一次 pending_since 还是不是 from：dueNotices 是在事务外读的，两轮重叠（同一进程的定时器和 admin billing/run，
    // 或者另一个进程的 npm run jobs）时，先跑完的那一轮已经清掉了它，后面这一轮就不再排（返回 false，什么都不动；之后来的新咨询留给下一轮）。
    queueProviderNotice(providerId, from, to, mailFor) {
      return this.tx(() => {
        const cur = db.prepare('SELECT pending_since AS p FROM provider_notices WHERE provider_id=?').get(providerId);
        if (!cur || cur.p !== from) return false;
        const n =this.countInquiries(providerId, from, to), tg = this.noticeTarget(providerId);
        if (!n || !tg) { this.noticeQueued(providerId, from, to, null); return false; }
        const m = mailFor(n, tg.p.category, tg.c.unsubToken);
        this.noticeQueued(providerId, from, to, this.enqueueMail({ kind: 'pnotice', to: tg.c.email, subject: m.subject, body: m.body, headers: m.headers }));
        return true;
      });
    },
    // 一个账号这一轮的期限提醒邮件（一个事务，scheduler.runOnce 用）：再确认一次还开着提醒（刚退订的不发）；每条占下自己的一档，
    // 更早的档记成 skipped（以后也不补发）；新占到的合成一封排进发件箱。items：[{ rkey, due, stage, … }]；stages：全部的档（[7, 1, 0]）；
    // mailFor(新占到的几条, { email, unsubToken }) 返回 { subject, body, headers }。返回排进去的条数（0 表示没排）
    queueReminderMail(userId, items, stages, mailFor) {
      return this.tx(() => {
        const target = this.remindTarget(userId);
        if (!target) return 0;
        const fresh = [];
        for (const it of items) {
          if (this.claimReminder(userId, it.rkey, it.due, it.stage, 'queued')) fresh.push(it);
          for (const s of stages) if (s > it.stage) this.claimReminder(userId, it.rkey, it.due, s, 'skipped');
        }
        if (!fresh.length) return 0;
        const m = mailFor(fresh, target);
        this.attachReminders(userId, fresh, this.enqueueMail({ userId, kind: 'reminder', to: target.email, subject: m.subject, body: m.body, headers: m.headers }));
        return fresh.length;
      });
    },
    // 记一条日语考试的成绩（新的，或改 o.resultId 那一条），o.apply 时在同一个事务里改“我的情况”（exams.applyResult 用）。
    // o：{ resultId, r, max, apply: { user（整份账号，profile 已经改好）, detail } 或 null }。返回 { saved, version }；resultId 那一条已经不在了返回 { saved: null }
    recordExamResult(userId, o) {
      return this.tx(() => {
        const saved = o.resultId ? this.updateExamResult(userId, o.resultId, o.r) : this.addExamResult(userId, o.r, o.max);
        if (!saved || !o.apply) return { saved, version: null };
        const v = this.saveUser(o.apply.user, 'profile.update', o.apply.detail);
        this.markExamResultApplied(userId, saved.id);
        return { saved: this.getExamResult(userId, saved.id), version: v };
      });
    },
    // 发咨询（一次最多三家，一个事务）。items：addInquiry 的 q；guard：{ summary, formDraftId, maxFormProviders }。
    // 在事务里再查一次（同时来的同样请求只进一条）：同样的摘要已经发给这家、还没关掉 → 抛 409（code 'dup'）；
    // 同一份文书准备合计超过 maxFormProviders 家 → 422（code 'formMax'）；这份文书准备已经交给这家、还没结束 → 409（code 'formDup'）。返回新的几个 id
    addInquiries(userId, items, guard) {
      return this.tx(() => {
        const g = guard || {}, fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
        const pids = items.map((q) => q.providerId);
        if (g.formDraftId) {
          const had = this.formInquiryProviders(userId, g.formDraftId);
          if (g.maxFormProviders && new Set(had.concat(pids)).size > g.maxFormProviders) fail(422, 'formMax');
          if (pids.some((pid) => this.hasOpenFormInquiry(userId, pid, g.formDraftId))) fail(409, 'formDup');
        }
        if (g.summary != null && pids.some((pid) => this.hasOpenInquiry(userId, pid, g.summary))) fail(409, 'dup');
        return items.map((q) => this.addInquiry(userId, q));
      });
    },
    // 写一条不属于任何用户的留痕（只写编号和动作，不写邮箱、令牌、验证码）
    audit(action, detail) { log(null, action, detail); },
    // 留痕记录（测试和运维排查用，不经接口对外）
    auditRows() { return db.prepare('SELECT at, user_id AS userId, action, detail FROM audit ORDER BY id').all(); },
    auditCount() { return db.prepare('SELECT COUNT(*) AS n FROM audit').get().n; },
    // 就绪检查（GET /api/ready）：readable 读得了表结构；migrations 建表和补列都做过了（每张表、每个索引都在，users 有 version 列，inquiries 有 form_draft_id、form_snapshot，form_reviews 有 attested_at）；writable 库能写
    // （开一个写事务、写一行再回滚，库文件或所在目录只读、磁盘挂成只读、被别的进程一直占着写锁时都不过）。什么都不留下。
    readiness() {
      const failed = [];
      try {
        const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all().map((r) => r.name));
        if (!SCHEMA_NAMES.every((n) => have.has(n)) || !migrated()) failed.push('migrations');
      } catch (e) { failed.push('readable'); } // 读不了（库坏了、被别的进程排他地锁着），不算没迁移
      if (!db.isTransaction) {
        try {
          db.exec('BEGIN IMMEDIATE');
          try { db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)').run('ready-probe', 0); } finally { db.exec('ROLLBACK'); }
        } catch (e) { failed.push('writable'); }
      }
      return { ok: !failed.length, failed };
    },
    // 测试用（删除账号的完整性）：带 user_id 列的表（留痕 audit 除外：删除时把 user_id 改成空）和某个账号在一张表里的行数
    userTables() { return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name).filter((t) => t !== 'audit' && /^\w+$/.test(t) && cols(t).includes('user_id')); },
    countRows(table, userId) {
      if (!/^\w+$/.test(table) || !cols(table).includes('user_id')) throw new Error('没有这张表或没有 user_id 列：' + table);
      return db.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE user_id=?').get(userId).n;
    },
    // 建表语句里的全部表和索引的名字（备份的核对用：备份里应当一个不少）
    schemaNames() { return SCHEMA_NAMES.slice(); },
    close() { db.close(); }
  };

  // ---- 对外的接口（见文件开头的规则） ----
  // 每个方法同步执行 impl 里的同名方法，把结果包成 Promise（出错时是被拒绝的 Promise）。tx 不对外。
  // 事务回调（同步的）里调用对外的接口直接抛错，不返回 Promise：回调里本来就不能 await，这样写错了马上就会发现（事务回滚）。
  const SYNC_METHODS = new Set(['rateKey', 'configureListing', 'schemaNames']);
  const INTERNAL = new Set(['tx']);
  const api = {};
  for (const [k, v] of Object.entries(impl)) {
    if (INTERNAL.has(k)) continue;
    if (typeof v !== 'function') { api[k] = v; continue; }
    if (SYNC_METHODS.has(k)) { api[k] = v.bind(impl); continue; }
    api[k] = function () {
      if (txDepth > 0) throw new Error('store.' + k + '：事务回调里不能调用对外的接口（回调必须同步，只用 store.js 内部的方法）');
      if (trace) trace('call', k);
      try { return Promise.resolve(impl[k].apply(impl, arguments)); } catch (e) { return Promise.reject(e); }
    };
  }
  if (opts && opts.testTx) api._testTx = (fn) => { try { return Promise.resolve(impl.tx(() => fn(impl))); } catch (e) { return Promise.reject(e); } };
  return api;
}
module.exports = { createStore, EMPTY_PROFILE, LEDGER_MAX, KB_GAP_DAYS, RETENTION, monthsBefore, MAX_ATTEMPTS, CODE_TTL_MS, PROOF_TTL_MS, addDays, jstToday, safeCode, UNAUTH_PURPOSES };
