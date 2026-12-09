// 合成的压测数据（docs/loadtest-2026-12.md）：往一个已经迁移好的、空的 PostgreSQL 库里灌 N 个假用户（默认 100 万）和他们 13 个月的数据。
// 只用 Node 自带的模块和 pg（已有的依赖）：按账号的数据在 JS 里算好，一批几千个账号用 INSERT … SELECT FROM unnest($1::text[], …) 写进去；
// 量大、形状简单的表（留痕、发件箱、提醒发送记录、限流记录等）直接在库里用 INSERT … SELECT generate_series 生成。
//
// 用法（只给压测用的库，绝不能对正式库跑）：
//   DATABASE_URL=postgres://…/zn1m node tools/gen-dataset.js [--users=1000000] [--seed=1] [--now=2026-12-09] [--jobs=3]
//   - 库里 users 表不是空的就拒绝（不会往有数据的库里掺假数据）；先按 src/pg/ 迁移到最新（和 npm run db:migrate 一样）。
//   - 灌数据时先去掉二级索引和外键（记下定义），灌完按原样建回来、核对和灌之前一模一样，再 ANALYZE。中途失败时打印要手动执行的建回语句。
//   - 同一个 --seed、--users、--now 生成的数据一样（伪随机全由 seed 和行号算出来，不用 Math.random、不用库的 random()）。
//   - 输出一行 JSON：每张表的行数、库的大小、每一步的用时。
// 压测脚本（tools/loadtest.js 的 SYNTH_USERS）用 synthUser(seed, i) 算出第 i 个账号的编号和令牌，直接登录这些账号。
//
// 数据一看就是假的：邮箱都是 u<序号>@example.invalid、p<序号>@example.invalid（.invalid 不会是真实域名），没有人名；
// 对话、咨询、备注都是“（合成数据）”开头的固定句子；令牌是按 seed 算出来的，谁都能算出来，所以这种库绝不能对外开放。
//
// ==== 分布的假设（docs/tech-stack-options.md“目标 100 万+ 用户”第一部分的容量模型；都可以按真实数据再调） ====
// 账号：注册时间在最近 13 个月里均匀分布；在留资格按 工作 35%、留学 15%、家族 10%、配偶 10%、永住 8%、无 7%、高度人才 5%、特定技能 5%、经营 3%、短期 2%；
//   在留期限多数在今后 1 到 1,100 天，约 2% 已经过了 30 天以内；70% 有社保。月活约 30%（容量模型）——这只影响压测时挑谁登录，不影响库里的数据。
// 邮箱：50% 绑了邮箱，其中 80%（也就是全部账号的 40%，容量模型的“40 万人开了提醒”）开了提醒，绑了的 1% 退过信。
// 事件：45% 的账号没有，其余每人 1 到 6 条（平均约 1.9 条/人；容量模型按 events 约 200 万行估算）。
// 已完成的任务：每人 0 到 10 个（users.done 和 done_log 一致）。缴费记录：25% 的账号用，每人年金、医保各约 1 到 18 期、住民税 1 到 4 期。
// 日语考试：10% 有计划、6% 有成绩。登录的其他设备（sessions）：25% 的账号有 1 到 2 个。
// 助手对话（chat_history）：15% 的账号有，每人 1 到 12 轮，每句几十到几百字（平均每人约 6 KB；容量模型按每天 2.5 万到 5 万句估）；
//   每个账号每天的 AI 花费（ai_user_spend，只留 2 天）：今天、昨天各约 3% 的账号。全站每天的用量（ai_usage）400 天。
// 咨询：2% 的账号发过 1 到 3 条（最近 24 个月），每条 0 到 2 条回复，10% 带行政书士的核对；文书准备的草稿 3% 的账号有。
// 服务商：账号数的 0.2%（100 万时 2,000 家，最少 20 家），80% 在架；经申请入驻的每月一张账单（13 个月）；入驻申请是服务商数的 1.5 倍。
// 留痕（audit）：平均每个账号 15 行，分布在最近 13 个月零 2 天（多出的 2 天让保存期限的任务第一次跑有事可做）。
// 发件箱（outbox）：平均每个账号 4.5 封，同样分布在 13 个月零 2 天：提醒 70%、验证码 25%、其他 5%；已发出 96%、丢弃 2%、失败 2%，
//   最近一小时里有约 0.05% 还在排队（一部分已经到时间该发）。30 天以前的正文和地址已经清掉（和 purgeExpired 跑过以后一样），验证码 1 小时以前的正文清掉。
// 提醒发送记录（reminder_sends）：每封提醒邮件 2 条（到期前 7 天那一档），另有 0.3 倍的“跳过”记录。
// 限流记录（rate_events）：最近 24 小时，每个账号 2 行（100 万时 200 万行）。验证码（email_challenges）：最近 24 小时，账号数的 5%。
// 已知和真实对不上的（2026-12-10 审查核对过，数字见 docs/loadtest-2026-12.md 第 1 节；没改，改了要重跑全部数字）：留痕、发件箱、限流记录每一行的时间和主人
//   是分开随机挑的，约一半早于主人注册，每月的量是平的（没有随活跃人数增长）；发件箱的提醒邮件的主人不看有没有邮箱、开没开提醒；
//   提醒发送记录的 rkey 是 md5(发件箱编号)，和引擎算的对不上（在这个库上跑提醒每轮都像第一次）；没有重度用户。
// 容量模型说第一年的库约 30 GB（不含照片）；这里的对话和留痕比那个估计小（本机磁盘有限），实际大小见输出和 docs/loadtest-2026-12.md。
const crypto = require('node:crypto');
const pg = require('pg');

const DAY = 864e5;
// 第 i 个合成账号的编号和令牌（压测脚本用同一个算法登录）。编号是 UUID 的样子（md5 排成 8-4-4-4-12），和 SQL 里的 uid() 一样
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const uuidOf = (h) => h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20, 32);
const synthUser = (seed, i) => ({ id: uuidOf(md5(seed + ':u:' + i)), token: 'synth-' + md5(seed + ':t:' + i) + md5(seed + ':t2:' + i) });
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
// 账号 i 的伪随机数（mulberry32，按 seed 和 i 起头）
function rngOf(seed, i, salt) {
  let a = parseInt(md5(seed + ':' + salt + ':' + i).slice(0, 8), 16) >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];
const wpick = (r, pairs) => { let x = r() * pairs.reduce((a, p) => a + p[1], 0); for (const p of pairs) { x -= p[1]; if (x < 0) return p[0]; } return pairs[0][0]; };
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString();

function parseArgs(argv) {
  const o = { users: 1000000, seed: 1, now: null, jobs: 3, batch: 2000 };
  for (const a of argv) {
    const m = /^--(users|seed|now|jobs|batch)=(.+)$/.exec(a);
    if (!m) throw new Error('不认识的参数：' + a + '（见 tools/gen-dataset.js 开头）');
    if (m[1] === 'now') { if (!/^\d{4}-\d{2}-\d{2}$/.test(m[2])) throw new Error('--now 写成 YYYY-MM-DD'); o.now = m[2]; } else {
      const n = Number(m[2]); if (!Number.isInteger(n) || n < 1) throw new Error('--' + m[1] + ' 须是正整数'); o[m[1]] = n;
    }
  }
  if (o.users > 5000000) throw new Error('--users 最多 5000000');
  return o;
}

// ==== 按账号在 JS 里算的几张表 ====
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
  form_reviews: [['inquiry_id', 'text'], ['provider_id', 'text'], ['fields', 'text'], ['judgment', 'text'], ['note', 'text'], ['confirmed_at', 'text'], ['confirmed_by', 'text'], ['attested_at', 'text'], ['updated_at', 'text']]
};
// 按 JS 生成的表写入的顺序（外键：先 users，咨询在回复之前）
const JS_TABLES = Object.keys(COLS);

const STATUS_W = [['work', 35], ['student', 15], ['family', 10], ['spouse', 10], ['pr', 8], ['none', 7], ['hsp', 5], ['ssw', 5], ['biz', 3], ['short', 2]];
const CHAT_Q = ['（合成数据）在留更新要提前多久准备？', '（合成数据）搬家以后住民登记怎么办？', '（合成数据）年金的缴款单丢了怎么办？', '（合成数据）换工作要通知入管吗？', '（合成数据）永住申请需要哪些材料？', '（合成数据）国保和社保有什么区别？'];
const CHAT_A = '【A】（合成数据）这是一段用来压测的固定回答，内容不对应任何真实的问题。按你的情况，先看路线页上的下一步，再对照官方说明核实具体的期限和材料。';

function genBatch(ctx, from, to) {
  const { seed, nowMs, nodeIds, evTypes, terms, providerIds, formId, formCheckedOn } = ctx;
  const out = {}; for (const t of JS_TABLES) { out[t] = {}; for (const [c] of COLS[t]) out[t][c] = []; }
  const push = (t, vals) => { const cols = COLS[t]; for (let k = 0; k < cols.length; k++) out[t][cols[k][0]].push(vals[k] === undefined ? null : vals[k]); };
  const today = ymd(nowMs + 9 * 3600e3);
  for (let i = from; i < to; i++) {
    const r = rngOf(seed, i, 'user'), { id, token } = synthUser(seed, i);
    const created = nowMs - Math.floor(r() * 395 * DAY) - 60e3;
    const status = wpick(r, STATUS_W);
    const entry = ymd(created - Math.floor(r() * 8 * 365 * DAY));
    const addr = ymd(Date.parse(entry) + Math.floor(r() * 14) * DAY);
    const exp = status === 'pr' || status === 'none' ? '' : ymd(r() < 0.02 ? nowMs - Math.floor(r() * 30) * DAY : nowMs + Math.floor(1 + r() * 1100) * DAY);
    const usesLedger = r() < 0.25;
    const ledgerOn = usesLedger ? ymd(created + Math.floor(r() * 30) * DAY) : '';
    const trips = []; const nt = Math.floor(r() * 3);
    for (let k = 0; k < nt; k++) { const s = nowMs - Math.floor(30 + r() * 900) * DAY; trips.push([ymd(s), ymd(s + Math.floor(3 + r() * 30) * DAY)]); }
    const profile = { status, entry, addr, exp, ins: r() < 0.7, age: true, lic: r() < 0.3, pr: r() < 0.4, arrive: entry, work: status === 'work' || status === 'hsp' ? entry : '', married: '', hsp: '0', jp: pick(r, ['', 'n1', 'n2', 'n3']), pay: true, trips,
      setup: pick(r, ['', 'done', 'done', 'skipped']), lifeGoal: pick(r, ['', 'work', 'pr', 'undecided', 'return']), goalYears: '', spouseKind: '', kids: '', parents: '', job: '', cond: {}, condOn: '',
      city: usesLedger ? pick(r, ['osaka-shi', 'osaka-other', 'other']) : '', jumin: usesLedger ? pick(r, ['normal', 'special', 'unknown']) : '', ledgerOn, priorities: [] };
    const nDone = Math.floor(r() * 11), done = {};
    for (let k = 0; k < nDone; k++) { const n = nodeIds[Math.floor(r() * nodeIds.length)]; if (done[n]) continue; done[n] = true; push('done_log', [id, n, ymd(created + Math.floor(r() * Math.max(1, (nowMs - created) / DAY)) * DAY), null]); }
    push('users', [id, sha256(token), iso(created), terms, iso(created), JSON.stringify(profile), JSON.stringify(done), '{}', JSON.stringify({ mail: false, cal: false, push: false }), Math.floor(r() * 30)]);
    // 邮箱和提醒
    if (r() < 0.5) {
      const optIn = r() < 0.8, bounced = r() < 0.01;
      push('user_emails', [id, 'u' + i + '@example.invalid', iso(created + 60e3), terms, optIn ? iso(created + 120e3) : null, 'unsub-' + md5(seed + ':s:' + i), bounced ? iso(created + 30 * DAY) : null]);
    }
    if (r() < 0.25) { const n = 1 + Math.floor(r() * 2); for (let k = 0; k < n; k++) push('sessions', [sha256('synth-session:' + seed + ':' + i + ':' + k), id, iso(created + k * DAY), iso(nowMs - Math.floor(r() * 60) * DAY), 'recover']); }
    // 事件
    if (r() >= 0.45) {
      const n = 1 + Math.floor(r() * 6);
      for (let k = 0; k < n; k++) {
        const d = created + Math.floor(r() * Math.max(1, (nowMs - created) / DAY + 60)) * DAY;
        push('events', [uuidOf(md5(seed + ':e:' + i + ':' + k)), id, pick(r, evTypes), ymd(d), r() < 0.2 ? '（合成数据）备注' : null, iso(created + k * 3600e3), r() < 0.3 && d < nowMs ? ymd(d) : null]);
      }
    }
    // 缴费记录：年金、医保按月，住民税按期
    if (usesLedger) {
      const startMonth = new Date(Date.parse(ledgerOn)); let n = 0;
      for (const kind of ['pension', 'health']) {
        const months = 1 + Math.floor(r() * 18);
        for (let k = 0; k < months; k++) {
          const d = new Date(Date.UTC(startMonth.getUTCFullYear(), startMonth.getUTCMonth() - k, 1));
          const period = d.toISOString().slice(0, 7); const paid = r() < 0.85;
          const due = ymd(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0));
          push('ledger_items', [uuidOf(md5(seed + ':l:' + i + ':' + kind + k)), id, kind, period, paid && r() < 0.3 ? 'company' : 'self', due, 'rule', paid ? due : null, paid ? 'yes' : null, paid ? pick(r, ['furikae', 'conbini', 'bank', 'app']) : null, null, k > 0 ? 1 : 0, iso(created + n * 60e3), iso(created + n * 60e3)]);
          n++;
        }
      }
      const fy = +today.slice(0, 4) - (today.slice(5, 7) < '06' ? 1 : 0), parts = 1 + Math.floor(r() * 4);
      for (let k = 1; k <= parts; k++) push('ledger_items', [uuidOf(md5(seed + ':j:' + i + ':' + k)), id, 'jumin', 'FY' + fy + '-' + k, 'self', null, null, r() < 0.7 ? today : null, null, null, null, 0, iso(created), iso(created)]);
    }
    // 日语考试
    if (r() < 0.1) push('exam_plans', [uuidOf(md5(seed + ':ep:' + i)), id, 'jlpt', pick(r, ['2026-12', '2027-07']), pick(r, ['N1', 'N2', 'N3']), '{}', iso(created), iso(created)]);
    if (r() < 0.06) { const pass = r() < 0.6; push('exam_results', [uuidOf(md5(seed + ':er:' + i)), id, 'jlpt', ymd(created), '2026-12', pick(r, ['N2', 'N3']), 60 + Math.floor(r() * 120), pass ? 'yes' : 'no', null, '', 0, iso(created), iso(created)]); }
    // 助手对话（最近 12 个月以内），每人 1 到 12 轮
    if (r() < 0.15) {
      const rounds = 1 + Math.floor(r() * 12), msgs = [], times = [];
      let t = Math.max(created, nowMs - 360 * DAY) + Math.floor(r() * 30) * DAY;
      for (let k = 0; k < rounds; k++) {
        t = Math.min(nowMs - 60e3, t + Math.floor(r() * 20) * DAY + 60e3);
        msgs.push({ role: 'user', content: pick(r, CHAT_Q) }, { role: 'assistant', content: [{ type: 'text', text: CHAT_A.repeat(1 + Math.floor(r() * 6)) }] });
        times.push(iso(t));
      }
      push('chat_history', [id, JSON.stringify(msgs), times[times.length - 1], JSON.stringify(times), times[0]]);
    }
    if (r() < 0.03) push('ai_user_spend', [id, today, 1000 + Math.floor(r() * 50000), 1 + Math.floor(r() * 5), iso(nowMs - Math.floor(r() * 8) * 3600e3)]);
    if (r() < 0.03) push('ai_user_spend', [id, ymd(nowMs + 9 * 3600e3 - DAY), 1000 + Math.floor(r() * 50000), 1 + Math.floor(r() * 5), iso(nowMs - DAY)]);
    // 文书准备和咨询
    let draft = null;
    if (r() < 0.03) { draft = uuidOf(md5(seed + ':fd:' + i)); push('form_drafts', [draft, id, formId, formCheckedOn, '{}', '{}', iso(created), iso(created), 0]); }
    if (r() < 0.02 && providerIds.length) {
      const n = 1 + Math.floor(r() * 3);
      for (let k = 0; k < n; k++) {
        const qid = uuidOf(md5(seed + ':q:' + i + ':' + k)), pid = providerIds[Math.floor(r() * providerIds.length)];
        const at = nowMs - Math.floor(r() * 730) * DAY - 3600e3, nr = Math.floor(r() * 3);
        let last = at;
        for (let j = 0; j < nr; j++) { last += Math.floor(1 + r() * 5) * DAY; push('replies', [uuidOf(md5(seed + ':r:' + i + ':' + k + ':' + j)), qid, '（合成数据）服务商的回复', iso(Math.min(last, nowMs - 60e3))]); }
        const withForm = draft && k === 0 && r() < 0.5;
        push('inquiries', [qid, id, pid, pick(r, nodeIds), 'gyosei', '（合成数据）想咨询在留更新的材料。', iso(at), pick(r, ['sent', 'viewed', 'closed']), iso(at), withForm ? draft : null, withForm ? '{}' : null, iso(Math.min(last, nowMs - 60e3))]);
        if (r() < 0.1) push('form_reviews', [qid, pid, '{}', '{}', null, null, null, null, iso(at + DAY)]);
      }
    }
  }
  return out;
}

// 一批写进去：每张表一条 INSERT … SELECT FROM unnest
async function insertCols(client, table, cols) {
  const spec = COLS[table];
  if (!cols[spec[0][0]].length) return 0;
  const sql = 'INSERT INTO ' + table + ' (' + spec.map((c) => c[0]).join(',') + ') SELECT * FROM unnest(' + spec.map((c, k) => '$' + (k + 1) + '::' + c[1] + '[]').join(',') + ')';
  await client.query(sql, spec.map((c) => cols[c[0]]));
  return cols[spec[0][0]].length;
}

// ==== 在库里用 generate_series 生成的表 ====
// 临时函数（只在这个连接上）：r(i, 盐) 是 [0,1) 的伪随机数，uid(i) 是第 i 个账号的编号（和 synthUser 一样）
const SQL_FUNCS = (seed) => [
  `CREATE FUNCTION pg_temp.r(i bigint, salt text) RETURNS float8 LANGUAGE sql IMMUTABLE AS $$ SELECT ('x' || substr(md5('${seed}:' || salt || ':' || i), 1, 8))::bit(32)::bigint / 4294967296.0 $$`,
  `CREATE FUNCTION pg_temp.uid(i bigint) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT substr(h,1,8)||'-'||substr(h,9,4)||'-'||substr(h,13,4)||'-'||substr(h,17,4)||'-'||substr(h,21,12) FROM (SELECT md5('${seed}:u:' || i) AS h) x $$`,
  `CREATE FUNCTION pg_temp.ts(ms float8) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT to_char(to_timestamp(ms / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$`
];

function bulkSql(o) {
  const N = o.users, now = o.nowMs, span = (395 + 2) * DAY;
  const nProv = Math.max(20, Math.round(N * 0.002));
  const out = {};
  // 服务商（在 JS 的批之前写：咨询要指向它们）
  out.providers = [
    `INSERT INTO providers (id, token_hash, name, category, area, langs, fee_note, license_no, fee_model, active, created_at)
     SELECT 'synth-p-' || g, md5('${o.seed}:pt:' || g), '（合成数据）服务商 ' || g, CASE WHEN g % 5 = 0 THEN 'tax' ELSE 'gyosei' END, '大阪', '中文', '（合成数据）', '第' || (10000000 + g) || '号',
            CASE WHEN g % 5 = 0 THEN 'affiliate_disclosed' ELSE 'fixed_listing' END, CASE WHEN pg_temp.r(g, 'pa') < 0.8 THEN 1 ELSE 0 END, pg_temp.ts(${now} - pg_temp.r(g, 'pc') * ${span})
     FROM generate_series(1, ${nProv}) g`,
    `INSERT INTO provider_meta (provider_id, source, application_id, address, license_body, terms_version, claimed_at)
     SELECT 'synth-p-' || g, CASE WHEN g % 3 = 0 THEN 'direct' ELSE 'apply' END, NULL, '（合成数据）地址', '大阪府行政書士会', '2026-11-27', pg_temp.ts(${now} - 400 * 86400000.0) FROM generate_series(1, ${nProv}) g`,
    `INSERT INTO provider_contacts (provider_id, email, verified_at, notify_on, unsub_token, bounced_at)
     SELECT 'synth-p-' || g, 'p' || g || '@example.invalid', pg_temp.ts(${now} - 400 * 86400000.0), CASE WHEN g % 10 = 0 THEN 0 ELSE 1 END, 'punsub-' || md5('${o.seed}:pu:' || g), NULL FROM generate_series(1, ${nProv}) g`,
    // 新咨询通知：5% 的服务商有一封还没发的通知（最早的一条在 10 分钟以内）
    `INSERT INTO provider_notices (provider_id, pending_since, last_sent_at, outbox_id, win_start, win_end)
     SELECT 'synth-p-' || g, CASE WHEN pg_temp.r(g, 'pn') < 0.05 THEN pg_temp.ts(${now} - pg_temp.r(g, 'pn2') * 600000) END, pg_temp.ts(${now} - 2 * 86400000.0), NULL, NULL, NULL FROM generate_series(1, ${nProv}) g`,
    // 账单：经申请入驻的每月一张（13 个月），最近一张还没付
    `INSERT INTO invoices (id, provider_id, period, period_start, period_end, plan, amount_yen, tax_yen, plan_version, method, ref_code, status, issued_at, due_date, paid_on, paid_by, paid_note, void_reason)
     SELECT 'synth-inv-' || g || '-' || m, 'synth-p-' || g, to_char(d, 'YYYY-MM'), to_char(d, 'YYYY-MM-DD'), to_char(d + interval '1 month' - interval '1 day', 'YYYY-MM-DD'), 'basic', 5000, 500, '2026-11', 'bank', 'SYN' || g || 'M' || m,
            CASE WHEN m = 0 THEN 'issued' ELSE 'paid' END, pg_temp.ts(extract(epoch FROM d) * 1000 - 5 * 86400000.0), to_char(d + interval '14 day', 'YYYY-MM-DD'), CASE WHEN m = 0 THEN NULL ELSE to_char(d + interval '7 day', 'YYYY-MM-DD') END, CASE WHEN m = 0 THEN NULL ELSE 'admin' END, NULL, NULL
     FROM generate_series(1, ${nProv}) g, generate_series(0, 12) m, LATERAL (SELECT date_trunc('month', to_timestamp(${now} / 1000.0) AT TIME ZONE 'UTC') - make_interval(months => m) AS d) x
     WHERE g % 3 <> 0`,
    `INSERT INTO invoice_reminders (invoice_id, stage, outbox_id, created_at) SELECT id, 'due', NULL, issued_at FROM invoices WHERE status = 'issued'`,
    `INSERT INTO provider_applications (id, ref, status, category, name, address, license_no, license_body, fee_note, area, langs, fee_model, email, email_verified_at, terms_version, agreed_at, created_at, updated_at)
     SELECT 'synth-pa-' || g, 'SYNA' || g, (ARRAY['approved','approved','pending','rejected','withdrawn','changes'])[1 + (g % 6)], 'gyosei', '（合成数据）申请 ' || g, '（合成数据）地址', '第' || (20000000 + g) || '号', '大阪府行政書士会', NULL, NULL, NULL, 'fixed_listing',
            'pa' || g || '@example.invalid', pg_temp.ts(${now} - pg_temp.r(g, 'pv') * ${span}), '2026-11-27', pg_temp.ts(${now} - pg_temp.r(g, 'pv') * ${span}), pg_temp.ts(${now} - pg_temp.r(g, 'pv') * ${span}), pg_temp.ts(${now} - pg_temp.r(g, 'pv') * ${span * 0.2})
     FROM generate_series(1, ${Math.round(nProv * 1.5)}) g`
  ];
  // 留痕：平均每个账号 15 行；5% 不带账号（全站的），带账号的按账号号码伪随机挑
  const nAudit = N * 15;
  out.audit = [`INSERT INTO audit (at, user_id, action, detail)
     SELECT pg_temp.ts(${now} - pg_temp.r(g, 'aa') * ${span}),
            CASE WHEN pg_temp.r(g, 'an') < 0.05 THEN NULL ELSE pg_temp.uid(floor(pg_temp.r(g, 'au') * ${N})::bigint) END,
            (ARRAY['state.sync','state.sync','task.done','profile.update','event.create','event.done','ledger.save','ledger.save','exam.plan.save','email.remind','session.recover','consent.renew','inquiry.create','user.create','email.bind'])[1 + floor(pg_temp.r(g, 'ac') * 15)::int],
            CASE WHEN pg_temp.r(g, 'ad') < 0.5 THEN NULL ELSE '{"n":' || floor(pg_temp.r(g, 'ae') * 100)::int || '}' END
     FROM generate_series(1, ${nAudit}) g`];
  // 发件箱：平均每个账号 4.5 封
  const nOut = Math.round(N * 4.5);
  out.outbox = [`INSERT INTO outbox (id, user_id, kind, to_addr, subject, body, headers, status, tries, next_try_at, last_error, created_at, sent_at)
     SELECT 'synth-o-' || g, uid, kind,
            CASE WHEN fresh THEN 'u' || u || '@example.invalid' ELSE '' END,
            CASE kind WHEN 'reminder' THEN '（合成数据）期限提醒' WHEN 'code' THEN '（合成数据）验证码' ELSE '（合成数据）通知' END,
            CASE WHEN fresh AND NOT (kind = 'code' AND age > 3600000) THEN repeat('（合成数据）邮件正文。', 20) ELSE '' END,
            CASE WHEN fresh THEN '{"List-Unsubscribe":"<https://example.invalid/u>"}' END,
            st, CASE WHEN st = 'queued' THEN 0 ELSE 1 END,
            CASE WHEN st = 'queued' THEN pg_temp.ts(${now} - 60000 + pg_temp.r(g, 'on') * 600000) END,
            CASE WHEN st = 'failed' THEN '（合成数据）发送失败' END,
            pg_temp.ts(${now} - age), CASE WHEN st = 'sent' THEN pg_temp.ts(${now} - age + 5000) END
     FROM (SELECT g, u, pg_temp.uid(u) AS uid, kind, age, age < 30 * 86400000.0 AS fresh,
                  CASE WHEN age < 3600000 AND pg_temp.r(g, 'oq') < 0.3 THEN 'queued' WHEN pg_temp.r(g, 'os') < 0.02 THEN 'dropped' WHEN pg_temp.r(g, 'os') < 0.04 THEN 'failed' ELSE 'sent' END AS st
           FROM (SELECT g, floor(pg_temp.r(g, 'ou') * ${Math.round(N * 0.5)})::bigint AS u,
                        CASE WHEN pg_temp.r(g, 'ok') < 0.7 THEN 'reminder' WHEN pg_temp.r(g, 'ok') < 0.95 THEN 'code' ELSE 'notice' END AS kind,
                        pg_temp.r(g, 'oa') * ${span} AS age
                 FROM generate_series(1, ${nOut}) g) a) b`];
  // 提醒发送记录：每封提醒 2 条（7 天前那一档），另有约 0.3 倍“跳过”。到期日 = 发信日 + 7 天
  out.reminder_sends = [`INSERT INTO reminder_sends (user_id, rkey, due, stage, status, outbox_id, created_at)
     SELECT o.user_id, md5(o.id || ':' || k), to_char((o.created_at::timestamptz + interval '7 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 7,
            CASE o.status WHEN 'queued' THEN 'queued' WHEN 'sent' THEN 'sent' WHEN 'dropped' THEN 'dropped' ELSE 'failed' END, o.id, o.created_at
     FROM outbox o, generate_series(1, 2) k WHERE o.kind = 'reminder' AND o.user_id IS NOT NULL`,
  `INSERT INTO reminder_sends (user_id, rkey, due, stage, status, outbox_id, created_at)
     SELECT o.user_id, md5(o.id || ':s'), to_char((o.created_at::timestamptz + interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 1, 'skipped', NULL, o.created_at
     FROM outbox o WHERE o.kind = 'reminder' AND o.user_id IS NOT NULL AND pg_temp.r(hashtext(o.id), 'rs') < 0.15`];
  // 限流记录：最近 24 小时，每个账号 2 行
  out.rate_events = [`INSERT INTO rate_events (bucket, at)
     SELECT (ARRAY['ev-u','chat-u','signup-ip','code-ip','code-e','recover-e','ledger-u','write-u'])[1 + floor(pg_temp.r(g, 'rb') * 8)::int] || ':' || md5('${o.seed}:rk:' || floor(pg_temp.r(g, 'rk') * ${N})::bigint),
            (${now} - floor(pg_temp.r(g, 'ra') * 86400000))::bigint
     FROM generate_series(1, ${N * 2}) g`];
  out.email_challenges = [`INSERT INTO email_challenges (id, purpose, user_id, email, code_hash, attempts, expires_at, used_at, created_at)
     SELECT 'synth-c-' || g, (ARRAY['bind','recover','bind','recover','confirm'])[1 + floor(pg_temp.r(g, 'cp') * 5)::int], pg_temp.uid(floor(pg_temp.r(g, 'cu') * ${N})::bigint), 'u' || floor(pg_temp.r(g, 'cu') * ${N})::bigint || '@example.invalid',
            md5('${o.seed}:ch:' || g), 0, pg_temp.ts(${now} - pg_temp.r(g, 'ca') * 86400000.0 + 600000), CASE WHEN pg_temp.r(g, 'cx') < 0.6 THEN pg_temp.ts(${now} - pg_temp.r(g, 'ca') * 86400000.0 + 60000) END, pg_temp.ts(${now} - pg_temp.r(g, 'ca') * 86400000.0)
     FROM generate_series(1, ${Math.round(N * 0.05)}) g`];
  out.ai_usage = [`INSERT INTO ai_usage (day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded, created_at)
     SELECT to_char((to_timestamp(${now} / 1000.0) AT TIME ZONE 'Asia/Tokyo') - make_interval(days => d), 'YYYY-MM-DD'), m, ${Math.round(N * 0.04)}, ${Math.round(N * 0.06)}, ${N * 300}, ${N * 40}, ${N * 10}, ${N * 200}, ${N * 25}, 0, pg_temp.ts(${now} - d * 86400000.0)
     FROM generate_series(0, 398) d, unnest(ARRAY['claude-sonnet','claude-haiku']) m`];
  out.kb_gaps = [`INSERT INTO kb_gaps (day, category, nodes, n)
     SELECT to_char((to_timestamp(${now} / 1000.0) AT TIME ZONE 'Asia/Tokyo') - make_interval(days => d), 'YYYY-MM-DD'), c, '', 1 + (d % 7) FROM generate_series(0, 398) d, unnest(ARRAY['A','B','C','D','E']) c`];
  out.nProv = nProv;
  return out;
}

// ==== 二级索引和外键：灌之前去掉，灌完建回来 ====
async function secondaryDefs(c, schema) {
  const idx = (await c.query(`SELECT i.relname AS name, pg_get_indexdef(i.oid) AS def FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = $1 AND NOT x.indisprimary AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.oid) AND t.relname <> 'schema_migrations' ORDER BY 1`, [schema])).rows;
  const fks = (await c.query(`SELECT k.conname AS name, t.relname AS tbl, pg_get_constraintdef(k.oid) AS def FROM pg_constraint k JOIN pg_class t ON t.oid = k.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = $1 AND k.contype = 'f' ORDER BY 1`, [schema])).rows;
  return { idx, fks };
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
  const nowMs = o.now ? Date.parse(o.now + 'T03:00:00Z') : Date.now();
  o.nowMs = nowMs;
  const createEngine = require('../src/engine');
  const ref = createEngine({});
  const forms = require('../src/forms').loadForms().list;
  const ctx = { seed: o.seed, nowMs, nodeIds: ref.NODES.map((n) => n.id), evTypes: Object.keys(ref.EVRULES), terms: require('../src/server').TERMS_VERSION, providerIds: [], formId: forms[0].id, formCheckedOn: forms[0].checkedOn || '2026-12-01' };
  const timings = {}; const t0 = Date.now();
  const step = async (name, fn) => { const s = Date.now(); const r = await fn(); timings[name] = +((Date.now() - s) / 1000).toFixed(1); console.error('  ' + name + '：' + timings[name] + ' 秒'); return r; };
  const conn = async () => { const c = new pg.Client({ connectionString: url, application_name: 'zairyu-navi-gen' }); await c.connect(); await c.query('SET search_path TO ' + quoteIdent(schema)); await c.query("SET statement_timeout = 0"); return c; };
  const main = await conn();
  console.error('合成数据：' + o.users + ' 个账号，seed ' + o.seed + '，今天按 ' + ymd(nowMs) + '，库 ' + redactUrl(url));
  await step('迁移', () => migrate(main, schema));
  if ((await main.query('SELECT 1 FROM users LIMIT 1')).rowCount) throw new Error('users 表不是空的：只往空库里灌合成数据（换一个库，或先删掉重建）');
  const before = await secondaryDefs(main, schema);
  let dropped = false;
  const restoreSql = () => before.idx.map((x) => x.def + ';').concat(before.fks.map((x) => 'ALTER TABLE ' + x.tbl + ' ADD CONSTRAINT ' + x.name + ' ' + x.def + ';')).join('\n');
  try {
    await step('去掉二级索引和外键', async () => {
      for (const x of before.fks) await main.query('ALTER TABLE ' + x.tbl + ' DROP CONSTRAINT ' + x.name);
      for (const x of before.idx) await main.query('DROP INDEX ' + x.name);
      dropped = true;
    });
    for (const f of SQL_FUNCS(o.seed)) await main.query(f);
    const bulk = bulkSql(o);
    await step('服务商、账单、入驻申请', async () => { for (const s of bulk.providers) await main.query(s); });
    ctx.providerIds = (await main.query("SELECT id FROM providers WHERE active=1 ORDER BY id")).rows.map((r) => r.id);
    // 按账号的几张表：几个连接并行，每个连接一批一批地写
    await step('按账号的表（JS 算、unnest 写）', async () => {
      let next = 0; const counts = {};
      const workers = await Promise.all(Array.from({ length: o.jobs }, conn));
      try {
        await Promise.all(workers.map(async (c) => {
          for (;;) {
            const from = next; if (from >= o.users) return; const to = next = Math.min(o.users, from + o.batch);
            const b = genBatch(ctx, from, to);
            await c.query('BEGIN');
            for (const t of JS_TABLES) counts[t] = (counts[t] || 0) + await insertCols(c, t, b[t]);
            await c.query('COMMIT');
            if (Math.floor(to / 50000) !== Math.floor(from / 50000)) console.error('    ' + to + ' / ' + o.users);
          }
        }));
      } finally { await Promise.all(workers.map((c) => c.end())); }
    });
    // 量大的几张表：各开一个连接并行生成（提醒发送记录要等发件箱）
    await step('留痕、发件箱、提醒记录、限流、验证码、用量（generate_series）', async () => {
      const run = async (sqls) => { const c = await conn(); try { for (const f of SQL_FUNCS(o.seed)) await c.query(f); for (const s of sqls) await c.query(s); } finally { await c.end(); } };
      await Promise.all([run(bulk.audit), run(bulk.outbox.concat(bulk.reminder_sends)), run(bulk.rate_events.concat(bulk.email_challenges, bulk.ai_usage, bulk.kb_gaps))]);
    });
    await step('建回二级索引和外键', async () => {
      // 索引几个连接并行建（每个连接 maintenance_work_mem 按库的设置）
      const queue = before.idx.slice();
      const workers = await Promise.all(Array.from({ length: Math.min(o.jobs, 4) }, conn));
      try { await Promise.all(workers.map(async (c) => { for (let x; (x = queue.shift());) await c.query(x.def); })); } finally { await Promise.all(workers.map((c) => c.end())); }
      for (const x of before.fks) await main.query('ALTER TABLE ' + x.tbl + ' ADD CONSTRAINT ' + x.name + ' ' + x.def);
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
    console.log(JSON.stringify({ msg: "gen-dataset", users: o.users, seed: o.seed, now: ymd(nowMs), providers: bulk.nProv, dbMB: +(dbBytes / 1048576).toFixed(0), seconds: +((Date.now() - t0) / 1000).toFixed(1), timings, tables: rows }));
  } catch (e) {
    if (dropped) console.error('出错时二级索引和外键还没建回来；修好后手动执行：\n' + restoreSql());
    throw e;
  } finally { await main.end(); }
}

module.exports = { synthUser, rngOf, parseArgs, genBatch, COLS };
if (require.main === module) main().catch((e) => { console.error('合成数据：' + (e && e.message ? e.message : e)); process.exit(1); });
