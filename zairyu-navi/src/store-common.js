// 两种存储（src/store.js 的 SQLite、src/store-pg.js 的 PostgreSQL）共用的常量和纯函数：不碰库，只把库里的行变成接口返回的样子、
// 或者按同一套规则算日期和期限。两边都从这里取，接口的返回才一字不差（test/store-parity.test.js 两边跑同一套操作逐个比对）。
const crypto = require('node:crypto');

// setup 以后的几项是“开始的四个问题”（长期打算、家庭类别、条件）。pay 只为旧的客户端保留：永驻体检不再按它判断（缴费记录逐期记）。
// 旧账号的概况里没有新加的键：读出来时用这里的值补上（见 row）。
const EMPTY_PROFILE = { status: 'none', entry: '', addr: '', exp: '', ins: false, age: true, lic: false, pr: false,
  arrive: '', work: '', married: '', hsp: '0', jp: '', pay: true, trips: [],
  setup: '', lifeGoal: '', goalYears: '', spouseKind: '', kids: '', parents: '', job: '', cond: {}, condOn: '',
  // 缴费记录的设置：住在哪个市、住民税怎么交、第一次设置的日子（服务器记）
  city: '', jumin: '', ledgerOn: '',
  // 年金和医保怎么交（明确答过的才有值）；以前是怎么交的（服务器写，见 validate.finishProfilePatch）
  insBy: '', ledgerHist: [],
  // 你最看重什么（多选、有先后，见 validate.PRIORITY_KEYS）：只用来排列比较的顺序
  priorities: [] };

// 验证码错几次作废、每个账号最多留几个找回登录、邮件发送失败后隔多久重试（分钟）
const MAX_ATTEMPTS = 5, MAX_SESSIONS = 10, BACKOFF_MIN = [1, 5, 30, 120, 720];
// 发送失败第 tries 次以后隔多少毫秒再试；null 是不再试（记为 failed）。opt.keepUntil（毫秒，可以没有）：没有下一封来补的邮件（只发一封的年末调整、住民税）、离下一封还有几天到几周的邮件（确定申告的第一封、第二封）
// 上面几次都用完以后按最后一档（12 小时）接着试；再隔这么久就晚于 keepUntil 了的，改成隔剩下时间的一半（不到 1 小时就算了），所以最后一次总在 keepUntil 之前 2 小时以内：发信商最后一天下午才好的也赶得上。
// opt.rejected（对方不收这个地址）：不加这几次，免得对着坏地址多试
const RETRY_LAST_MS = 60 * 60 * 1000;
const retryMs = (tries, nowMs, opt) => {
  const wait = BACKOFF_MIN[Math.min(tries, BACKOFF_MIN.length) - 1] * 60 * 1000, left = ((opt && opt.keepUntil) || 0) - nowMs;
  if (wait < left) return wait;
  if (left / 2 >= RETRY_LAST_MS && !opt.rejected) return Math.floor(left / 2);
  return tries <= BACKOFF_MIN.length ? wait : null;
};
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
// 保存期限（2026-12-08 负责人决定，docs/handoff/owner-inputs.md；隐私政策第 6 条）。由定时任务调 applyRetention，按批删。
// 操作记录 13 个月；发件箱的地址和正文 30 天（purgeExpired）、整行 13 个月；提醒发送记录到期日以后 13 个月；助手对话 12 个月（按轮）；
// 每个账号每天的 AI 花费 2 天（只用来算当天的额度）；全站每天的 AI 用量 400 天（和账号无关）；
// 咨询（连同回复和行政书士的核对）在最后一次动静（发出、对方回复、改状态如“结束”、核对）之后 24 个月删（“咨询结束后 2 年或删号”）。
const RETENTION = { auditMonths: 13, outboxRowMonths: 13, reminderMonthsAfterDue: 13, chatMonths: 12, aiUserSpendDays: 2, aiUsageDays: 400, inquiryMonths: 24 };
// ms 往前推 n 个月（UTC 的日历月）
const monthsBefore = (ms, n) => { const d = new Date(ms); d.setUTCMonth(d.getUTCMonth() - n); return d.getTime(); };
// 限流（store.hit、store.peek）。一条规则是 { key, max, windowMs }，默认每次记一行（rate_events），数窗口里的行。
// 加上 perMinute: true 的规则按分钟累计（rate_minutes：每个 key 每分钟一行，n 是这一分钟记了几次），窗口里最多 windowMs/1 分钟 + 1 行
// （2026-12-10 负责人同意，现在只有助手的全站限额 chat-all 用；docs/loadtest-2026-12.md 第 4 节）。两种存储用同一套算法：
// - 一次记在“分钟号” minuteOf(时刻) = floor(毫秒 / 60000) 那一行；
// - 窗口数的是分钟号 >= rateFromMinute(现在, windowMs) = floor((现在 - windowMs) / 60000) 的几行：现在往前 windowMs 那一刻所在的那一分钟整个算进来。
//   按行数的规则数的是“时刻 > 现在 - windowMs”的行；按分钟的多算了那一分钟里早于这一刻的几次，只会多算、不会少算：
//   往严的方向偏，最多偏 1 分钟（每一次在窗口里多留 0 到 60 秒），任何一段真正的 windowMs 里都不会放过多于 max 次；
// - 满了时要等的秒数：数到的最早那一分钟离开窗口的时刻是 (那一分钟 + 1) × 60000 + windowMs，离现在还有几秒（向上取整，至少 1）。
const RATE_MINUTE_MS = 60 * 1000;
const minuteOf = (ms) => Math.floor(ms / RATE_MINUTE_MS);
const rateFromMinute = (ts, windowMs) => minuteOf(ts - windowMs);
// 窗口里数到 n 次、最早的是 first（按行数的规则是毫秒时刻，按分钟的是分钟号）：满了返回要等的秒数，没满返回 0
const rateWaitOf = (r, n, first, ts) => (n >= r.max ? Math.max(1, Math.ceil(((r.perMinute ? (first + 1) * RATE_MINUTE_MS : first) + r.windowMs - ts) / 1000)) : 0);
// 限流的 key（store.rateKey）：前缀（小写字母、数字、连字符，不含冒号）加 1 到 RATE_KEY_MAX_VALUES 个值，每个值写成 sha256 的 64 位十六进制，
// 用冒号连起来：“前缀:哈希”或“前缀:哈希:哈希”（src/server.js 里最多两个值：来源地址 + 邮箱、账号 + 邮箱、账号 + 服务商）。库里只有哈希，不放原文。
// 删号、换绑和解除邮箱时按一个值的哈希删掉它在哪个位置出现的行（两边入口文件的 dropRate）。原来是 bucket LIKE '%:哈希%'，只能整表扫
// （200 万行 0.12 到 0.24 秒，在删号的事务里；docs/loadtest-2026-12.md 第 4 节）。现在对 bucket 建了两个表达式索引（rate_events、rate_minutes 各两个）：
// 第一个冒号后面的 64 个字符（第一个哈希）、再往后隔一个冒号的 64 个字符（第二个哈希），按“第一个或第二个等于这个哈希”查（rateHashSql）。
// 只要 key 是上面的样子，这和原来的 LIKE 删的是同样的行：哈希都是 64 位、前缀里没有冒号，“:哈希”只可能从这两个冒号开始。所以 rateKey 不收别的前缀、
// 不收 0 个或多于 2 个的值，hit 只记这个样子的 key（assertRateKey），两种存储一样。索引的式子只看 bucket 本身：旧版本写的行（升级前的、滚动发布时
// 旧进程写的）不用补什么，建索引时就收进去了。
const RATE_KEY_MAX_VALUES = 2;
const RATE_KEY_RE = /^[a-z0-9-]+(:[0-9a-f]{64}){1,2}$/;
function rateKeyOf(prefix, values) {
  if (typeof prefix !== 'string' || !/^[a-z0-9-]+$/.test(prefix)) throw new Error('rateKey 的前缀只能是小写字母、数字和连字符（不能有冒号）');
  if (values.length < 1 || values.length > RATE_KEY_MAX_VALUES) throw new Error('rateKey 收 1 到 ' + RATE_KEY_MAX_VALUES + ' 个值（删号时按第一个、第二个哈希的索引找，多了找不到）');
  return prefix + ':' + values.map((v) => hash(String(v))).join(':');
}
const assertRateKey = (k) => { if (typeof k !== 'string' || !RATE_KEY_RE.test(k)) throw new Error('限流的 key 要用 store.rateKey 生成（前缀加 1 到 ' + RATE_KEY_MAX_VALUES + ' 个值的哈希）'); };
// 取第一个、第二个哈希的两个式子。locate 是这种库里“冒号在第几个字符”的函数：SQLite 是 instr，PostgreSQL 是 strpos（没有冒号时都是 0）。
// 查的语句要写成和建索引一模一样的式子，规划器才认得出来，所以两边都从这里取（SQLite 的 lateSql、PostgreSQL 的 src/pg/007_rate_hash_idx.sql 是同样的式子）。
const rateHashExprs = (locate) => ["substr(bucket, " + locate + "(bucket, ':') + 1, 64)", "substr(bucket, " + locate + "(bucket, ':') + 66, 64)"];
// 按一个哈希找行的条件（p 是那个哈希的占位符，两处用同一个）
const rateHashWhere = (locate, p) => rateHashExprs(locate).map((e) => e + '=' + p).join(' OR ');
// 保存期限按批删的几张表（两边的 applyRetention 和 tools/hot-queries.js 都从这里取，两种存储同样的条件、同样的先后）：
// [返回值的键, 表, 排序的列（时间列, 再是主键的列）, 主键的列（PostgreSQL 按它删；SQLite 按 rowid）, 过期的条件（$1 是截止；SQLite 那边换成 ?）]
// 截止见 retentionCuts。时间列上都有索引（audit_at、outbox_created、reminder_due、reminder_mutes_due、chat_updated、ai_user_spend_day，ai_usage 是主键 (day, model)）。
// 排序的列只有时间列一列的（提醒记录和“今年不用提醒”的到期日、每人每天的助手花费的日期）：时间列是日期，同一天的行很多（ai_user_spend 每天要删的全在同一天，
// 是那天用过助手的人数；提醒记录同一个到期日几千行），只有单列索引，按（日期, 主键）排就得每批把同一天的行全读出来排（PG 的 Incremental Sort、
// SQLite 的临时 B 树；同一天 10 万行时一轮慢 5 到 10 倍，2026-12-11 审查）。所以这几张表只按日期排：顺着单列索引读一批就停（同一天里按索引里的
// 先后，PG 是堆里的位置、SQLite 是 rowid，都是写进去的先后），下一批从上一批最后的那一天接着删（日期 >= 那一天，删掉的行不会再出现）。
// 先删早的那几天、每轮删的行数两种存储一样；同一天的行一轮删不完时，删的是其中哪几行两边可以不一样（下一轮接着删，最后一样全删光）。
// 另外建和排序一样的索引（日期, 主键）也试过：一轮仍比原来慢 1.5 到 2.6 倍（按主键删，删的行散在各页里），还要多两个索引，没用（docs/loadtest-2026-12.md 第 4 节）。
// 别的表的时间列到毫秒，同一时刻的只有几行，按（时间列, 主键）排的代价可以不计。
const RETENTION_TABLES = [
  ['audit', 'audit', ['at', 'id'], ['id'], 'at<$1'],
  // 还在排队的不删（照常发或放弃之后再按期限删）
  ['outbox', 'outbox', ['created_at', 'id'], ['id'], "created_at<$1 AND status<>'queued'"],
  // 到期日（日本时间的日历日）以后 13 个月：这一档早就不会再发，去重用不上了
  ['reminderSends', 'reminder_sends', ['due'], ['user_id', 'rkey', 'due', 'stage'], 'due<$1'], // 只按日期排（见上面）
  // “今年不用提醒”也是到期日以后 13 个月（只管那一次，过了就没用了）
  ['reminderMutes', 'reminder_mutes', ['due'], ['user_id', 'topic', 'due'], 'due<$1'], // 只按日期排：同一个到期日的有很多行
  // 助手对话：最后一次对话已经超过 12 个月的整行删掉（还在用的，过期的那几轮另外删，见 RETENTION_PICKS）
  ['chat', 'chat_history', ['updated_at', 'user_id'], ['user_id'], 'updated_at<$1'],
  ['aiUserSpend', 'ai_user_spend', ['day'], ['user_id', 'day'], 'day<$1'], // 只按日期排（见上面）
  ['aiUsage', 'ai_usage', ['day', 'model'], ['day', 'model'], 'day<$1']
];
// 一批一个事务、先取出来再处理的两种：[返回值的键, 取的语句（$1 是截止）, 排序的列]。咨询连同回复和核对一起删；对话删掉过期的那几轮（trimChat）
const RETENTION_PICKS = [
  ['inquiries', 'SELECT id, last_at FROM inquiries WHERE last_at<$1', ['last_at', 'id']],
  ['chatRounds', 'SELECT user_id, messages, round_times, oldest_at FROM chat_history WHERE oldest_at<$1', ['oldest_at', 'user_id']]
];
// 每种的截止（t 是现在的毫秒）
const retentionCuts = (t) => {
  const chat = isoOf(monthsBefore(t, RETENTION.chatMonths)), due = jstToday(monthsBefore(t, RETENTION.reminderMonthsAfterDue));
  return { audit: isoOf(monthsBefore(t, RETENTION.auditMonths)), outbox: isoOf(monthsBefore(t, RETENTION.outboxRowMonths)), reminderSends: due, reminderMutes: due,
    chat, chatRounds: chat, aiUserSpend: jstToday(t - (RETENTION.aiUserSpendDays - 1) * DAY), aiUsage: jstToday(t - (RETENTION.aiUsageDays - 1) * DAY), inquiries: isoOf(monthsBefore(t, RETENTION.inquiryMonths)) };
};
// 保存期限按批删（两边的 applyRetention）：每批删“过期的、按（时间列, 主键）排在上一批最后一行之后的”前 batch 行，下一批从这一批删掉的行里
// 最大的那个（时间列, 主键）往后接着删（排序的列只有时间列的几张表：从最大的那一天接着删，见上面 RETENTION_TABLES）。
// rows 是这一批删掉的行（RETURNING 的，不保证先后），cols 是排序的列。按库的排法比：文字按字节
// （PostgreSQL 的 COLLATE "C"、SQLite 的 BINARY），数字按大小。
const cmpKey = (a, b) => (typeof a === 'number' || typeof b === 'number' ? Number(a) - Number(b) : Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b))));
const lastKeyOf = (rows, cols) => {
  let best = null;
  for (const r of rows) {
    const k = cols.map((c) => r[c]);
    if (!best) { best = k; continue; }
    for (let i = 0; i < k.length; i++) { const d = cmpKey(k[i], best[i]); if (d > 0) { best = k; break; } if (d < 0) break; }
  }
  return best;
};
// 一轮的开头：user 的文字消息（和 assistant.trimHistory 下刀的地方一样）
const isRoundStart = (m) => !!m && m.role === 'user' && typeof m.content === 'string';
// 参考编号、申请编号用的字符：去掉容易看错的 0 O 1 I L
const SAFE = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const safeCode = (n) => Array.from(crypto.randomBytes(n), (b) => SAFE[b % SAFE.length]).join('');

const isoOf = (ms) => new Date(ms).toISOString();
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const jsonOr = (t, d) => { try { const v = JSON.parse(t); return v && typeof v === 'object' ? v : d; } catch (e) { return d; } };

// ---- 库里的一行 → 接口返回的样子 ----
const row = (u) => u && { id: u.id, createdAt: u.created_at, consentVersion: u.consent_version, profile: Object.assign({}, EMPTY_PROFILE, { cond: {} }, JSON.parse(u.profile)), done: JSON.parse(u.done), plan: JSON.parse(u.plan), auth: JSON.parse(u.auth), version: u.version || 0 };
// 缴费记录的一行。不带 user_id
const lrow = (r) => r ? { kind: r.kind, period: r.period, via: r.via, due: r.due || null, dueSrc: r.due_src || null, paidOn: r.paid_on || null, onTime: r.on_time || null, method: r.method || null, receipt: r.receipt || '', backfill: !!r.backfill, updatedAt: r.updated_at } : null;
// 日语考试的计划和成绩的一行。不带 user_id
const eprow = (r) => r ? { id: r.id, examId: r.exam_id, sessionId: r.session_id || null, target: r.target || null, dates: jsonOr(r.dates, {}), createdAt: r.created_at, updatedAt: r.updated_at } : null;
const errow = (r) => r ? { id: r.id, examId: r.exam_id, takenOn: r.taken_on || null, sessionId: r.session_id || null, level: r.level || null, score: r.score == null ? null : r.score, passed: r.passed, certOn: r.cert_on || null, note: r.note || '', applied: !!r.applied, createdAt: r.created_at, updatedAt: r.updated_at } : null;
// 审核看到的版本：申请里会公开或会核对的内容加上状态和修改时间的哈希。批准、拒绝、要求修改都要带上它，
// 管理员看完之后申请人又改过（哪怕时钟没走），就对不上，不会把核对记录记到没人看过的登录番号上。
const reviewKeyOf = (a) => hash(JSON.stringify([a.status, a.category, a.name, a.address, a.license_no, a.license_body, a.fee_note, a.area, a.langs, a.email, a.terms_version, a.updated_at])).slice(0, 16);
const arow = (a) => !a ? null : { id: a.id, ref: a.ref, status: a.status, category: a.category, name: a.name, address: a.address, licenseNo: a.license_no || '', licenseBody: a.license_body || '', feeNote: a.fee_note || '', area: a.area || '', langs: a.langs || '', feeModel: a.fee_model, email: a.email, termsVersion: a.terms_version, agreedAt: a.agreed_at, reviewMsg: a.review_msg || '', licenseCheck: a.license_check_method ? { method: a.license_check_method, note: a.license_check_note || '', checkedOn: a.license_checked_on, checkedBy: a.license_checked_by } : null, decidedBy: a.decided_by, decidedAt: a.decided_at, providerId: a.provider_id, createdAt: a.created_at, updatedAt: a.updated_at, reviewKey: reviewKeyOf(a) };
const irow = (i) => !i ? null : { id: i.id, providerId: i.provider_id, period: i.period, periodStart: i.period_start, periodEnd: i.period_end, plan: i.plan, amountYen: i.amount_yen, taxYen: i.tax_yen, planVersion: i.plan_version, method: i.method, refCode: i.ref_code, status: i.status, issuedAt: i.issued_at, dueDate: i.due_date, paidOn: i.paid_on, paidBy: i.paid_by, paidNote: i.paid_note || '', voidReason: i.void_reason || '' };
const prow = (p) => p && { id: p.id, name: p.name, category: p.category, area: p.area || '', langs: p.langs || '', feeNote: p.fee_note || '', licenseNo: p.license_no || '', feeModel: p.fee_model, active: !!p.active };
const pmeta = (m) => m ? { source: m.source, applicationId: m.application_id, address: m.address || '', licenseBody: m.license_body || '', termsVersion: m.terms_version, claimedAt: m.claimed_at } : null;
// 文书准备
const drow = (d) => d && { id: d.id, userId: d.user_id, formId: d.form_id, formCheckedOn: d.form_checked_on, vals: JSON.parse(d.vals), judgment: JSON.parse(d.judgment), createdAt: d.created_at, updatedAt: d.updated_at, version: d.version };
const rrow = (r) => ({ fields: JSON.parse(r.fields), judgment: JSON.parse(r.judgment), note: r.note || '', confirmedAt: r.confirmed_at || null, confirmedBy: r.confirmed_by ? JSON.parse(r.confirmed_by) : null, attestedAt: r.attested_at || null });
const draftSummary = (d) => ({ id: d.id, formId: d.formId, updatedAt: d.updatedAt, version: d.version, filled: Object.keys(d.vals).filter((k) => !k.startsWith('_')).length, judgment: Object.keys(d.judgment).length });
const aiUsageRow = (r) => ({ day: r.day, model: r.model, chats: r.chats, requests: r.requests, inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheWriteTokens: r.cache_write_tokens, cacheReadTokens: r.cache_read_tokens, costMicro: r.cost_micro, downgraded: r.downgraded });
// 缴费记录写入的值（UPDATE 和 INSERT 共用，顺序见两边的 ledgerWrite）
const ledgerVals = (it) => [it.via, it.due || null, it.due ? (it.dueSrc || null) : null, it.paidOn || null, it.onTime || null, it.method || null, it.receipt || null, it.backfill ? 1 : 0];

// ---- 助手对话：每一轮开始的时间 ----
// saveChat：r 是库里原来那一行（{ round_times, updated_at } 或 null），t 是现在。返回新的 round_times（和存着的几轮从后往前对齐）
function chatTimes(r, messages, opts, t) {
  const n = Math.max(1, messages.filter(isRoundStart).length);
  let times = r ? jsonOr(r.round_times, []) : [];
  if (!Array.isArray(times)) times = [];
  if (opts && opts.newRound) times = times.concat([t]);
  if (times.length < n) times = Array(n - times.length).fill(r ? r.updated_at : t).concat(times);
  return times.slice(-n);
}
// applyRetention：一行对话里超过 chatCut 的几轮删掉。返回 null（整行删掉）或 { messages, times }（留下的几轮）
function trimChat(r, chatCut) {
  let ms; try { ms = JSON.parse(r.messages); } catch (e) { ms = []; }
  if (!Array.isArray(ms)) ms = [];
  const starts = []; ms.forEach((m, k) => { if (isRoundStart(m)) starts.push(k); });
  let times = jsonOr(r.round_times, []); if (!Array.isArray(times)) times = [];
  // 对不上的（缺时间）按“最早的那几轮”补成过期，宁可多删
  if (times.length < starts.length) times = Array(starts.length - times.length).fill('').concat(times);
  times = times.slice(-starts.length);
  const keep = times.findIndex((x) => typeof x === 'string' && x >= chatCut);
  if (keep < 0 || !starts.length) return null;
  return { messages: ms.slice(starts[keep]), times: times.slice(keep) };
}

// ---- 服务商的展示规则（providerListing；规则的说明见 src/store/sqlite/providers.js 的 providerListing） ----
// p：{ active, source, claimed_at }（服务商和补充资料），invoices：这家已付款和已开出的账单按 period_start 排好，g：宽限天数
function listingOf(p, invoices, today, g) {
  if (!p) return { listed: false, listedUntil: null };
  if (p.source === 'direct') return { listed: !!p.active, listedUntil: null };
  if (p.source === 'legacy-hold') return { listed: false, listedUntil: null };
  // 经申请批准的：领取令牌之前看不到咨询，不展示（免费期的覆盖也要等领取之后）
  if (p.source === 'apply' && !p.claimed_at) return { listed: false, listedUntil: null };
  const runs = [];
  // 免费期过后才领取的，第一期从领取那天起收费（src/billing.js 的 billStartOf），接不上免费期；这一期还没付时照样从领取那天起展示到 期限 + 宽限，
  // 和免费期里领取、第一期接在免费期后面的服务商一样（领取在哪个月都一样）
  const claimDay = p.source === 'apply' && p.claimed_at ? jstToday(Date.parse(p.claimed_at)) : null;
  let cur = null; // { from, until }
  for (const inv of invoices) {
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
}

// 计数上限满了时抛的错（409，调用方按 status 转成 HTTP 答复）
const fullError = (msg) => Object.assign(new Error(msg), { status: 409 });
const LIMIT_MSG = {
  events: (max) => '记录的事件已经有 ' + max + ' 条了，请先删掉不需要的再记',
  ledger: () => '缴费记录已经有 ' + LEDGER_MAX + ' 期了，请先删掉不需要的再记',
  examPlans: (max) => '考试计划最多存 ' + max + ' 份，请先删掉不需要的',
  examResults: (max) => '考试记录最多存 ' + max + ' 条，请先删掉不需要的',
  formDrafts: (max) => '文书准备最多存 ' + max + ' 份，请先删掉不需要的'
};
// 账号已经删了（删号和这次写入同时发生，或者拿着已删账号的编号来写）：两种存储抛同一个错。
// PostgreSQL 由按账号的外键报出来（store-pg 的 clean 换成这个），SQLite 在同一个方法里先查 users（mustUser）。服务器按“需要登录”（401）答复，和删号之后再来的请求一样。
const goneError = () => Object.assign(new Error('账号不存在或已删除'), { status: 404, code: 'gone' });
// 文字里有空字符（U+0000）：PostgreSQL 的 text 存不了，SQLite 会悄悄截断。服务器收请求时一律 422（src/server.js 的 hasNul），
// store-pg 收到数据库的 22021 时兜底换成这个（服务器同样答 422），不让它变成 500
const TEXT_NUL_MSG = '内容里不能有空字符（U+0000）';
const textError = () => Object.assign(new Error(TEXT_NUL_MSG), { status: 422, code: 'bad_text' });
// 助手“同一个账号同一时间只答一句”的租约（chat_leases，见 claimChat）：占下的那一刻起 ttlMs 内有效，进程崩了也会过期，之后别的请求可以接手
const CHAT_LEASE_MIN_MS = 1000;
const KB_GAP_OK = (day, category, nodes) => /^\d{4}-\d{2}-\d{2}$/.test(day) && /^[A-G?]$/.test(category) && typeof nodes === 'string' && /^([0-6]-\d{1,2}(,[0-6]-\d{1,2}){0,9})?$/.test(nodes);

// 对外接口里不碰库、仍是同步的三个方法（见 src/store.js 开头第 1 条）
const SYNC_METHODS = new Set(['rateKey', 'configureListing', 'schemaNames']);
const IN_TX_MSG = (k) => 'store.' + k + '：事务回调里不能调用对外的接口（回调必须同步，只用 store.js 内部的方法）';

// ==== 发件箱的先后（2026-12-22，负责人同意的方案 A；docs/loadtest-2026-12.md 第 9 节） ====
// 高峰日（年末调整、确定申告那几天）一早会排进几十万封提醒，要几个小时才发得完；登录验证码 10 分钟就过期，不能排在它们后面。
// outbox.prio 是先后，数字小的先发，同一档里按到时间的先后：
//   0 urgent    验证码、账号安全的通知（新设备登录、邮箱更换和解除、已经绑定过、服务商令牌重新发放）、发给已换掉的邮箱的最后一封，
//               和验证码的占位行（pad）。占位行和它代替的验证码一样对待，外面的人不能从先后、快慢看出一个邮箱绑没绑定过
//   1 provider  服务商的（入驻申请的收到、审核结果、账单、新咨询通知）
//   2 到 7      期限提醒：今天到期、明天到期、2 到 7 天以内，每一档里真正的期限（dl）在“该留意的日子”前面。一封里有几件事的按最急的那一件。
//               看的是排的时候还剩几天，不看账本里的档：确定申告 3 月 8 日的第二封账本里记 1，离到期还有 7 天，不能和真的“明天到期”的排在一起
//               离到期超过 7 天的（确定申告 2 月 16 日起的第一封）在最后一档，而且排在这一档里说 7 天以内的事的后面（mailLane）
// prio 空着时按 kind 算（PRIO_SQL）：这一列之前写的行、滚动发布时旧进程写的行都是空的，照样排得上；旧的提醒不知道是哪一档，算在最急的一档，宁早不晚。
// 验证码和占位行不写 prio（都按 kind 算成 0），新旧进程写的一样。
const PRIO = { urgent: 0, provider: 1, reminder: 2 };
const PRIO_LAST = 7;
// 一件提醒的先后：daysLeft 是还剩几天（0 当天，1 前一天，2 以上都算 2 到 7 天），dl 是不是真正的期限
const reminderPrio = (daysLeft, dl) => PRIO.reminder + (daysLeft === 0 ? 0 : daysLeft === 1 ? 2 : 4) + (dl ? 0 : 1);
// 一封提醒的先后（queueReminderMail 用）：{ prio, aheadMs }。items：[{ daysLeft, dl, early }]，early 是离到期超过 7 天的第一封（src/scheduler.js 的 itemsOf）。
// 早说几周的那一封不能排在说 7 天以内的事的前面，也不为它加一档（旧版本的进程只看到 7，退回旧版本时那几封会一直排着）：放在最后一档，
// 同一档里别的邮件（2 到 7 天以内该留意的日子）的 next_try_at 写成 AHEAD_MS 以前。占一封时同一档按 next_try_at 排，所以它们先发；早说的最多排 26 天，早不过它们。
// 发失败过、被限流过的按新的重试时间重新排（和别的档一样）；占下了没发、还回去的回到原来的位置（claimNext 的 was、releaseMail 的 at）
const AHEAD_MS = 30 * DAY;
const mailLane = (items) => {
  const prio = Math.min(...items.map((it) => reminderPrio(it.daysLeft, it.dl && !it.early)));
  return { prio, aheadMs: prio === PRIO_LAST && items.some((it) => !it.early) ? AHEAD_MS : 0 };
};
// 两种存储建索引和查询用同一个式子（PostgreSQL 的在 src/pg/009_outbox_lanes.sql，已经执行过的迁移不能改：这里要改就另写一号迁移重建索引）
const PRIO_SQL = "COALESCE(prio, CASE WHEN kind IN ('pnotice','billing') THEN 1 WHEN kind='reminder' THEN 2 ELSE 0 END)";
// 还要发的行：发出、丢弃、放弃以后 next_try_at 都清空，所以“next_try_at 不空”就是在排队。索引只收这些行，查的时候也不写 status='queued'
// （写了的话 PostgreSQL 可能改用 outbox_due，积压几十万封、统计信息还是旧的时候每占一封要把排队的全看一遍），多写一句不能走索引的核对
const NOT_DONE_SQL = "status NOT IN ('sent','failed','dropped')";
// 占一封时从 prio 这一档取第一行的子查询（tie 是最后的排序：PostgreSQL 的 seq、SQLite 的 rowid；now 是现在的参数）
const pickSql = (prio, now, tie, lock) => 'SELECT id FROM outbox WHERE ' + PRIO_SQL + '=' + prio + ' AND next_try_at<=' + now + ' AND ' + NOT_DONE_SQL + ' ORDER BY next_try_at, created_at, ' + tie + ' LIMIT 1' + (lock || '');
// 从 0 到 maxPrio（不给就是全部）每一档一个，COALESCE 从左到右，前一档有就不看后面的。前面的 NULL 是因为 COALESCE 至少要两个值（SQLite）
const pickAnySql = (maxPrio, now, tie, lock) => {
  const n = maxPrio == null ? PRIO_LAST : Math.max(0, Math.min(PRIO_LAST, maxPrio | 0));
  return 'COALESCE(NULL, ' + Array.from({ length: n + 1 }, (_, i) => '(' + pickSql(i, now, tie, lock) + ')').join(', ') + ')';
};
// 过期的验证码和占位行（outbox_stale 这个索引）
const staleSql = (cut) => "kind IN ('code','pad') AND next_try_at IS NOT NULL AND created_at<=" + cut + ' AND ' + NOT_DONE_SQL;

// 今天、明天到期的提醒（2 到 5 档）还排着几封：过了日本时间半夜就不发了，来不来得及看它（src/jobs.js 的 mail.behind）。走 outbox_lane
const dueSql = PRIO_SQL + ' BETWEEN ' + PRIO.reminder + ' AND ' + (reminderPrio(7, true) - 1) + ' AND next_try_at IS NOT NULL';

// ==== 发信的闸（mail_gate，一行，所有进程共用） ====
// 每秒封数的上限：每封先在 next_us 上排一个时刻，相邻两封至少隔 1/上限 秒，不攒着一起发。
// 验证码那一档可以一直往后排；别的只有在下一个时刻离现在不到 GATE.lookaheadMs 时才排得上，不然等着：积压再多，验证码前面最多只有这么久的几封。
// 对方说太快了（429 等）：全部进程停到 paused_until_us。第一次按对方说的 Retry-After，没说就 baseMs；停完以后先只放一封去试
//（probe，给它 probeMs：比默认的 MAIL_TIMEOUT_MS 长、比 mailer.js 的 PAUSE_WAIT_MS 短，别的循环就在这一轮里等它的结果；MAIL_TIMEOUT_MS 设得更长时跟着变长），
// 又被限的每次加倍，最多 maxMs；成了才放开，不会几个进程一起又冲上去。
// 放开以后也不是马上回到设的速度：正常发着的时候被限一次，速度就降到当时的 slowTo（slow_step_us），以后每分钟快 speedUp 倍，直到设的上限。
// 这样上限设得比对方的真实限额高时，会自己停在限额下面一点来回，不会一直“发一小串、停 5 秒”。降到每秒 slowestPerSec 封为止。
// 一封信自己的问题（对方对某个收件人总是这样答）不能让全部的信一直停着：同一封被限过、之后别的信发得出去、它又被限，就算这一封普通的失败（own）；
// 去试的那一封又被限时，放回去多等 asideMs，让别的信先去试。
const GATE = { lookaheadMs: 200, baseMs: 5000, maxMs: 5 * 60 * 1000, minMs: 1000, retryAfterMaxMs: 60 * 60 * 1000, probeMs: 20 * 1000, sanityMs: 2 * 60 * 60 * 1000, slowTo: 0.7, speedUp: 1.1, slowestPerSec: 0.5, asideMs: 15 * 1000 };
// 第 streak 次连着被限时停多久。retryAfterMs：对方说的（没说是空）
const throttlePauseMs = (streak, retryAfterMs) => {
  const ra = retryAfterMs == null ? null : Math.max(GATE.minMs, Math.min(GATE.retryAfterMaxMs, retryAfterMs));
  const back = Math.min(GATE.maxMs, GATE.baseMs * 2 ** Math.min(20, Math.max(0, streak - 1)));
  return ra != null && streak <= 1 ? ra : Math.max(ra || 0, back);
};
// 眼下相邻两封至少隔多少微秒。step 是按设的上限算的（0 是不限）；g 是 mail_gate 那一行（slow_step_us 是降速时定的间隔，0 是没降；slow_at_us 是从什么时候起慢慢放快）。
// PostgreSQL 的 takeMailSlot 在语句里用同一个算法（src/store/pg/mail.js 的 STEP_SQL），改这里要一起改
const gateStep = (step, g, us) => {
  if (!(step > 0) || !(g.slow_step_us > step) || g.slow_at_us > us + GATE.sanityMs * 1000) return step;
  return Math.max(step, Math.round(g.slow_step_us * GATE.speedUp ** -Math.min(1000, Math.max(0, us - g.slow_at_us) / 6e7)));
};
// 被限流以后 mail_gate 那一行变成什么样（两种存储共用，各自在事务里先锁住那一行）。g：现在那一行（数字）；us：现在；
// w：{ retryAfterMs, token（去试的那一封：排时刻时给的凭据）, ratePerSec, limitedUs（这一封上次被限的时刻，没有是空） }。
// 返回 { own: true }（只是这一封的事，那一行不变）或 { own: false, counted, streak, until, slowStep, slowAt, pauseMs, retryMs（这一封过多久再发）, ratePerSec（降到每秒几封，不限速是空） }
const throttleNext = (g, us, w) => {
  if (w.limitedUs && g.resumed_us > w.limitedUs) return { own: true };
  const stuck = g.paused_until_us > us + GATE.sanityMs * 1000; // 时钟被拨过：不管原来的
  const probe = !!w.token && g.paused_until_us === w.token;
  const counted = probe || stuck || g.paused_until_us <= us;
  const streak = counted ? Math.min(1000, g.streak + 1) : g.streak;
  // 已经在停着（同时发出去的几封一起被限）：只算一次，对方要求更久的才往后延
  const until = counted ? us + throttlePauseMs(streak, w.retryAfterMs) * 1000 : Math.max(g.paused_until_us, w.retryAfterMs == null ? 0 : us + throttlePauseMs(1, w.retryAfterMs) * 1000);
  const step = w.ratePerSec > 0 ? Math.round(1e6 / w.ratePerSec) : 0;
  let slowStep = g.slow_step_us, slowAt = g.slow_at_us;
  // 只有正常发着的时候被限才降速；去试的那一封被限说明对方还没放开，和快慢无关。停着的时间不算进“慢慢放快”
  if (step && counted && !probe) slowStep = Math.min(Math.max(step, Math.round(1e6 / GATE.slowestPerSec)), Math.round(gateStep(step, g, us) / GATE.slowTo));
  if (slowStep) slowAt = Math.max(until, counted ? 0 : slowAt);
  const pauseMs = Math.ceil((until - us) / 1000);
  return { own: false, counted, streak, until, slowStep, slowAt, pauseMs, retryMs: pauseMs + (probe || w.limitedUs ? GATE.asideMs : 0), ratePerSec: step ? Math.round(1e8 / Math.max(step, slowStep)) / 100 : null };
};

module.exports = {
  PRIO, PRIO_LAST, PRIO_SQL, NOT_DONE_SQL, pickSql, pickAnySql, staleSql, dueSql, reminderPrio, mailLane, GATE, throttlePauseMs, gateStep, throttleNext,
  EMPTY_PROFILE, MAX_ATTEMPTS, MAX_SESSIONS, BACKOFF_MIN, retryMs, LEDGER_MAX, DAY, KB_GAP_DAYS, KB_GAP_KEEP_FROM, CODE_TTL_MS, PROOF_TTL_MS, UNAUTH_PURPOSES,
  addDays, jstToday, RETENTION, monthsBefore, RATE_MINUTE_MS, minuteOf, rateFromMinute, rateWaitOf, RATE_KEY_MAX_VALUES, rateKeyOf, assertRateKey, rateHashExprs, rateHashWhere, RETENTION_TABLES, RETENTION_PICKS, retentionCuts, lastKeyOf, isRoundStart, safeCode, isoOf, hash, newToken, same, jsonOr,
  row, lrow, eprow, errow, reviewKeyOf, arow, irow, prow, pmeta, drow, rrow, draftSummary, aiUsageRow, ledgerVals, chatTimes, trimChat, listingOf,
  fullError, goneError, textError, TEXT_NUL_MSG, CHAT_LEASE_MIN_MS, LIMIT_MSG, KB_GAP_OK, SYNC_METHODS, IN_TX_MSG
};
