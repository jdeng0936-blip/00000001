// 合成的压测数据（docs/loadtest-2026-12.md）：往一个已经迁移好的、空的 PostgreSQL 库里灌 N 个假用户（默认 100 万）和他们 13 个月的数据。
// 只用 Node 自带的模块和 pg（已有的依赖）。按账号的数据（连同留痕、发件箱、提醒发送记录、限流记录这些量大的表）在 JS 里一个账号一个账号地算好，
// 几个线程（worker_threads，--jobs 个，各自一个连接）并行，一批几千个账号用 INSERT … SELECT FROM unnest($1::text[], …) 写进去；
// 不属于哪个账号的（服务商、账单、全站每天的用量）在库里用 INSERT … SELECT generate_series 生成。
//
// 用法（只给压测用的库，绝不能对正式库跑）：
//   DATABASE_URL=postgres://…/zn1m node tools/gen-dataset.js [--users=1000000] [--seed=1] [--now=2026-12-09 或 2026-12-09T03:00] [--jobs=3] [--batch=2000] [--mute=30]
//   - --mute 是收到确定申告的邮件以后点“我今年不用申告”的人占百分之几（0 到 100，默认 30）：上线前没有真实的数字，纯粹是假设的。
//   - 库里 users 表不是空的就拒绝（不会往有数据的库里掺假数据）；先按 src/pg/ 迁移到最新（和 npm run db:migrate 一样）。
//   - 灌数据时先去掉二级索引和外键（记下定义），灌完按原样建回来、核对和灌之前一模一样，再 ANALYZE。中途失败时打印要手动执行的建回语句。
//   - 同一个 --seed、--users、--now 生成的数据一样（伪随机全由 seed 和账号的序号算出来，不用 Math.random、不用库的 random()；
//     几个线程谁先写完不影响每一行的内容，只影响行在磁盘上的先后和自增的 seq、id 列）。
//   - --now 只写日期时按那天的 03:00Z（日本时间中午）；不写按现在的时刻。“现在”决定提醒记录占到哪一档（见下面），跑定时提醒要和这里同一天。
//   - 输出一行 JSON：每张表的行数、库的大小、每一步的用时。灌完用 node tools/dataset-check.js 核对数据像不像真的（见那个文件）。
// 压测脚本（tools/loadtest.js 的 SYNTH_USERS）用 synthUser(seed, i) 算出第 i 个账号的编号和令牌、用 traitsOf(seed, N, i) 挑这个月活跃的账号，直接登录。
//
// 数据一看就是假的：邮箱都是 u<序号>@example.invalid、p<序号>@example.invalid（.invalid 不会是真实域名），没有人名；
// 对话、咨询、备注都是“（合成数据）”开头的固定句子；令牌是按 seed 算出来的，谁都能算出来，所以这种库绝不能对外开放。
//
// ==== 数据的模型（docs/tech-stack-options.md“目标 100 万+ 用户”第一部分的容量模型；都可以按真实数据再调；2026-12-15 改写，改了什么见 docs/loadtest-2026-12.md 第 8 节） ====
// 时间：注册时间在最近 13 个月零 2 天（397 天）里均匀分布；账号的序号越小注册得越早（users 表在磁盘上按注册的先后，和真实的一样）。
//   每个账号的每一行（留痕、发件箱、提醒记录、限流记录、事件、缴费、对话、咨询、登录的设备……）都在这个账号注册之后、“现在”之前；
//   日期列（完成日期、缴费日）不晚于记下它的那一刻。
//   多出的 2 天：最早注册的那批账号在头两天留下的行已经超过 13 个月，让保存期限的任务第一次跑有事可做（注册那天的几行留痕、验证码邮件）。
// 活跃：按 30 天一段往前切（第 0 段是最近 30 天）。注册的那一段算活跃；之后每一段 25% 的概率活跃，最近 30 天是否活跃由序号定
//   （(i × 7919) mod 100 < 25，加上最近 30 天注册的和重度用户，tools/loadtest.js 按同一个规则挑人，traitsOf 的 activeNow），
//   所以每个月活跃的约占当时已注册的 30%（再加上当月新注册的），越近的月份已注册的人越多、活跃的越多、行越多（每月的量随活跃人数线性增长）。
//   活跃的一段里来 1 到 4 次（注册那一段另加 0 到 2 次），在这一段里均匀分布；每次 1 到 2 行留痕（保存进度、改概况）；
//   事件、缴费、对话、咨询、绑邮箱、找回登录都发生在某一次来的时候。最近 24 小时和以前的每一天用同一个模型（没有“今天”另加的），
//   一天里来过的约占已注册的 3%（日活约是月活的十分之一；容量模型没有说日活，这是假设），tools/dataset-check.js 核对最近一天和前 7 天的中位数差不多。
// 重度用户：1%，每一段都活跃、每段来的次数 5 倍；事件 10 到 30 条、缴费记录都用且补记 10 到 50 个月、每段都问助手（10 到 39 句）、
//   咨询的概率 10 倍、文书草稿 10 倍、找回登录 2 到 6 次。平均下来留痕、事件、缴费约是普通账号的 9 到 13 倍（tools/dataset-check.js 报）。
// 账号：在留资格按 工作 35%、留学 15%、家族 10%、配偶 10%、永住 8%、无 7%、高度人才 5%、特定技能 5%、经营 3%、短期 2%；
//   在留期限多数在今后 1 到 1,100 天，约 2% 已经过了 30 天以内；70% 有社保。
// 邮箱：50% 绑了邮箱（重度用户 80%），60% 是注册那次绑的、其余在之后某一次来的时候；绑了的 80%（也就是全部账号的约 40%，容量模型的“40 万人开了提醒”）
//   绑完马上开了提醒。绑邮箱先发一封验证码（一定发出去了：用它绑上的）。绑了的 1% 退过信：退的是绑上以后的某一封（不会是绑邮箱那封验证码），
//   那一封记成失败，之后不再给这个邮箱发任何邮件。
// 找回登录（sessions 里 via=recover 的设备）：只有绑了邮箱的账号才会有，绑了的一半找回过 1 到 2 次（绑之后至少一小时）：每次一封验证码（发出去了、用过）、
//   一封“有新设备登录”的通知；另有 20% 要过一次验证码没有用（只有这种和通知会随机记成失败）。最近 24 小时（加 10 分钟）里的验证码另有 email_challenges 的一行（用过的记着用的时刻；purgeExpired 删过期一天以后的）。
// 提醒邮件和提醒发送记录（reminder_sends）：只给开着提醒、没退信的账号，用 src/scheduler.js 的 mailableOf 按这个账号现在的数据算出提醒（rkey 和定时任务算的一样）；
//   “每年”的几件（年末调整、确定申告、住民税）往前一年、两年也算一次（文字不带年份，rkey 一样）；年末调整和住民税只占 7 天前那一档（引擎的 once）；
//   确定申告的第一封（也记成 7 这一档）从 2 月 16 日起占（引擎的 first）。以前几年的也这样造（那时第一封还是 3 月 8 日，只是让表里有各个年份的行）。
//   4-5 标了完成的，从标的那一刻起，那一次的年末调整和确定申告不再占档（3月16日到9月标的算刚过去的那一次，完成日期记 3月15日，和引擎的 doneDate 一样）；收到确定申告邮件的人里有 --mute 说的那么多，收到以后 3 天内点了
//   “我今年不用申告”（reminder_mutes 一行、留痕一行），之后那一次不再占档。以前几年的也这样造（那时还没有这个按钮，只是让表里有各个年份的行）。
// 按“每小时一轮、日本时间 9 点以后才跑”的稳态补出
//   以前每一轮会占的档：一条提醒从“开了提醒”和“算得出这一条”（引擎只用那一刻以前记下的事件、缴费、考试计划算时有这一条）两者中晚的那一刻起，
//   下一轮占当时那一档（更早的档记成 skipped），之后到期前 1 天、当天各一档，同一轮的几条合成一封，时间是那一轮的时刻。
//   “现在”之前最后一轮已经占过的都在库里，所以在同一天里再跑一轮提醒只会排上一轮之后才开提醒、才记下的那几条（和稳态的每小时一轮一样）；
//   日本时间 9 点之前生成的，今天的档还没占，跑一轮就是一天里的第一轮。缴费记录以前每个月的下一期、以前做完的任务的提醒没有补（只有现在还算得出来的）。
// 发件箱：上面的提醒、验证码、通知三种；已发出的约 96% 到 98%、丢弃 2%（只有提醒）、失败 2%（放弃重试，tries 6），最近一小时的 30% 还在排队。
//   验证码发出或放弃以后马上清掉正文和地址（和 store 的 markSent、markFailed 一样），别的 30 天以前的正文和地址已经清掉（和 purgeExpired 跑过以后一样）。
// 事件：普通账号 45% 没有，其余每人 1 到 6 条；记的时刻在某一次来的时候，日期在记的那天往前 7 天到往后 30 天。
// 已完成的任务：每人 0 到 10 个（users.done 和 done_log 一致），完成的日子在某一次来的时候。
// 缴费记录：25% 的账号用：第一次用的时候补记以前的年金、医保各 1 到 18 期（缴纳日是期限和补记那天里早的那个，不会晚于补记的那天）、
//   之后来的时候三成的概率记当月的一期；住民税（当年度 1 到 4 期）在当年度（6 月起）的某一次来的时候记，缴了的缴纳日是那一天。
// 日语考试：10% 有计划、6% 有成绩。助手对话：活跃的一段里 20% 的概率问助手，问 1 到 24 句（100 万用户每天约 4 万句，容量模型说 2.5 万到 5 万），
//   每句几十到几百字、记的花费 300 到 1,500 微美元（不是真实的单价：压得低，100 万用户一天约 40 美元、一个月约 1,100 美元，
//   用不完 src/aicost.js 默认的全站上限（每天 300、每月 6,000 美元），压测时问助手不会因为合成数据的花费被拒），15% 用便宜的模型；chat_history 只存最后 10 轮（和 assistant 的 HISTORY_KEEP 一样）。
//   每个账号每天的 AI 花费（ai_user_spend）：最近三个日本日（今天、昨天、前天）问过的，每天一行；前天的已经过了 2 天的保存期限（像午夜以后保存期限还没跑），
//   保存期限的任务第一次跑有事可做。全站每天的用量（ai_usage）由所有账号问的每一句按日本日、按模型加起来（和 ai_user_spend 同一天的合计一样）。
// 服务商：账号数的 0.2%（100 万时 2,000 家，最少 20 家），在最早的 367 天里陆续入驻（编号越小越早），80% 在架；经申请入驻的每月一张账单（入驻以后的月份，
//   最多 13 个月）；入驻申请是服务商数的 1.5 倍。咨询只发给发的那一刻已经入驻、在架的服务商；状态：有回复的是 replied 或 closed，没有的 sent、viewed、closed。
// 留痕（audit）：上面每次来、每件事的行（建号、绑邮箱、开提醒、找回、记事件、完成任务、记缴费、考试、咨询、草稿），平均每个账号约 17 行；
//   每次来另有 5% 的概率带一行不属于账号的（服务商、账单的操作，指向那一刻已经入驻的服务商）。
// 限流记录（rate_events）：由最近 24 小时里上面生成的动作按 src/server.js 的规则推出来（每个动作记哪几个 key 和 server.js 一样，一次一行）：
//   新建账号 signup-ip；记事件 ev-u；第一次用缴费记录 ledger-bulk、之后每记一期 ledger-u；考试 exam-u；新建草稿 form-new；问助手一句 chat-u、chat-ip；
//   发咨询 inq-u、inq-ip、inq-up（账号 + 服务商）；绑邮箱要验证码 req-bind-ue（账号 + 邮箱）、req-bind-em、req-ip、req-u、code-new-all，核对 ver-ip、ver-u；
//   找回登录要验证码 req-recover-ie（来源地址 + 邮箱）、req-recover-em、req-ip，核对 ver-ip。没有对应动作的读请求不记（server.js 也不记）。
//   key 和 src/server.js 一样是“前缀:sha256”或“前缀:sha256:sha256”，值是这个账号的编号、邮箱、常用的来源地址、服务商编号；两个哈希的占多少是推出来的，
//   tools/dataset-check.js 报。全站助手的 chat-all 按分钟累计在 rate_minutes（由最近 24 小时的 chat-u 行按分钟数出来）。
// 容量模型说第一年的库约 30 GB（不含照片）；这里的对话和留痕比那个估计小（重复的句子压缩后很小），实际大小见输出和 docs/loadtest-2026-12.md。
// 和真实还对不上的（docs/loadtest-2026-12.md 第 6 节）：一个账号的行是一起写进去的（真实的分散在 13 个月里），留痕、发件箱等按时间删时要读的页比真实的多；
//   请求和动作的比例是推的，没有真实的日志；只读的请求、页面上改草稿这类不留行的动作没有限流记录以外的痕迹。
const crypto = require('node:crypto');
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');
const pg = require('pg');

const DAY = 864e5, HOUR = 3600e3, MIN = 60e3;
const SPAN = 397 * DAY; // 注册时间的范围
const WIN = 30 * DAY, NWIN = Math.ceil(SPAN / WIN); // 30 天一段
const HEAVY = 0.01, ACTIVE = 0.25, HEAVY_VISITS = 5;
// 第 i 个合成账号的编号和令牌（压测脚本用同一个算法登录）。编号是 UUID 的样子（md5 排成 8-4-4-4-12）
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const uuidOf = (h) => h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20, 32);
const synthUser = (seed, i) => ({ id: uuidOf(md5(seed + ':u:' + i)), token: 'synth-' + md5(seed + ':t:' + i) + md5(seed + ':t2:' + i) });
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
// 账号 i 的伪随机数（mulberry32，按 seed、盐和 i 起头）
function rngOf(seed, i, salt) {
  let a = parseInt(md5(seed + ':' + salt + ':' + i).slice(0, 8), 16) >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
// 账号 i 的几个特征（不看“现在”，压测脚本不用知道生成时的 --now）：
// frac 注册时间在 397 天里的位置（0 最早），heavy 重度用户，recent 最近 30 天注册的，activeNow 最近 30 天活跃
function traitsOf(seed, N, i) {
  const r = rngOf(seed, i, 'trait');
  const frac = (i + r()) / N, heavy = r() < HEAVY;
  const recent = frac * (SPAN - MIN) >= SPAN - WIN, base = (i * 7919) % 100 < ACTIVE * 100;
  return { frac, heavy, recent, activeNow: base || heavy || recent };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];
const wpick = (r, pairs) => { let x = r() * pairs.reduce((a, p) => a + p[1], 0); for (const p of pairs) { x -= p[1]; if (x < 0) return p[0]; } return pairs[0][0]; };
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString();
const jstDay = (ms) => Math.floor((ms + 9 * HOUR) / DAY) * DAY; // 日本时间的日历日（UTC 零点的毫秒；这一刻也正是日本时间 9 点）
const jstYmd = (ms) => ymd(jstDay(ms));

// --now 的写法：YYYY-MM-DD 或 YYYY-MM-DDTHH:MM（UTC）。gen-dataset 和 dataset-check 共用；不对就抛错
function nowArg(s) {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(s) || isNaN(nowOf(s))) throw new Error('--now 写成 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM（UTC）');
  return s;
}
function parseArgs(argv) {
  const o = { users: 1000000, seed: 1, now: null, jobs: 3, batch: 2000, mute: 30 };
  for (const a of argv) {
    const m = /^--(users|seed|now|jobs|batch|mute)=(.+)$/.exec(a);
    if (!m) throw new Error('不认识的参数：' + a + '（见 tools/gen-dataset.js 开头）');
    if (m[1] === 'now') o.now = nowArg(m[2]); else {
      const n = Number(m[2]); if (m[1] === 'mute' ? !/^\d+$/.test(m[2]) || n > 100 : !Number.isInteger(n) || n < 1) throw new Error('--' + m[1] + (m[1] === 'mute' ? ' 须是 0 到 100 的整数' : ' 须是正整数')); o[m[1]] = n;
    }
  }
  if (o.users > 5000000) throw new Error('--users 最多 5000000');
  if (o.jobs > 16) throw new Error('--jobs 最多 16');
  return o;
}
// --now 的毫秒：只写日期时是那天的 03:00Z（日本时间中午，和改之前一样）
const nowOf = (s) => (s ? Date.parse(s.length === 10 ? s + 'T03:00:00Z' : s + ':00Z') : Date.now());

// ==== 按账号在 JS 里算的表 ====
// 每批返回 { 表名: { 列名: [值…] } }，由 insertCols 写进去
const COLS = {
  users: [['id', 'text'], ['token_hash', 'text'], ['created_at', 'text'], ['consent_version', 'text'], ['consent_at', 'text'], ['profile', 'text'], ['done', 'text'], ['plan', 'text'], ['auth', 'text'], ['version', 'int']],
  user_emails: [['user_id', 'text'], ['email', 'text'], ['verified_at', 'text'], ['consent_version', 'text'], ['remind_opt_in_at', 'text'], ['unsub_token', 'text'], ['bounced_at', 'text']],
  sessions: [['token_hash', 'text'], ['user_id', 'text'], ['created_at', 'text'], ['last_used_at', 'text'], ['via', 'text']],
  events: [['id', 'text'], ['user_id', 'text'], ['type', 'text'], ['date', 'text'], ['note', 'text'], ['created_at', 'text'], ['done_on', 'text']],
  done_log: [['user_id', 'text'], ['node_id', 'text'], ['done_on', 'text'], ['due_on', 'text']],
  ledger_items: [['id', 'text'], ['user_id', 'text'], ['kind', 'text'], ['period', 'text'], ['via', 'text'], ['due', 'text'], ['due_src', 'text'], ['paid_on', 'text'], ['on_time', 'text'], ['method', 'text'], ['receipt', 'text'], ['backfill', 'int'], ['created_at', 'text'], ['updated_at', 'text']],
  exam_plans: [['id', 'text'], ['user_id', 'text'], ['exam_id', 'text'], ['session_id', 'text'], ['target', 'text'], ['dates', 'text'], ['created_at', 'text'], ['updated_at', 'text']],
  exam_results: [['id', 'text'], ['user_id', 'text'], ['exam_id', 'text'], ['taken_on', 'text'], ['session_id', 'text'], ['level', 'text'], ['score', 'int'], ['passed', 'text'], ['cert_on', 'text'], ['note', 'text'], ['applied', 'int'], ['created_at', 'text'], ['updated_at', 'text']],
  chat_history: [['user_id', 'text'], ['messages', 'text'], ['updated_at', 'text'], ['round_times', 'text'], ['oldest_at', 'text']],
  ai_user_spend: [['user_id', 'text'], ['day', 'text'], ['cost_micro', 'bigint'], ['chats', 'bigint'], ['created_at', 'text']],
  form_drafts: [['id', 'text'], ['user_id', 'text'], ['form_id', 'text'], ['form_checked_on', 'text'], ['vals', 'text'], ['judgment', 'text'], ['created_at', 'text'], ['updated_at', 'text'], ['version', 'int']],
  inquiries: [['id', 'text'], ['user_id', 'text'], ['provider_id', 'text'], ['node_id', 'text'], ['category', 'text'], ['summary', 'text'], ['consent_at', 'text'], ['status', 'text'], ['created_at', 'text'], ['form_draft_id', 'text'], ['form_snapshot', 'text'], ['last_at', 'text']],
  replies: [['id', 'text'], ['inquiry_id', 'text'], ['text', 'text'], ['created_at', 'text']],
  form_reviews: [['inquiry_id', 'text'], ['provider_id', 'text'], ['fields', 'text'], ['judgment', 'text'], ['note', 'text'], ['confirmed_at', 'text'], ['confirmed_by', 'text'], ['attested_at', 'text'], ['updated_at', 'text']],
  audit: [['at', 'text'], ['user_id', 'text'], ['action', 'text'], ['detail', 'text']],
  outbox: [['id', 'text'], ['user_id', 'text'], ['kind', 'text'], ['to_addr', 'text'], ['subject', 'text'], ['body', 'text'], ['headers', 'text'], ['status', 'text'], ['tries', 'int'], ['next_try_at', 'text'], ['last_error', 'text'], ['created_at', 'text'], ['sent_at', 'text'], ['prio', 'int']],
  reminder_sends: [['user_id', 'text'], ['rkey', 'text'], ['due', 'text'], ['stage', 'int'], ['status', 'text'], ['outbox_id', 'text'], ['created_at', 'text']],
  reminder_mutes: [['user_id', 'text'], ['topic', 'text'], ['due', 'text'], ['created_at', 'text']],
  email_challenges: [['id', 'text'], ['purpose', 'text'], ['user_id', 'text'], ['email', 'text'], ['code_hash', 'text'], ['attempts', 'int'], ['expires_at', 'text'], ['used_at', 'text'], ['created_at', 'text']],
  rate_events: [['bucket', 'text'], ['at', 'bigint']]
};
const JS_TABLES = Object.keys(COLS);

const STATUS_W = [['work', 35], ['student', 15], ['family', 10], ['spouse', 10], ['pr', 8], ['none', 7], ['hsp', 5], ['ssw', 5], ['biz', 3], ['short', 2]];
const CHAT_Q = ['（合成数据）在留更新要提前多久准备？', '（合成数据）搬家以后住民登记怎么办？', '（合成数据）年金的缴款单丢了怎么办？', '（合成数据）换工作要通知入管吗？', '（合成数据）永住申请需要哪些材料？', '（合成数据）国保和社保有什么区别？'];
const CHAT_A = '【A】（合成数据）这是一段用来压测的固定回答，内容不对应任何真实的问题。按你的情况，先看路线页上的下一步，再对照官方说明核实具体的期限和材料。';
const VISIT_ACTIONS = ['state.sync', 'state.sync', 'state.sync', 'profile.update'];
const GLOBAL_ACTIONS = ['provider.active', 'provider.notify', 'invoice.issue', 'invoice.paid', 'papply.submit', 'inquiry.reply', 'provider.claim'];
const HISTORY_KEEP_ROUNDS = 10; // src/assistant.js 的 HISTORY_KEEP（20 条，即 10 轮）
const AI_MODELS = ['claude-sonnet', 'claude-haiku']; // 全站用量里的两种（合成数据的标签，不对应真实的模型编号）；15% 的句子用第二种
const BACKOFF_TRIES = 6; // 放弃重试时的 tries（src/store-common.js 的 BACKOFF_MIN 有 5 档，第 6 次失败才放弃）
const ALL_HASH = sha256('all'); // rateKey('code-new-all', 'all') 的值

// 提醒用的几个函数（src/scheduler.js 的同一份；线程里第一次用时才 require）
let SCHED = null;
const sched = () => SCHED || (SCHED = { createEngine: require('../src/engine'), ...require('../src/scheduler'), ...require('../src/store-common') });

// 开了提醒以后，t 这一刻以后的第一轮：日本时间 9 点前的是当天 9 点；9 点到 23 点的是下一个整点；23 点以后的是第二天 9 点
function firstRunAt(t) {
  const h = new Date(t + 9 * HOUR).getUTCHours();
  return h < 9 ? jstDay(t) : h < 23 ? Math.ceil(t / HOUR) * HOUR : jstDay(t) + DAY;
}
// 一条提醒的第一档从哪天起占（日历日的毫秒数）：带 first 的是那一天，别的是到期前 7 天
const startOf = (it) => (it.first ? Date.parse(it.first + 'T00:00:00Z') : Date.parse(it.due + 'T00:00:00Z') - 7 * DAY);
// 一个开着提醒的账号以前每一轮占过的档（见开头“提醒邮件和提醒发送记录”）。list 的每一条可以带 from（这一条最早什么时候算得出来，毫秒）；
// 这一条从 optInAt 和 from 两者中晚的那一刻以后的第一轮起才占档；带 until 的（标了完成、点了“今年不用”的毫秒）从那一刻起不再占；once 的只占 7 天前那一档；带 first 的（确定申告）第一档从那一天起，别的从 7 天前起。返回 [{ at（那一轮的时刻）, claims: [{ rkey, due, stage, skipped: [档…] }] }]，按时刻排好
function reminderRuns(list, optInAt, nowMs, spreadMs) {
  const { stageOf } = sched();
  const runs = new Map();
  const put = (at, c) => { if (at + spreadMs >= nowMs) return; if (!runs.has(at)) runs.set(at, []); runs.get(at).push(c); };
  for (const it of list) {
    const firstAt = firstRunAt(it.from > optInAt ? it.from : optInAt), firstDay = jstDay(firstAt);
    const d = Date.parse(it.due + 'T00:00:00Z');
    const x0 = Math.max(startOf(it), firstDay);
    if (x0 > d) continue;
    const s0 = stageOf(Math.round((d - x0) / DAY));
    if (it.once && s0 !== 7) continue;
    const claim = (at, c) => { if (it.until == null || at + spreadMs < it.until) put(at, c); };
    claim(x0 === firstDay ? firstAt : x0, { rkey: it.rkey, due: it.due, dl: it.dl, stage: s0, early: d - x0 > 7 * DAY, skipped: [7, 1, 0].filter((s) => s > s0) });
    if (it.once) continue;
    if (s0 === 7) claim(d - DAY, { rkey: it.rkey, due: it.due, dl: it.dl, stage: 1, skipped: [] });
    if (s0 !== 0) claim(d, { rkey: it.rkey, due: it.due, dl: it.dl, stage: 0, skipped: [] });
  }
  return [...runs.entries()].sort((a, b) => a[0] - b[0]).map(([at, claims]) => ({ at: at + spreadMs, claims }));
}
// “每年”的几件往前一年、两年（文字里没有年份，rkey 一样，只有到期日不同；past 标出是补的）
function withPastYears(list) {
  const out = list.slice(), seen = new Set(list.map((x) => x.rkey + x.due));
  for (const x of list) {
    if (x.tag !== '每年') continue;
    for (const k of [1, 2]) { const due = (+x.due.slice(0, 4) - k) + x.due.slice(4); if (!seen.has(x.rkey + due)) { seen.add(x.rkey + due); out.push(Object.assign({}, x, { due, past: true }, x.first ? { first: (+x.first.slice(0, 4) - k) + x.first.slice(4) } : {})); } }
  }
  return out;
}
// 一个到期日属于哪一次税务（3月16日到第二年3月15日，和引擎的 taxCycle 一样）
const taxCycleOf = (day) => +day.slice(0, 4) + (day.slice(5) <= '03-15' ? 0 : 1);
// 标完成时记哪一天（和引擎的 doneDate 一样）：4-5 在 3月16日到9月30日标的记刚过去的 3月15日，别的都是当天
const doneDateOf = (node, day) => (node === '4-5' && day.slice(5) > '03-15' && day.slice(5) < '10-01' ? day.slice(0, 4) + '-03-15' : day);
// 每条提醒最早什么时候算得出来：engineAt(s) 是只用 s 这一刻以前记下的数据建的引擎。只看会占档的几条（claimed：不看 from 时 reminderRuns 占了档的），
// 对 times（记下数据的各个时刻，开提醒以后的）里离这几条的日子不远（第一档开始前 1 天到到期后 1 天，只有这些会影响占档）的每个时刻 s，
// s 以前还算不出来的，from 记成 s（时刻从早到晚，留下的是最晚的那个）。往前补的“每年”那几条按 rkey 看（引擎按“现在”算，算出的是今年那一条）。返回建了几个引擎
function markFrom(full, claimed, times, engineAt, mailableOf) {
  const items = full.filter((x) => claimed.has(x.rkey + '|' + x.due));
  if (!items.length) return 0;
  const dues = items.map((x) => Date.parse(x.due + 'T00:00:00Z'));
  let built = 0;
  for (const s of times) {
    const rel = [];
    for (let k = 0; k < items.length; k++) if (s >= startOf(items[k]) - DAY && s <= dues[k] + DAY) rel.push(items[k]);
    if (!rel.length) continue;
    const have = new Set(), haveK = new Set();
    for (const y of mailableOf(engineAt(s))) { have.add(y.rkey + '|' + y.due); haveK.add(y.rkey); }
    built++;
    for (const x of rel) if (!(x.past ? haveK.has(x.rkey) : have.has(x.rkey + '|' + x.due))) x.from = s;
  }
  return built;
}
// 按时刻排好的服务商 [[编号, 入驻的毫秒]…] 里 t 以前入驻的有几家
const nBefore = (list, t) => { let lo = 0, hi = list.length; while (lo < hi) { const m = (lo + hi) >> 1; if (list[m][1] < t) lo = m + 1; else hi = m; } return lo; };
const provAt = (rr, list, t) => { const k = nBefore(list, t); return k ? list[Math.floor(rr() * k)][0] : null; };

function genBatch(ctx, from, to) {
  const { seed, N, nowMs, nodeIds, evTypes, terms, formId, formCheckedOn } = ctx;
  const provAll = ctx.providers || [], provActive = provAll.filter((p) => p[2]);
  const out = {}; for (const t of JS_TABLES) { out[t] = {}; for (const [c] of COLS[t]) out[t][c] = []; }
  const push = (t, vals) => { const cols = COLS[t]; for (let k = 0; k < cols.length; k++) out[t][cols[k][0]].push(vals[k] === undefined ? null : vals[k]); };
  const muteShare = (ctx.mute == null ? 30 : ctx.mute) / 100;
  const daily = {}; // 日本日 → [第一种模型的句数, 花费, 第二种的句数, 花费]（全站用量 ai_usage 由主线程加起来写）
  const stats = { engines: 0 };
  const today = jstYmd(nowMs), dayAgo = nowMs - DAY;
  const S = ctx.remind === false ? null : sched();
  for (let i = from; i < to; i++) {
    const tr = traitsOf(seed, N, i), H = tr.heavy;
    const r = rngOf(seed, i, 'user'), ra = rngOf(seed, i, 'act'), rm = rngOf(seed, i, 'mail');
    const { id, token } = synthUser(seed, i);
    const created = nowMs - SPAN + Math.floor(tr.frac * (SPAN - MIN));
    const cap = (t) => Math.min(nowMs - 1000, Math.max(created, t));
    const email = 'u' + i + '@example.invalid';
    const ipAddr = (() => { const h = parseInt(md5(seed + ':ip:' + i).slice(0, 6), 16); return '10.' + ((h >> 16) & 255) + '.' + ((h >> 8) & 255) + '.' + (1 + (h & 255) % 250); })();
    // 限流记录：最近 24 小时里的动作按 src/server.js 的规则各记几个 key（一次一行）
    let hk = null;
    const rate = (t, keys) => {
      if (!(t > dayAgo && t <= nowMs)) return;
      if (!hk) hk = { u: sha256(id), ip: sha256(ipAddr), e: sha256(email) };
      for (const k of keys) push('rate_events', [k[0] + ':' + k.slice(1).map((x) => (x === 'all' ? ALL_HASH : x.startsWith('p:') ? sha256(x.slice(2)) : hk[x])).join(':'), t]);
    };
    // ---- 来的时刻：活跃的每一段里均匀地来几次 ----
    const visits = [created + 30e3];
    const wC = Math.min(NWIN - 1, Math.floor((nowMs - created) / WIN)), byWin = [];
    for (let w = wC; w >= 0; w--) {
      if (!(w === wC || H || (w === 0 ? tr.activeNow : ra() < ACTIVE))) continue;
      const lo = Math.max(created + MIN, nowMs - (w + 1) * WIN), hi = Math.min(nowMs - MIN, nowMs - w * WIN);
      if (hi <= lo) continue;
      const k = (w === wC ? Math.floor(ra() * 3) : 1 + Math.floor(ra() * 4)) * (H ? HEAVY_VISITS : 1), mine = [];
      for (let j = 0; j < k; j++) mine.push(Math.floor(lo + ra() * (hi - lo)));
      for (const v of mine) visits.push(v);
      byWin.push(mine.sort((a, b) => a - b));
    }
    visits.sort((a, b) => a - b);
    // after 之后的某一次来（加几分钟），没有就是 null
    const vat = (rr, after) => {
      let lo = 0, hi = visits.length; while (lo < hi) { const m = (lo + hi) >> 1; if (visits[m] < after) lo = m + 1; else hi = m; }
      if (lo >= visits.length) return null;
      return cap(visits[lo + Math.floor(rr() * (visits.length - lo))] + Math.floor(rr() * 300e3));
    };
    const audit = (at, action, detail) => push('audit', [iso(at), id, action, detail == null ? null : JSON.stringify(detail)]);
    audit(created, 'user.create', { consentVersion: terms });
    rate(created, [['signup-ip', 'ip']]);
    for (const v of visits.slice(1)) {
      const n = r() < 0.3 ? 2 : 1;
      for (let k = 0; k < n; k++) audit(cap(v + k * 20e3), pick(r, VISIT_ACTIONS), r() < 0.5 ? null : { n: Math.floor(r() * 100) });
      if (r() < 0.05) { const at = cap(v + 1000), pid = provAt(r, provAll, at), act = pick(r, GLOBAL_ACTIONS); if (pid) push('audit', [iso(at), null, act, JSON.stringify({ id: pid })]); }
    }
    // ---- 账号 ----
    const status = wpick(r, STATUS_W);
    const entry = ymd(created - Math.floor(r() * 8 * 365 * DAY));
    const addr = ymd(Date.parse(entry) + Math.floor(r() * 14) * DAY);
    const exp = status === 'pr' || status === 'none' ? '' : ymd(r() < 0.02 ? nowMs - Math.floor(r() * 30) * DAY : nowMs + Math.floor(1 + r() * 1100) * DAY);
    const usesLedger = H || r() < 0.25;
    const ledgerAt = usesLedger ? vat(r, created) : null;
    const ledgerOn = usesLedger ? jstYmd(ledgerAt) : '';
    const trips = []; const nt = Math.floor(r() * 3);
    for (let k = 0; k < nt; k++) { const s = nowMs - Math.floor(30 + r() * 900) * DAY; trips.push([ymd(s), ymd(s + Math.floor(3 + r() * 30) * DAY)]); }
    const profile = { status, entry, addr, exp, ins: r() < 0.7, age: true, lic: r() < 0.3, pr: r() < 0.4, arrive: entry, work: status === 'work' || status === 'hsp' ? entry : '', married: '', hsp: '0', jp: pick(r, ['', 'n1', 'n2', 'n3']), pay: true, trips,
      setup: pick(r, ['', 'done', 'done', 'skipped']), lifeGoal: pick(r, ['', 'work', 'pr', 'undecided', 'return']), goalYears: '', spouseKind: '', kids: '', parents: '', job: '', cond: {}, condOn: '',
      city: usesLedger ? pick(r, ['osaka-shi', 'osaka-other', 'other']) : '', jumin: usesLedger ? pick(r, ['normal', 'special', 'unknown']) : '', ledgerOn, priorities: [] };
    let taxDoneAt = null; // 4-5 标完成的那一刻
    const nDone = Math.floor(r() * 11), done = {}, eng = { events: [], doneLog: [], ledger: [], examPlans: [], examResults: [] };
    for (let k = 0; k < nDone; k++) {
      const n = nodeIds[Math.floor(r() * nodeIds.length)]; if (done[n]) continue; done[n] = true;
      const at = vat(r, created);
      if (n === '4-5') taxDoneAt = at;
      const on = doneDateOf(n, jstYmd(at));
      push('done_log', [id, n, on, null]); eng.doneLog.push({ nodeId: n, doneOn: on, dueOn: null });
      audit(at, 'task.done', { id: n, on: true });
    }
    eng.doneLog.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
    const userRow = [id, sha256(token), iso(created), terms, iso(created), JSON.stringify(profile), JSON.stringify(done), '{}', JSON.stringify({ mail: false, cal: false, push: false }), Math.floor(r() * 30)];
    push('users', userRow);
    // ---- 事件 ----
    const nEv = H ? 10 + Math.floor(r() * 21) : r() >= 0.45 ? 1 + Math.floor(r() * 6) : 0;
    for (let k = 0; k < nEv; k++) {
      const at = vat(r, created), date = ymd(jstDay(at) + (Math.floor(r() * 38) - 7) * DAY), evId = uuidOf(md5(seed + ':e:' + i + ':' + k));
      const type = pick(r, evTypes), note = r() < 0.2 ? '（合成数据）备注' : null, doneOn = r() < 0.3 && date < today ? date : null;
      push('events', [evId, id, type, date, note, iso(at), doneOn]); eng.events.push({ id: evId, type, date, note, doneOn, at });
      audit(at, 'event.create', { type }); rate(at, [['ev-u', 'u']]);
    }
    eng.events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.at - b.at));
    // ---- 缴费记录：第一次用时补记以前的，之后来的时候记当月的；住民税在当年度来的时候记 ----
    if (usesLedger) {
      const s0 = new Date(jstDay(ledgerAt)); const have = new Set(); let n = 0;
      const item = (kind, period, at, backfill) => {
        const d = new Date(period + '-01T00:00:00Z'), paid = r() < 0.85;
        const due = ymd(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0));
        const t = cap(at), recOn = jstYmd(t); // 第一次用时补记的几十期是同一次保存（ledger-bulk），时刻一样
        // 缴纳日不晚于记下的那天（src/server.js 不收晚于今天的缴纳日）：补记的是期限和补记那天里早的那个
        const paidOn = paid ? (backfill && due < recOn ? due : recOn) : null;
        const row = { id: uuidOf(md5(seed + ':l:' + i + ':' + kind + ':' + period)), kind, period, via: paid && r() < 0.3 ? 'company' : 'self', due, due_src: 'rule', paid_on: paidOn, on_time: paid ? (paidOn <= due ? 'yes' : 'no') : null, method: paid ? pick(r, ['furikae', 'conbini', 'bank', 'app']) : null, receipt: null, backfill: backfill ? 1 : 0, created_at: iso(t), updated_at: iso(t), t };
        n++; have.add(kind + period);
        push('ledger_items', [row.id, id, kind, period, row.via, due, 'rule', row.paid_on, row.on_time, row.method, null, row.backfill, row.created_at, row.updated_at]);
        eng.ledger.push(row);
      };
      for (const kind of ['pension', 'health']) {
        const months = H ? 10 + Math.floor(r() * 41) : 1 + Math.floor(r() * 18);
        for (let k = 0; k < months; k++) item(kind, new Date(Date.UTC(s0.getUTCFullYear(), s0.getUTCMonth() - k, 1)).toISOString().slice(0, 7), ledgerAt, k > 0);
      }
      audit(ledgerAt, 'ledger.backfill', { n }); rate(ledgerAt, [['ledger-bulk', 'u']]);
      for (const v of visits) {
        if (v <= ledgerAt || r() >= (H ? 0.6 : 0.3)) continue;
        const period = jstYmd(v).slice(0, 7), kind = r() < 0.5 ? 'pension' : 'health';
        if (have.has(kind + period)) continue;
        const before = n; item(kind, period, v, false); const at = eng.ledger[eng.ledger.length - 1].t;
        audit(at, 'ledger.save', { n: n - before }); rate(at, [['ledger-u', 'u']]);
      }
      // 住民税：当年度（6 月起）的 1 到 4 期，在当年度开始以后、第一次用缴费记录以后的某一次来的时候记；缴了的缴纳日是那一天
      const fy = +today.slice(0, 4) - (today.slice(5, 7) < '06' ? 1 : 0), parts = 1 + Math.floor(r() * 4);
      const juminAt = vat(r, Math.max(ledgerAt + 1000, Date.UTC(fy, 5, 1) - 9 * HOUR));
      for (let k = 1; juminAt != null && k <= parts; k++) {
        const t = cap(juminAt), paidOn = r() < 0.7 ? jstYmd(t) : null;
        const row = { id: uuidOf(md5(seed + ':j:' + i + ':' + k)), kind: 'jumin', period: 'FY' + fy + '-' + k, via: 'self', due: null, due_src: null, paid_on: paidOn, on_time: null, method: null, receipt: null, backfill: 0, created_at: iso(t), updated_at: iso(t), t };
        push('ledger_items', [row.id, id, 'jumin', row.period, 'self', null, null, row.paid_on, null, null, null, 0, row.created_at, row.updated_at]);
        eng.ledger.push(row); rate(t, [['ledger-u', 'u']]);
      }
      if (juminAt != null) audit(juminAt, 'ledger.save', { n: parts });
      eng.ledger.sort((a, b) => (a.kind + a.period < b.kind + b.period ? -1 : 1));
    }
    // ---- 日语考试 ----
    if (r() < 0.1) {
      const at = vat(r, created), row = { id: uuidOf(md5(seed + ':ep:' + i)), exam_id: 'jlpt', session_id: pick(r, ['2026-12', '2027-07']), target: pick(r, ['N1', 'N2', 'N3']), dates: '{}', created_at: iso(at), updated_at: iso(at), t: at };
      push('exam_plans', [row.id, id, 'jlpt', row.session_id, row.target, '{}', row.created_at, row.updated_at]); eng.examPlans.push(row); audit(at, 'exam.plan.save'); rate(at, [['exam-u', 'u']]);
    }
    if (r() < 0.06) {
      const at = vat(r, created), pass = r() < 0.6;
      const row = { id: uuidOf(md5(seed + ':er:' + i)), exam_id: 'jlpt', taken_on: jstYmd(at), session_id: '2026-12', level: pick(r, ['N2', 'N3']), score: 60 + Math.floor(r() * 120), passed: pass ? 'yes' : 'no', cert_on: null, note: '', applied: 0, created_at: iso(at), updated_at: iso(at), t: at };
      push('exam_results', [row.id, id, 'jlpt', row.taken_on, row.session_id, row.level, row.score, row.passed, null, '', 0, row.created_at, row.updated_at]); eng.examResults.push(row); audit(at, 'exam.result.save'); rate(at, [['exam-u', 'u']]);
    }
    // ---- 助手对话：活跃的一段里问几句，chat_history 存最后 10 轮；每句的花费、模型；最近三个日本日每天的花费；全站每天的用量 ----
    const rounds = [];
    for (const mine of byWin) {
      if (!(H || r() < 0.2) || !mine.length) continue;
      const n = H ? 10 + Math.floor(r() * 30) : 1 + Math.floor(r() * 24), sessions = 1 + Math.floor(r() * 3);
      for (let k = 0; k < n; k++) rounds.push([cap(mine[Math.floor(r() * mine.length)] + (k % sessions) * 1000 + Math.floor(k / sessions) * 90e3 + Math.floor(r() * 60e3)), 300 + Math.floor(r() * 1200), r() < 0.15 ? 1 : 0]);
    }
    rounds.sort((a, b) => a[0] - b[0]);
    if (rounds.length) {
      const keep = rounds.slice(-HISTORY_KEEP_ROUNDS).map((x) => x[0]), msgs = [];
      for (let k = 0; k < keep.length; k++) msgs.push({ role: 'user', content: pick(r, CHAT_Q) }, { role: 'assistant', content: [{ type: 'text', text: CHAT_A.repeat(1 + Math.floor(r() * 6)) }] });
      push('chat_history', [id, JSON.stringify(msgs), iso(keep[keep.length - 1]), JSON.stringify(keep.map(iso)), iso(keep[0])]);
      const spend = new Map(), cut = jstDay(nowMs) - 2 * DAY;
      for (const [t, cost, m] of rounds) {
        const d = jstYmd(t), a = daily[d] || (daily[d] = [0, 0, 0, 0]); a[2 * m]++; a[2 * m + 1] += cost;
        rate(t, [['chat-u', 'u'], ['chat-ip', 'ip']]);
        if (jstDay(t) < cut) continue;
        const x = spend.get(d) || { cost: 0, n: 0, first: t }; x.cost += cost; x.n++; spend.set(d, x);
      }
      for (const [d, x] of spend) push('ai_user_spend', [id, d, x.cost, x.n, iso(x.first)]);
    }
    // ---- 文书准备和咨询：咨询只发给那一刻已经入驻、在架的服务商 ----
    let draft = null;
    if (r() < (H ? 0.3 : 0.03)) { const at = vat(r, created); draft = uuidOf(md5(seed + ':fd:' + i)); push('form_drafts', [draft, id, formId, formCheckedOn, '{}', '{}', iso(at), iso(at), 0]); audit(at, 'form.draft.create', {}); rate(at, [['form-new', 'u']]); }
    if (r() < (H ? 0.2 : 0.02)) {
      const n = 1 + Math.floor(r() * 3);
      for (let k = 0; k < n; k++) {
        const qid = uuidOf(md5(seed + ':q:' + i + ':' + k)), at = vat(r, created), pid = provAt(r, provActive, at), nr = Math.floor(r() * 3);
        if (!pid) continue;
        let last = at;
        for (let j = 0; j < nr; j++) { last = Math.min(nowMs - 1000, last + Math.floor(1 + r() * 5) * DAY); push('replies', [uuidOf(md5(seed + ':r:' + i + ':' + k + ':' + j)), qid, '（合成数据）服务商的回复', iso(last)]); }
        const withForm = draft && k === 0 && r() < 0.5;
        // 有回复的是 replied（服务商回复时改成这个，store 的 addReply）或之后关掉的 closed
        const st = nr ? (r() < 0.7 ? 'replied' : 'closed') : pick(r, ['sent', 'viewed', 'closed']);
        push('inquiries', [qid, id, pid, pick(r, nodeIds), 'gyosei', '（合成数据）想咨询在留更新的材料。', iso(at), st, iso(at), withForm ? draft : null, withForm ? '{}' : null, iso(last)]);
        audit(at, 'inquiry.create', { category: 'gyosei', providerId: pid });
        rate(at, [['inq-u', 'u'], ['inq-ip', 'ip'], ['inq-up', 'u', 'p:' + pid]]);
        if (r() < 0.1) push('form_reviews', [qid, pid, '{}', '{}', null, null, null, null, iso(Math.min(nowMs - 1000, at + DAY))]);
      }
    }
    // ---- 邮箱、验证码、找回登录、提醒邮件 ----
    const mutes = []; // 点过“我今年不用申告”的：{ due, at }
    const mails = []; // { t, kind, purpose?, used?, session?, claims? }
    let bindAt = null, optInAt = null;
    if (rm() < (H ? 0.8 : 0.5)) {
      bindAt = rm() < 0.6 ? cap(created + 60e3 + Math.floor(rm() * 540e3)) : (vat(rm, created + HOUR) || cap(created + 60e3 + Math.floor(rm() * 540e3)));
      mails.push({ t: Math.max(created, bindAt - 45e3), kind: 'code', purpose: 'bind', used: bindAt });
      if (rm() < 0.8) optInAt = cap(bindAt + 30e3 + Math.floor(rm() * 270e3));
      const nRec = H ? 2 + Math.floor(rm() * 5) : rm() < 0.5 ? 1 + Math.floor(rm() * 2) : 0;
      for (let k = 0; k < nRec; k++) {
        const t = vat(rm, bindAt + HOUR); if (t == null) break;
        mails.push({ t: Math.max(bindAt, t - 90e3), kind: 'code', purpose: 'recover', used: t - 30e3, session: t }, { t: t + 2000 > nowMs - 1 ? t : t + 2000, kind: 'notice' });
      }
      if (rm() < 0.2) { const t = vat(rm, bindAt + HOUR); if (t != null) mails.push({ t, kind: 'code', purpose: 'recover', used: null }); }
      if (optInAt != null && S) {
        const u = S.row({ id, created_at: iso(created), consent_version: terms, profile: userRow[5], done: userRow[6], plan: '{}', auth: userRow[8], version: 0 });
        const noLedger = Object.assign({}, u.profile, { city: '', jumin: '', ledgerOn: '' });
        const evRow = ({ at, ...e }) => e;
        // 只用 s 这一刻以前记下的数据建引擎（s 是 Infinity 时用全部的；缴费记录的设置在第一次用的时候才有）。
        // 4-5 的完成日期不给引擎（给了，标之前已经发过的那几封就算不出来），另外用 until 记
        const doneLog = eng.doneLog.filter((x) => x.nodeId !== '4-5'), cyc = taxDoneAt == null ? null : taxCycleOf(doneDateOf('4-5', jstYmd(taxDoneAt)));
        const engineAt = (s) => S.createEngine({ profile: usesLedger && s <= ledgerAt ? noLedger : u.profile, done: u.done, plan: u.plan, auth: u.auth,
          events: eng.events.filter((e) => e.at < s).map(evRow), doneLog, ledger: eng.ledger.filter((x) => x.t < s).map(S.lrow),
          examPlans: eng.examPlans.filter((x) => x.t < s).map(S.eprow), examResults: eng.examResults.filter((x) => x.t < s).map(S.errow), now: nowMs });
        const full = withPastYears(S.mailableOf(engineAt(Infinity)));
        for (const x of full) if (cyc != null && (x.topic === 'kakutei' || x.txt.startsWith('年末调整')) && taxCycleOf(x.due) === cyc) x.until = taxDoneAt;
        const times = [...new Set(eng.events.map((e) => e.at).concat(eng.ledger.map((x) => x.t), eng.examPlans.map((x) => x.t), eng.examResults.map((x) => x.t), usesLedger ? [ledgerAt] : []))]
          .filter((s) => s > optInAt && s < nowMs).sort((a, b) => a - b);
        const spread = Math.floor(rm() * 240e3), claimed = new Set();
        for (const run of reminderRuns(full, optInAt, nowMs, spread)) for (const c of run.claims) claimed.add(c.rkey + '|' + c.due);
        stats.engines += 1 + markFrom(full, claimed, times, engineAt, S.mailableOf);
        // 收到确定申告的第一封以后 3 天内（不晚于到期那天）点“我今年不用申告”
        const ru = rngOf(seed, i, 'mute'), first = new Map();
        for (const run of reminderRuns(full, optInAt, nowMs, spread)) for (const c of run.claims) if (!first.has(c.rkey + '|' + c.due)) first.set(c.rkey + '|' + c.due, run.at);
        for (const x of full) {
          const t = x.topic === 'kakutei' ? first.get(x.rkey + '|' + x.due) : null;
          if (t == null || ru() >= muteShare) continue;
          const end = Date.parse(x.due + 'T00:00:00Z') + 15 * HOUR, at = t + 60e3 + Math.floor(ru() * (Math.min(end, t + 3 * DAY) - t - 60e3));
          if (at < nowMs - 1000) { x.until = Math.min(x.until == null ? Infinity : x.until, at); mutes.push({ due: x.due, at }); }
        }
        for (const run of reminderRuns(full, optInAt, nowMs, spread)) for (const claims of S.mailsOf(run.claims)) mails.push({ t: run.at, kind: 'reminder', claims }); // 分成几封和定时任务一样
      }
      mails.sort((a, b) => a.t - b.t);
    }
    // 退信：绑上以后的某一封（不会是绑邮箱的那封验证码：用它绑上了，说明送到了）
    let bouncedAt = null;
    const bindIdx = mails.findIndex((m) => m.purpose === 'bind');
    if (mails.length > bindIdx + 1 && rm() < 0.01) { const j = bindIdx + 1 + Math.floor(rm() * (mails.length - bindIdx - 1)); bouncedAt = Math.min(nowMs - 1000, mails[j].t + 10 * MIN); mails[j].bounced = true; mails.length = j + 1; }
    if (bindAt != null) {
      push('user_emails', [id, email, iso(bindAt), terms, optInAt != null ? iso(optInAt) : null, 'unsub-' + md5(seed + ':s:' + i), bouncedAt != null ? iso(bouncedAt) : null]);
      audit(bindAt, 'email.bind');
      if (optInAt != null) audit(optInAt, 'email.remind', { on: true });
      // 退信以后收不到邮件，也就没有点
      for (const x of mutes) if (bouncedAt == null || x.at < bouncedAt) { push('reminder_mutes', [id, 'kakutei', x.due, iso(x.at)]); audit(x.at, 'remind.mute', { on: true }); }
    }
    let nSess = 0;
    mails.forEach((m, k) => {
      const mid = 'synth-o-' + i + '-' + k, age = nowMs - m.t, fresh = age < 30 * DAY;
      // 用过的验证码（绑上了、找回了）一定是发出去了的
      const used = m.kind === 'code' && m.used != null && !m.bounced && m.used < nowMs ? m.used : null;
      const st = m.bounced ? 'failed' : used ? 'sent' : age < HOUR && rm() < 0.3 ? 'queued' : m.kind === 'reminder' && rm() < 0.02 ? 'dropped' : rm() < 0.02 ? 'failed' : 'sent';
      // 验证码发出或放弃以后马上清掉正文和地址（store 的 markSent、markFailed）；丢弃的也清掉（dropMail）；别的 30 天以后清（purgeExpired）
      const blank = st === 'dropped' || (m.kind === 'code' && st !== 'queued');
      push('outbox', [mid, id, m.kind, fresh && !blank ? email : '', m.kind === 'reminder' ? '（合成数据）期限提醒' : m.kind === 'code' ? '（合成数据）验证码' : '（合成数据）通知',
        fresh && !blank ? repeat20 : '', fresh && !blank && m.kind === 'reminder' ? '{"List-Unsubscribe":"<https://example.invalid/u>"}' : null,
        st, st === 'queued' ? 0 : st === 'failed' ? BACKOFF_TRIES : 1, st === 'queued' ? iso(m.t + 60e3) : null, st === 'failed' ? (m.bounced ? '（合成数据）退信' : '（合成数据）发送失败') : st === 'dropped' ? '（合成数据）已关闭提醒' : null, iso(m.t), st === 'sent' ? iso(Math.min(nowMs, m.t + 5000)) : null,
        m.kind === 'reminder' ? S.mailLane(m.claims).prio : null]); // 先后和 store.queueReminderMail 算的一样；别的种类空着，按 kind 算
      if (m.kind === 'reminder') {
        for (const c of m.claims) {
          push('reminder_sends', [id, c.rkey, c.due, c.stage, st, mid, iso(m.t)]);
          for (const s of c.skipped) push('reminder_sends', [id, c.rkey, c.due, s, 'skipped', null, iso(m.t)]);
        }
      }
      if (m.kind === 'code') {
        if (m.t > dayAgo - 10 * MIN) { // purgeExpired 删的是过期（10 分钟）一天以后的
          const cid = 'synth-c-' + i + '-' + k;
          push('email_challenges', [cid, m.purpose, id, email, sha256(cid + ':' + seed), used ? 1 : 0, iso(m.t + 10 * MIN), used ? iso(used) : null, iso(m.t)]);
        }
        // 要验证码、核对验证码的限流（src/server.js：绑邮箱、找回登录各自的几条）
        if (m.purpose === 'bind') { rate(m.t, [['req-bind-ue', 'u', 'e'], ['req-bind-em', 'e'], ['req-ip', 'ip'], ['req-u', 'u'], ['code-new-all', 'all']]); if (used) rate(used, [['ver-ip', 'ip'], ['ver-u', 'u']]); }
        else { rate(m.t, [['req-recover-ie', 'ip', 'e'], ['req-recover-em', 'e'], ['req-ip', 'ip']]); if (used) rate(used, [['ver-ip', 'ip']]); }
      }
      if (m.session && used && m.session < nowMs && nSess < 10) {
        const later = vat(rm, m.session);
        push('sessions', [sha256('synth-session:' + seed + ':' + i + ':' + nSess), id, iso(m.session), iso(later || m.session), 'recover']);
        audit(m.session, 'session.recover'); nSess++;
      }
    });
  }
  return { tables: out, daily, stats };
}
const repeat20 = '（合成数据）邮件正文。'.repeat(20);

// 一批写进去：每张表一条 INSERT … SELECT FROM unnest
async function insertCols(client, table, cols) {
  const spec = COLS[table];
  if (!cols[spec[0][0]].length) return 0;
  const sql = 'INSERT INTO ' + table + ' (' + spec.map((c) => c[0]).join(',') + ') SELECT * FROM unnest(' + spec.map((c, k) => '$' + (k + 1) + '::' + c[1] + '[]').join(',') + ')';
  await client.query(sql, spec.map((c) => cols[c[0]]));
  return cols[spec[0][0]].length;
}

// ==== 在库里用 generate_series 生成的表（不属于哪个账号的） ====
// 临时函数（只在这个连接上）：r(i, 盐) 是 [0,1) 的伪随机数
const SQL_FUNCS = (seed) => [
  `CREATE FUNCTION pg_temp.r(i bigint, salt text) RETURNS float8 LANGUAGE sql IMMUTABLE AS $$ SELECT ('x' || substr(md5('${seed}:' || salt || ':' || i), 1, 8))::bit(32)::bigint / 4294967296.0 $$`,
  `CREATE FUNCTION pg_temp.ts(ms float8) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT to_char(to_timestamp(ms / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$`
];

function bulkSql(o) {
  const N = o.users, now = o.nowMs, span = SPAN;
  const nProv = Math.max(20, Math.round(N * 0.002));
  const out = {};
  // 服务商入驻的时刻：在最早的 367 天里陆续入驻，编号越小越早（provAt 是第 g 家的毫秒，SQL 的式子）
  const provAt = (g) => `(${now} - ${span} + ((${g}) - 1 + pg_temp.r(${g}, 'pc')) / ${nProv} * ${span - 30 * DAY})`;
  // 服务商（在按账号的批之前写：咨询要指向它们）。认领、核实邮箱、账单都在入驻以后
  out.providers = [
    `INSERT INTO providers (id, token_hash, name, category, area, langs, fee_note, license_no, fee_model, active, created_at)
     SELECT 'synth-p-' || g, md5('${o.seed}:pt:' || g), '（合成数据）服务商 ' || g, CASE WHEN g % 5 = 0 THEN 'tax' ELSE 'gyosei' END, '大阪', '中文', '（合成数据）', '第' || (10000000 + g) || '号',
            CASE WHEN g % 5 = 0 THEN 'affiliate_disclosed' ELSE 'fixed_listing' END, CASE WHEN pg_temp.r(g, 'pa') < 0.8 THEN 1 ELSE 0 END, pg_temp.ts(${provAt('g')})
     FROM generate_series(1, ${nProv}) g`,
    `INSERT INTO provider_meta (provider_id, source, application_id, address, license_body, terms_version, claimed_at)
     SELECT 'synth-p-' || g, CASE WHEN g % 3 = 0 THEN 'direct' ELSE 'apply' END, NULL, '（合成数据）地址', '大阪府行政書士会', '2026-11-27', pg_temp.ts(${provAt('g')} + 3600000) FROM generate_series(1, ${nProv}) g`,
    `INSERT INTO provider_contacts (provider_id, email, verified_at, notify_on, unsub_token, bounced_at)
     SELECT 'synth-p-' || g, 'p' || g || '@example.invalid', pg_temp.ts(${provAt('g')} + 1800000), CASE WHEN g % 10 = 0 THEN 0 ELSE 1 END, 'punsub-' || md5('${o.seed}:pu:' || g), NULL FROM generate_series(1, ${nProv}) g`,
    // 新咨询通知：5% 的服务商有一封还没发的通知（最早的一条在 10 分钟以内）
    `INSERT INTO provider_notices (provider_id, pending_since, last_sent_at, outbox_id, win_start, win_end)
     SELECT 'synth-p-' || g, CASE WHEN pg_temp.r(g, 'pn') < 0.05 THEN pg_temp.ts(${now} - pg_temp.r(g, 'pn2') * 600000) END, pg_temp.ts(${now} - 2 * 86400000.0), NULL, NULL, NULL FROM generate_series(1, ${nProv}) g`,
    // 账单：经申请入驻的每月一张（入驻以后开的，最多 13 个月），最近一张还没付
    `INSERT INTO invoices (id, provider_id, period, period_start, period_end, plan, amount_yen, tax_yen, plan_version, method, ref_code, status, issued_at, due_date, paid_on, paid_by, paid_note, void_reason)
     SELECT 'synth-inv-' || g || '-' || m, 'synth-p-' || g, to_char(d, 'YYYY-MM'), to_char(d, 'YYYY-MM-DD'), to_char(d + interval '1 month' - interval '1 day', 'YYYY-MM-DD'), 'basic', 5000, 500, '2026-11', 'bank', 'SYN' || g || 'M' || m,
            CASE WHEN m = 0 THEN 'issued' ELSE 'paid' END, pg_temp.ts(extract(epoch FROM d) * 1000 - 5 * 86400000.0), to_char(d + interval '14 day', 'YYYY-MM-DD'), CASE WHEN m = 0 THEN NULL ELSE to_char(d + interval '7 day', 'YYYY-MM-DD') END, CASE WHEN m = 0 THEN NULL ELSE 'admin' END, NULL, NULL
     FROM generate_series(1, ${nProv}) g, generate_series(0, 12) m, LATERAL (SELECT date_trunc('month', to_timestamp(${now} / 1000.0) AT TIME ZONE 'UTC') - make_interval(months => m) AS d) x
     WHERE g % 3 <> 0 AND extract(epoch FROM d) * 1000 - 5 * 86400000.0 >= ${provAt('g')}`,
    `INSERT INTO invoice_reminders (invoice_id, stage, outbox_id, created_at) SELECT id, 'due', NULL, issued_at FROM invoices WHERE status = 'issued'`,
    `INSERT INTO provider_applications (id, ref, status, category, name, address, license_no, license_body, fee_note, area, langs, fee_model, email, email_verified_at, terms_version, agreed_at, created_at, updated_at)
     SELECT 'synth-pa-' || g, 'SYNA' || g, (ARRAY['approved','approved','pending','rejected','withdrawn','changes'])[1 + (g % 6)], 'gyosei', '（合成数据）申请 ' || g, '（合成数据）地址', '第' || (20000000 + g) || '号', '大阪府行政書士会', NULL, NULL, NULL, 'fixed_listing',
            'pa' || g || '@example.invalid', pg_temp.ts(${now} - pg_temp.r(g, 'pv') * ${span}), '2026-11-27', pg_temp.ts(${now} - pg_temp.r(g, 'pv') * ${span}), pg_temp.ts(${now} - pg_temp.r(g, 'pv') * ${span}), pg_temp.ts(${now} - pg_temp.r(g, 'pv') * ${span * 0.2})
     FROM generate_series(1, ${Math.round(nProv * 1.5)}) g`
  ];
  const days = Math.round(SPAN / DAY);
  out.kb_gaps = [`INSERT INTO kb_gaps (day, category, nodes, n)
     SELECT to_char((to_timestamp(${now} / 1000.0) AT TIME ZONE 'Asia/Tokyo') - make_interval(days => d), 'YYYY-MM-DD'), c, '', 1 + (d % 7) FROM generate_series(0, ${days - 1}) d, unnest(ARRAY['A','B','C','D','E']) c`];
  // 全站助手的限额（chat-all，按分钟累计）：最近 24 小时每句一次，和 chat-u 的行一样多（src/server.js 每问一句 chat-u、chat-ip、chat-all 各记一次）
  out.rate_minutes = [`INSERT INTO rate_minutes (bucket, minute, n)
     SELECT 'chat-all:${ALL_HASH}', at / 60000, COUNT(*) FROM rate_events WHERE bucket >= 'chat-u:' AND bucket < 'chat-u;' GROUP BY 2`];
  out.nProv = nProv;
  return out;
}

// 全站每天的用量（ai_usage）：由各个线程算的每一句按日本日、按模型加起来（daily：日本日 → [第一种的句数, 花费, 第二种的句数, 花费]）。
// 有句子的那几天每种模型一行，token 按每句的平均数推；今天第一种模型那一行总是写，它的 created_at 是生成时的“现在”（tools/dataset-check.js 从这里读），
// 别的日子的 created_at 是“现在”往前推几天（只是个标记）
async function insertAiUsage(c, daily, nowMs) {
  const cols = { day: [], model: [], chats: [], cost: [], created: [] };
  const days = (jstDay(nowMs) - jstDay(nowMs - SPAN)) / DAY;
  for (let d = 0; d <= days; d++) {
    const day = ymd(jstDay(nowMs) - d * DAY), x = daily[day] || [0, 0, 0, 0];
    for (let m = 0; m < AI_MODELS.length; m++) {
      if (!x[2 * m] && !(d === 0 && m === 0)) continue;
      cols.day.push(day); cols.model.push(AI_MODELS[m]); cols.chats.push(x[2 * m]); cols.cost.push(x[2 * m + 1]); cols.created.push(iso(nowMs - d * DAY));
    }
  }
  await c.query(`INSERT INTO ai_usage (day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded, created_at)
    SELECT day, model, n, round(n * 1.6)::bigint, n * 8000, n * 1080, n * 280, n * 5200, cost, 0, created FROM unnest($1::text[], $2::text[], $3::bigint[], $4::bigint[], $5::text[]) AS x(day, model, n, cost, created)`,
  [cols.day, cols.model, cols.chats, cols.cost, cols.created]);
}

// ==== 二级索引和外键：灌之前去掉，灌完建回来 ====
async function secondaryDefs(c, schema) {
  const idx = (await c.query(`SELECT i.relname AS name, pg_get_indexdef(i.oid) AS def FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = $1 AND NOT x.indisprimary AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.oid) AND t.relname <> 'schema_migrations' ORDER BY 1`, [schema])).rows;
  const fks = (await c.query(`SELECT k.conname AS name, t.relname AS tbl, pg_get_constraintdef(k.oid) AS def FROM pg_constraint k JOIN pg_class t ON t.oid = k.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = $1 AND k.contype = 'f' ORDER BY 1`, [schema])).rows;
  return { idx, fks };
}

// 一个线程：主线程发 { from, to }，算好这一批、在一个事务里写进去，回 { counts, daily（全站每天的句数和花费）, stats }
async function workerMain() {
  const { url, schema, ctx } = workerData;
  const { quoteIdent } = require('../src/pg/migrate');
  const c = new pg.Client({ connectionString: url, application_name: 'zairyu-navi-gen' });
  await c.connect();
  await c.query('SET search_path TO ' + quoteIdent(schema)); await c.query('SET statement_timeout = 0');
  parentPort.on('message', async (m) => {
    if (m.stop) { await c.end(); parentPort.close(); return; }
    try {
      const b = genBatch(ctx, m.from, m.to), counts = {};
      await c.query('BEGIN');
      for (const t of JS_TABLES) counts[t] = await insertCols(c, t, b.tables[t]);
      await c.query('COMMIT');
      parentPort.postMessage({ counts, daily: b.daily, stats: b.stats });
    } catch (e) { try { await c.query('ROLLBACK'); } catch (e2) { /* 连接已经断了 */ } parentPort.postMessage({ error: String(e && e.stack || e) }); }
  });
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('要设 DATABASE_URL（只给压测用的库）');
  const { assertTls, redactUrl } = require('../src/store-pg');
  const { migrate, quoteIdent, IDENT } = require('../src/pg/migrate');
  assertTls(url, process.env);
  const schema = process.env.PG_SCHEMA || 'public';
  if (!IDENT.test(schema)) throw new Error('PG_SCHEMA 只能是小写字母、数字和下划线');
  const nowMs = nowOf(o.now);
  o.nowMs = nowMs;
  const createEngine = require('../src/engine');
  const ref = createEngine({});
  const forms = require('../src/forms').loadForms().list;
  const ctx = { seed: o.seed, N: o.users, nowMs, mute: o.mute, nodeIds: ref.NODES.map((n) => n.id), evTypes: Object.keys(ref.EVRULES), terms: require('../src/server').TERMS_VERSION, providers: [], formId: forms[0].id, formCheckedOn: forms[0].checkedOn || '2026-12-01' };
  const timings = {}; const t0 = Date.now();
  const step = async (name, fn) => { const s = Date.now(); const r = await fn(); timings[name] = +((Date.now() - s) / 1000).toFixed(1); console.error('  ' + name + '：' + timings[name] + ' 秒'); return r; };
  const conn = async () => { const c = new pg.Client({ connectionString: url, application_name: 'zairyu-navi-gen' }); await c.connect(); await c.query('SET search_path TO ' + quoteIdent(schema)); await c.query('SET statement_timeout = 0'); return c; };
  const main = await conn();
  console.error('合成数据：' + o.users + ' 个账号，seed ' + o.seed + '，现在按 ' + iso(nowMs) + '，库 ' + redactUrl(url));
  await step('迁移', () => migrate(main, schema));
  if ((await main.query('SELECT 1 FROM users LIMIT 1')).rowCount) throw new Error('users 表不是空的：只往空库里灌合成数据（换一个库，或先删掉重建）');
  const before = await secondaryDefs(main, schema);
  let dropped = false;
  // 出错时要手动执行的建回语句：先 SET search_path（外键的定义里表名不带 schema），已经建回来的不再列
  const restored = new Set();
  const restoreSql = () => ['SET search_path TO ' + quoteIdent(schema) + ';'].concat(before.idx.filter((x) => !restored.has(x.name)).map((x) => x.def + ';'),
    before.fks.filter((x) => !restored.has(x.name)).map((x) => 'ALTER TABLE ' + quoteIdent(schema) + '.' + quoteIdent(x.tbl) + ' ADD CONSTRAINT ' + quoteIdent(x.name) + ' ' + x.def + ';')).join('\n');
  const counts = {}, daily = {}, stats = { engines: 0 };
  try {
    await step('去掉二级索引和外键', async () => {
      for (const x of before.fks) await main.query('ALTER TABLE ' + x.tbl + ' DROP CONSTRAINT ' + x.name);
      for (const x of before.idx) await main.query('DROP INDEX ' + x.name);
      dropped = true;
    });
    for (const f of SQL_FUNCS(o.seed)) await main.query(f);
    const bulk = bulkSql(o);
    await step('服务商、账单、入驻申请', async () => { for (const s of bulk.providers) await main.query(s); });
    ctx.providers = (await main.query('SELECT id, created_at, active FROM providers ORDER BY created_at, id')).rows.map((r) => [r.id, Date.parse(r.created_at), r.active === 1]);
    // 按账号的表：--jobs 个线程，各自一个连接，一批一批地算、写
    await step('按账号的表（JS 算、unnest 写，' + o.jobs + ' 个线程）', async () => {
      let next = 0, doneUsers = 0;
      const workers = Array.from({ length: o.jobs }, () => new Worker(__filename, { workerData: { genDataset: true, url, schema, ctx } }));
      try {
        await Promise.all(workers.map((w) => new Promise((ok, fail) => {
          w.on('error', fail);
          const send = () => {
            const from = next; if (from >= o.users) { w.postMessage({ stop: true }); ok(); return; }
            const to = next = Math.min(o.users, from + o.batch);
            w.once('message', (m) => {
              if (m.error) { fail(new Error(m.error)); return; }
              for (const [t, n] of Object.entries(m.counts)) counts[t] = (counts[t] || 0) + n;
              for (const [d, x] of Object.entries(m.daily)) { const a = daily[d] || (daily[d] = [0, 0, 0, 0]); for (let k = 0; k < 4; k++) a[k] += x[k]; }
              stats.engines += m.stats.engines;
              const prevDone = doneUsers; doneUsers += to - from;
              if (Math.floor(doneUsers / 50000) !== Math.floor(prevDone / 50000)) console.error('    ' + doneUsers + ' / ' + o.users);
              send();
            });
            w.postMessage({ from, to });
          };
          send();
        })));
      } finally { await Promise.all(workers.map((w) => w.terminate())); }
    });
    await step('全站的用量、知识库缺口、助手的全站限额', async () => {
      await insertAiUsage(main, daily, nowMs);
      for (const s of bulk.kb_gaps.concat(bulk.rate_minutes)) await main.query(s);
    });
    await step('建回二级索引和外键', async () => {
      // 索引几个连接并行建（每个连接 maintenance_work_mem 按库的设置）
      const queue = before.idx.slice();
      const workers = await Promise.all(Array.from({ length: Math.min(o.jobs, 4) }, conn));
      try { await Promise.all(workers.map(async (c) => { for (let x; (x = queue.shift());) { await c.query(x.def); restored.add(x.name); } })); } finally { await Promise.all(workers.map((c) => c.end())); }
      for (const x of before.fks) { await main.query('ALTER TABLE ' + x.tbl + ' ADD CONSTRAINT ' + x.name + ' ' + x.def); restored.add(x.name); }
      dropped = false;
    });
    const after = await secondaryDefs(main, schema);
    if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error('建回来的索引或外键和灌之前不一样');
    await step('ANALYZE', () => main.query('ANALYZE'));
    // 行数、大小
    const tables = (await main.query("SELECT c.relname AS t, pg_total_relation_size(c.oid) AS bytes FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind='r' AND c.relname<>'schema_migrations' ORDER BY 2 DESC", [schema])).rows;
    const rows = {};
    for (const t of tables) rows[t.t] = { rows: Number((await main.query('SELECT COUNT(*) AS n FROM ' + quoteIdent(t.t))).rows[0].n), mb: +(Number(t.bytes) / 1048576).toFixed(1) };
    const dbBytes = Number((await main.query('SELECT pg_database_size(current_database()) AS b')).rows[0].b);
    console.log(JSON.stringify({ msg: 'gen-dataset', users: o.users, seed: o.seed, mute: o.mute, now: iso(nowMs), jobs: o.jobs, providers: bulk.nProv, enginesBuilt: stats.engines, dbMB: +(dbBytes / 1048576).toFixed(0), seconds: +((Date.now() - t0) / 1000).toFixed(1), timings, tables: rows }));
  } catch (e) {
    if (dropped) console.error('出错时二级索引和外键还没建回来；修好后手动执行：\n' + restoreSql());
    throw e;
  } finally { await main.end(); }
}

module.exports = { synthUser, traitsOf, rngOf, parseArgs, nowArg, nowOf, genBatch, reminderRuns, withPastYears, markFrom, firstRunAt, COLS, SPAN, WIN, HEAVY, HEAVY_VISITS, AI_MODELS };
if (!isMainThread && workerData && workerData.genDataset) workerMain().catch((e) => { parentPort.postMessage({ error: String(e && e.stack || e) }); });
else if (require.main === module) main().catch((e) => { console.error('合成数据：' + (e && e.message ? e.message : e)); process.exit(1); });
