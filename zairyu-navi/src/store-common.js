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

module.exports = {
  EMPTY_PROFILE, MAX_ATTEMPTS, MAX_SESSIONS, BACKOFF_MIN, LEDGER_MAX, DAY, KB_GAP_DAYS, KB_GAP_KEEP_FROM, CODE_TTL_MS, PROOF_TTL_MS, UNAUTH_PURPOSES,
  addDays, jstToday, RETENTION, monthsBefore, RATE_MINUTE_MS, minuteOf, rateFromMinute, rateWaitOf, isRoundStart, safeCode, isoOf, hash, newToken, same, jsonOr,
  row, lrow, eprow, errow, reviewKeyOf, arow, irow, prow, pmeta, drow, rrow, draftSummary, aiUsageRow, ledgerVals, chatTimes, trimChat, listingOf,
  fullError, goneError, textError, TEXT_NUL_MSG, CHAT_LEASE_MIN_MS, LIMIT_MSG, KB_GAP_OK, SYNC_METHODS, IN_TX_MSG
};
