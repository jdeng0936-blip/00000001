// 核对 tools/gen-dataset.js 灌的合成库像不像真的（docs/loadtest-2026-12.md 第 8 节）。只读，不改库里的东西。只用 Node 自带的模块和 pg。
// 用法：DATABASE_URL=… [PG_SCHEMA=…] node tools/dataset-check.js [--now=2026-12-15T03:00] [--sample=2000] [--json]
//   --now 是生成时的“现在”（和 gen-dataset 的 --now 一样的写法）；不写时从库里读（gen-dataset 写的全站用量 ai_usage 今天那一行的 created_at 就是它）。
//   --sample 核对提醒记录时挑几个开着提醒的账号（按编号的 md5 排，每次挑的一样）。
// 一项一项地查，每项给出数字和过没过；有一项不过时退出码是 1：
//   1. 每张属于账号的表里，没有一行的时间早于这个账号注册（或晚于“现在”）；日期列（完成日期、缴费日）不晚于记下它的那一天，住民税在当年度开始以后记；
//      对话的每一轮、验证码用的时刻、发件箱发出的时刻、核对表也在范围里；限流记录按 key 里账号编号的哈希对回账号。
//      服务商那边：咨询、账单、认领、核实邮箱都不早于服务商入驻，不属于账号的留痕指向那一刻已经入驻的服务商。
//   2. 每 30 天的量随已注册的人数增长：留痕和发件箱里的验证码、通知（提醒邮件有年末调整那种全站同一天的高峰，只列出来不判）。
//   3. 提醒邮件和提醒记录只属于开着提醒的账号、在开提醒之后、退信之前；验证码和通知只发给绑了邮箱的账号、退信之后不再发。
//      邮件的状态和后来的事对得上：绑上邮箱、找回登录用的验证码是发出去了的（没有失败的验证码之后马上绑上或找回）；验证码发出或放弃后正文和地址已清掉；
//      有回复的咨询不是 sent、viewed。
//   4. 提醒记录的 rkey 和定时任务算的一样：挑的账号按库里的数据建引擎（store.reminderStates，和定时提醒同一条路），算“现在”该占档的每一条（0 到 7 天内到期的，和 2 月 16 日起的确定申告），
//      看提醒记录里有没有这一档（报百分比；不低于 95%、没有的都是最近一小时才开提醒的，算过）；没有的就是在“现在”再跑一轮会排的（报几封、几条）。
//      每年的几件：年末调整、住民税只占 7 天前那一档；4-5 标了完成、点了“我今年不用申告”以后，那一次不再占档。
//      另核对每一条占了档的提醒记录：只用那一轮以前记下的事件、缴费、考试计划建引擎，算得出这一条（不该有“数据还没记下就先占了档”的）。
//      另报今天日本时间 0 点以来的几轮（一般就是 9 点那一轮）排了几封。
//   5. 重度用户：事件 10 条以上的账号约占 1%（普通账号最多 6 条），留痕、缴费、事件约是别人的 10 倍。
//   6. 限流记录的 key 都是 src/server.js 的样子（“前缀:sha256”或“前缀:sha256:sha256”，前缀是 server.js 里有的），都在最近 24 小时（报两个哈希的占多少）；
//      rate_minutes 里全站助手的次数和 chat-u 的行一样多。
//   7. 保存期限有事可做：ai_user_spend 有过了 2 天的行（另列出别的表过期了多少行，只列不判）。
//   8. 几张表之间的量对得上：最近 24 小时的限流记录和同一段时间里的动作（要验证码、核对、咨询、新建账号、记事件、考试、草稿）一样多；
//      最近一天来过的账号数和前 7 天的中位数差不多（不是只有最近一天特别多）；每个日本日每人的 AI 花费加起来等于全站的用量（最近三天），
//      全站今天、这个月的花费不到 src/aicost.js 默认的上限（不然压测时问助手全是 429）。
const pg = require('pg');
const DAY = 864e5;

function parseArgs(argv) {
  const { nowArg } = require('./gen-dataset');
  const o = { now: null, sample: 2000, json: false };
  for (const a of argv) {
    if (a === '--json') { o.json = true; continue; }
    const m = /^--(now|sample)=(.+)$/.exec(a);
    if (!m) throw new Error('不认识的参数：' + a + '（见 tools/dataset-check.js 开头）');
    if (m[1] === 'now') o.now = nowArg(m[2]);
    else { const n = Number(m[2]); if (!Number.isInteger(n) || n < 10 || n > 100000) throw new Error('--sample 须是 10 到 100000 的整数'); o.sample = n; }
  }
  return o;
}

// 属于账号的表：[表, 时间列（文字的 ISO 时刻）]
const OWNED = [
  ['audit', 'at'], ['outbox', 'created_at'], ['outbox', 'sent_at'], ['reminder_sends', 'created_at'], ['reminder_mutes', 'created_at'], ['events', 'created_at'], ['ledger_items', 'created_at'], ['ledger_items', 'updated_at'],
  ['sessions', 'created_at'], ['sessions', 'last_used_at'], ['user_emails', 'verified_at'], ['user_emails', 'remind_opt_in_at'], ['user_emails', 'bounced_at'],
  ['chat_history', 'oldest_at'], ['chat_history', 'updated_at'], ['ai_user_spend', 'created_at'], ['inquiries', 'created_at'], ['inquiries', 'last_at'], ['form_drafts', 'created_at'],
  ['exam_plans', 'created_at'], ['exam_results', 'created_at'], ['email_challenges', 'created_at'], ['email_challenges', 'used_at']
];
// 限流 key 里第一个值是账号编号的前缀（src/server.js）
const USER_PREFIXES = ['ev-u', 'ledger-u', 'ledger-bulk', 'form-u', 'form-new', 'exam-u', 'chat-u', 'ver-u', 'req-u', 'inq-u', 'inq-up', 'req-bind-ue', 'req-old-ue'];
const SERVER_PREFIXES = USER_PREFIXES.concat(['chat-ip', 'req-ip', 'ver-ip', 'signup-ip', 'inq-ip', 'req-recover-ie', 'req-recover-em', 'req-bind-em', 'req-old-em', 'req-papply-ie', 'req-papply-em', 'req-pclaim-ie', 'req-pclaim-em', 'papply-submit', 'prov-review', 'code-new-all', 'chat-all']);
const jstYmdOf = (ms) => new Date(Math.floor((ms + 9 * 3600e3) / DAY) * DAY).toISOString().slice(0, 10);

async function check(c, o) {
  const { retentionCuts, RETENTION_TABLES, row, lrow, eprow, errow } = require('../src/store-common');
  const one = async (sql, args) => (await c.query(sql, args)).rows[0];
  const num = async (sql, args) => Number(Object.values(await one(sql, args))[0]);
  let nowMs;
  if (o.now) nowMs = require('./gen-dataset').nowOf(o.now);
  else { const r = await one('SELECT MAX(created_at) AS t FROM ai_usage'); if (!r || !r.t) throw new Error('库里没有 ai_usage：不是 gen-dataset 灌的库？用 --now 指定生成时的“现在”'); nowMs = Date.parse(r.t); }
  const nowIso = new Date(nowMs).toISOString(), dayAgoIso = new Date(nowMs - DAY).toISOString(), today = jstYmdOf(nowMs);
  const users = await num('SELECT COUNT(*) FROM users');
  const checks = [];
  const add = (name, ok, data) => checks.push({ name, ok: !!ok, ...data });

  // 1. 没有一行早于主人注册、晚于现在；日期列不晚于记下的那天；服务商那边不早于入驻
  const bad = {};
  for (const [t, col] of OWNED) bad[t + '.' + col] = await num(`SELECT COUNT(*) FROM ${t} x JOIN users u ON u.id = x.user_id WHERE x.${col} IS NOT NULL AND (x.${col} < u.created_at OR x.${col} > $1)`, [nowIso]);
  const jst = (col) => `to_char(${col}::timestamptz AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD')`;
  bad['done_log.done_on'] = await num(`SELECT COUNT(*) FROM done_log d JOIN users u ON u.id = d.user_id WHERE (d.done_on < ${jst('u.created_at')} AND NOT (d.node_id = '4-5' AND d.done_on LIKE '%-03-15')) OR d.done_on > $1`, [today]); // 4-5 在 3月16日到9月标的记 3月15日，可以早于注册
  bad['events.done_on'] = await num('SELECT COUNT(*) FROM events WHERE done_on > $1', [today]);
  bad['ledger_items.paid_on'] = await num(`SELECT COUNT(*) FROM ledger_items WHERE paid_on > ${jst('updated_at')} OR paid_on > $1`, [today]);
  // 住民税：当年度（FY2026 是 2026-06-01 日本时间起）开始以前记的
  bad['ledger_items.jumin_before_fy'] = await num("SELECT COUNT(*) FROM ledger_items WHERE kind = 'jumin' AND " + jst('created_at') + " < substr(period, 3, 4) || '-06-01'");
  bad['outbox.sent_before_created'] = await num('SELECT COUNT(*) FROM outbox WHERE sent_at < created_at');
  bad['email_challenges.used_before_created'] = await num('SELECT COUNT(*) FROM email_challenges WHERE used_at < created_at OR used_at > expires_at');
  bad['sessions.last_used_before_created'] = await num('SELECT COUNT(*) FROM sessions WHERE last_used_at < created_at');
  bad['chat_history.round_times'] = await num(`SELECT COUNT(*) FROM chat_history h JOIN users u ON u.id = h.user_id, jsonb_array_elements_text(h.round_times::jsonb) t WHERE t < u.created_at OR t > $1 OR t < h.oldest_at OR t > h.updated_at`, [nowIso]);
  bad['replies.created_at'] = await num('SELECT COUNT(*) FROM replies r JOIN inquiries i ON i.id = r.inquiry_id WHERE r.created_at < i.created_at OR r.created_at > $1', [nowIso]);
  bad['form_reviews.updated_at'] = await num('SELECT COUNT(*) FROM form_reviews f JOIN inquiries i ON i.id = f.inquiry_id WHERE f.updated_at < i.created_at OR f.updated_at > $1 OR f.provider_id <> i.provider_id', [nowIso]);
  bad['inquiries.before_provider'] = await num('SELECT COUNT(*) FROM inquiries i JOIN providers p ON p.id = i.provider_id WHERE i.created_at < p.created_at');
  bad['invoices.before_provider'] = await num('SELECT COUNT(*) FROM invoices v JOIN providers p ON p.id = v.provider_id WHERE v.issued_at < p.created_at OR v.issued_at > $1', [nowIso]);
  bad['provider_meta.claimed_at'] = await num('SELECT COUNT(*) FROM provider_meta m JOIN providers p ON p.id = m.provider_id WHERE m.claimed_at < p.created_at OR m.claimed_at > $1', [nowIso]);
  bad['provider_contacts.verified_at'] = await num('SELECT COUNT(*) FROM provider_contacts k JOIN providers p ON p.id = k.provider_id WHERE k.verified_at < p.created_at OR k.verified_at > $1', [nowIso]);
  bad['providers.created_at'] = await num('SELECT COUNT(*) FROM providers WHERE created_at > $1', [nowIso]);
  // 不属于账号的留痕：指向的服务商要存在、那一刻已经入驻
  bad['audit.provider'] = await num("SELECT COUNT(*) FROM audit a LEFT JOIN providers p ON p.id = a.detail::jsonb->>'id' WHERE a.user_id IS NULL AND a.detail LIKE '{\"id\":\"synth-p-%' AND (p.id IS NULL OR a.at < p.created_at)");
  const rateOwned = await one(`WITH h AS (SELECT encode(sha256(convert_to(id, 'UTF8')), 'hex') AS h, (extract(epoch FROM created_at::timestamptz) * 1000)::bigint AS c FROM users)
    SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE r.at < h.c) AS early FROM rate_events r JOIN h ON h.h = substr(r.bucket, strpos(r.bucket, ':') + 1, 64) WHERE split_part(r.bucket, ':', 1) = ANY($1)`, [USER_PREFIXES]);
  bad['rate_events.at'] = Number(rateOwned.early);
  const totalBad = Object.values(bad).reduce((a, b) => a + b, 0);
  add('属于账号的行都在主人注册之后、现在之前（服务商那边都在入驻之后）', totalBad === 0, { violations: totalBad, byColumn: Object.fromEntries(Object.entries(bad).filter(([, v]) => v)), rateRowsMatchedToUsers: Number(rateOwned.n) });

  // 2. 每 30 天的量（第 0 段是最近 30 天）
  const wins = async (sql) => {
    const rows = (await c.query(sql, [nowMs])).rows; const out = {};
    for (const r of rows) out[r.w] = Number(r.n);
    return Array.from({ length: 14 }, (_, w) => out[w] || 0);
  };
  const winOf = (col) => `floor(($1 - extract(epoch FROM ${col}::timestamptz) * 1000) / ${30 * DAY})::int`;
  const auditW = await wins(`SELECT ${winOf('at')} AS w, COUNT(*) AS n FROM audit WHERE user_id IS NOT NULL GROUP BY 1`);
  const mailW = await wins(`SELECT ${winOf('created_at')} AS w, COUNT(*) AS n FROM outbox WHERE kind IN ('code','notice') GROUP BY 1`);
  const remindW = await wins(`SELECT ${winOf('created_at')} AS w, COUNT(*) AS n FROM outbox WHERE kind = 'reminder' GROUP BY 1`);
  const signupW = await wins(`SELECT ${winOf('created_at')} AS w, COUNT(*) AS n FROM users GROUP BY 1`);
  // 判：第 11 段到第 0 段（第 12、13 段只有一部分账号、第 13 段不满 30 天）三段一组加起来（小库里一段的数会上下跳），每一组比更早的一组多，最近一组至少是最早一组的 2 倍
  const grows = (s) => { const g = [0, 3, 6, 9].map((w) => s[w] + s[w + 1] + s[w + 2]); return g[0] > g[1] && g[1] > g[2] && g[2] > g[3] && g[0] >= 2 * g[3]; };
  add('每 30 天的量随已注册的人数增长（第 0 段是最近 30 天）', grows(auditW) && grows(mailW), { audit: auditW, codeAndNotice: mailW, reminderMails: remindW, signups: signupW });

  // 3. 提醒邮件只给开着提醒的、在开提醒之后、退信之前；验证码和通知只给绑了邮箱的；邮件的状态和后来的事对得上
  const remindBad = await one(`SELECT COUNT(*) FILTER (WHERE e.user_id IS NULL) AS no_email, COUNT(*) FILTER (WHERE e.user_id IS NOT NULL AND e.remind_opt_in_at IS NULL) AS no_opt_in,
      COUNT(*) FILTER (WHERE o.created_at < e.remind_opt_in_at) AS before_opt_in, COUNT(*) FILTER (WHERE o.created_at > e.bounced_at) AS after_bounce, COUNT(*) AS n
    FROM outbox o LEFT JOIN user_emails e ON e.user_id = o.user_id WHERE o.kind = 'reminder'`);
  const sendsBad = await one(`SELECT COUNT(*) FILTER (WHERE e.user_id IS NULL OR e.remind_opt_in_at IS NULL OR s.created_at < e.remind_opt_in_at OR s.created_at > e.bounced_at) AS bad, COUNT(*) AS n
    FROM reminder_sends s LEFT JOIN user_emails e ON e.user_id = s.user_id`);
  const codeBad = await one(`SELECT COUNT(*) FILTER (WHERE e.user_id IS NULL) AS no_email, COUNT(*) FILTER (WHERE o.created_at > e.bounced_at) AS after_bounce,
      COUNT(*) FILTER (WHERE o.created_at < to_char((e.verified_at::timestamptz - interval '10 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS before_bind,
      COUNT(*) FILTER (WHERE o.kind = 'code' AND o.status = 'failed' AND o.created_at <= e.verified_at) AS failed_code_then_bound,
      COUNT(*) FILTER (WHERE o.kind = 'code' AND o.status IN ('sent', 'failed') AND (o.to_addr <> '' OR o.body <> '')) AS code_not_blanked, COUNT(*) AS n
    FROM outbox o LEFT JOIN user_emails e ON e.user_id = o.user_id WHERE o.kind IN ('code','notice') AND o.user_id IS NOT NULL`);
  // 找回登录的设备：之前几分钟里要有一封发出去了的验证码
  const recoverBad = await num(`SELECT COUNT(*) FROM sessions s WHERE s.via = 'recover' AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.user_id = s.user_id AND o.kind = 'code' AND o.status = 'sent'
      AND o.created_at <= s.created_at AND o.created_at >= to_char((s.created_at::timestamptz - interval '5 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`);
  // 提醒邮件的先后（outbox.prio）和排的那天最急的一条还剩几天对得上（store-common 的 mailLane；不看账本里的档：确定申告 3 月 8 日的第二封记的是 1）。009 号迁移以前造的库是空的，不看
  const prioBad = await num(`SELECT COUNT(*) FROM (SELECT o.prio, MIN(s.due::date - ${jst('o.created_at')}::date) AS days FROM outbox o JOIN reminder_sends s ON s.outbox_id = o.id WHERE o.kind = 'reminder' AND o.prio IS NOT NULL GROUP BY o.id, o.prio) x
    WHERE (x.prio - 2) / 2 <> CASE x.days WHEN 0 THEN 0 WHEN 1 THEN 1 ELSE 2 END OR x.prio NOT BETWEEN 2 AND 7`);
  const inqBad = await num("SELECT COUNT(*) FROM inquiries i WHERE i.status IN ('sent','viewed') AND EXISTS (SELECT 1 FROM replies r WHERE r.inquiry_id = i.id)");
  const nz = (r) => Object.entries(r).filter(([k]) => k !== 'n').reduce((a, [, v]) => a + Number(v), 0);
  add('提醒邮件只给开着提醒的账号（开之后、退信之前），验证码和通知只给绑了邮箱的；用过的验证码是发出去了的，发出后清掉；有回复的咨询不是 sent、viewed',
    nz(remindBad) === 0 && Number(sendsBad.bad) === 0 && nz(codeBad) === 0 && recoverBad === 0 && inqBad === 0 && prioBad === 0,
    { reminderMails: remindBad, reminderSends: sendsBad, codeAndNotice: codeBad, recoverWithoutSentCode: recoverBad, repliedButSentOrViewed: inqBad, reminderPrioMismatch: prioBad });

  // 4. rkey 和定时任务算的一样；占了档的提醒那一轮以前算得出来
  const createEngine = require('../src/engine');
  const { createStore } = require('../src/store');
  const { engineStates } = require('../src/state');
  const { itemsOf, mailableOf, jstDayMs } = require('../src/scheduler');
  const store = createStore('dataset-check', { backend: 'pg', schema: o.schema, databaseUrl: o.url, poolMax: 2 });
  let rk;
  try {
    await store.ready();
    const ids = (await c.query('SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL ORDER BY md5(user_id) LIMIT $1', [o.sample])).rows.map((r) => r.user_id);
    const states = await engineStates(store, ids, nowMs);
    const want = [];
    states.forEach((s, k) => { if (s) for (const it of itemsOf(s.engine(), nowMs)) want.push([ids[k], it.rkey, it.due, it.stage]); });
    const have = new Set((await c.query('SELECT user_id, rkey, due, stage FROM reminder_sends WHERE user_id = ANY($1)', [ids])).rows.map((r) => [r.user_id, r.rkey, r.due, r.stage].join('|')));
    const miss = want.filter((w) => !have.has(w.join('|')));
    // 没占的里头，一小时之内才开提醒的（上一轮之后才开，下一轮才轮到）、一小时之内才记下数据的是该有的；别的说明 rkey 或占档的算法和定时任务对不上
    const optIn = new Map((await c.query('SELECT user_id, remind_opt_in_at FROM user_emails WHERE user_id = ANY($1)', [[...new Set(miss.map((m) => m[0]))]])).rows.map((x) => [x.user_id, Date.parse(x.remind_opt_in_at)]));
    const recent = new Set((await c.query(`SELECT user_id FROM events WHERE user_id = ANY($1) AND created_at > $2 UNION SELECT user_id FROM ledger_items WHERE user_id = ANY($1) AND created_at > $2
      UNION SELECT user_id FROM exam_plans WHERE user_id = ANY($1) AND created_at > $2 UNION SELECT user_id FROM exam_results WHERE user_id = ANY($1) AND created_at > $2`, [[...new Set(miss.map((m) => m[0]))], new Date(nowMs - 3600e3).toISOString()])).rows.map((x) => x.user_id));
    const unexplained = miss.filter((m) => !(optIn.get(m[0]) > nowMs - 3600e3) && !recent.has(m[0])).length;
    const todayIso = new Date(jstDayMs(nowMs) - 9 * 3600e3).toISOString();
    const firstRun = await one("SELECT COUNT(DISTINCT o.id) AS mails, COUNT(s.*) AS items FROM outbox o JOIN reminder_sends s ON s.outbox_id = o.id WHERE o.kind = 'reminder' AND o.created_at >= $1", [todayIso]);
    // 占了档的每一条：只用那一轮（提醒记录的 created_at）以前记下的事件、缴费、考试计划建引擎，算得出这一条（“每年”往前补的按月日对）
    const q = (sql) => c.query(sql, [ids]).then((r) => r.rows);
    const rows = []; // 同一个连接，一条一条地读
    for (const sql of [
      'SELECT * FROM users WHERE id = ANY($1)',
      'SELECT user_id, id, type, date, note, done_on AS "doneOn", created_at FROM events WHERE user_id = ANY($1) ORDER BY user_id, date, seq',
      'SELECT user_id, node_id AS "nodeId", done_on AS "doneOn", due_on AS "dueOn" FROM done_log WHERE user_id = ANY($1) ORDER BY user_id, node_id',
      'SELECT * FROM ledger_items WHERE user_id = ANY($1) ORDER BY user_id, kind, period',
      'SELECT * FROM exam_plans WHERE user_id = ANY($1) ORDER BY user_id, created_at, id',
      'SELECT * FROM exam_results WHERE user_id = ANY($1) ORDER BY user_id, COALESCE(taken_on, substr(created_at,1,10)), created_at, seq',
      "SELECT user_id, rkey, due, created_at FROM reminder_sends WHERE user_id = ANY($1) AND status <> 'skipped' ORDER BY user_id, created_at"
    ]) rows.push(await q(sql));
    const [uRows, evRows, dlRows, lgRows, epRows, erRows, claims] = rows;
    const by = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(r.user_id)) m.set(r.user_id, []); m.get(r.user_id).push(r); } return m; };
    const U = new Map(uRows.map((x) => [x.id, row(x)])), EV = by(evRows), DL = by(dlRows), LG = by(lgRows), EP = by(epRows), ER = by(erRows), CL = by(claims);
    let checked = 0, early = 0; const earlyEx = [];
    for (const [uid, list] of CL) {
      const u = U.get(uid); if (!u) continue;
      const byT = new Map(); for (const x of list) { if (!byT.has(x.created_at)) byT.set(x.created_at, []); byT.get(x.created_at).push(x); }
      for (const [T, xs] of byT) {
        const upTo = (arr) => (arr || []).filter((x) => x.created_at <= T);
        const profile = u.profile.ledgerOn && jstYmdOf(Date.parse(T)) < u.profile.ledgerOn ? Object.assign({}, u.profile, { city: '', jumin: '', ledgerOn: '', insBy: '' }) : u.profile;
        const e = createEngine({ profile, done: u.done, plan: u.plan, auth: u.auth, events: upTo(EV.get(uid)).map(({ user_id, created_at, ...x }) => x), doneLog: (DL.get(uid) || []).filter((x) => x.nodeId !== '4-5').map(({ user_id, ...x }) => x), // 4-5 的完成日期不给：给了，标之前发过的就算不出来（标了以后的在下面 yearly 里核对）

          ledger: upTo(LG.get(uid)).map(lrow), examPlans: upTo(EP.get(uid)).map(eprow), examResults: upTo(ER.get(uid)).map(errow), now: nowMs });
        const ok = new Set(), okYear = new Set();
        for (const m of mailableOf(e)) { ok.add(m.rkey + '|' + m.due); okYear.add(m.rkey + '|' + m.due.slice(5)); }
        for (const x of xs) {
          checked++;
          if (!ok.has(x.rkey + '|' + x.due) && !(x.due < today && okYear.has(x.rkey + '|' + x.due.slice(5)))) { early++; if (earlyEx.length < 3) earlyEx.push({ user: uid, due: x.due, at: T }); }
        }
      }
    }
    rk = { sampledUsers: ids.length, itemsInWindow: want.length, matched: want.length - miss.length, matchPct: want.length ? +((want.length - miss.length) / want.length * 100).toFixed(2) : 100,
      wouldQueueNow: { mails: new Set(miss.map((m) => m[0])).size, items: miss.length, notExplainedByLastHour: unexplained }, todaysRunsSinceJst0000: { mails: Number(firstRun.mails), items: Number(firstRun.items) },
      claimsChecked: checked, claimsBeforeSourceRecorded: early, examples: earlyEx };
    // 每年的几件：年末调整、住民税只有 7 天前那一档；4-5 标了完成（只比到日子：标的那天之后）、点了“今年不用”以后，那一次没有再占档；“今年不用”只给开着提醒的人
    const Y = createEngine({}).YEARLY, { rkeyOf } = require('../src/scheduler'), key = (k) => rkeyOf('每年', Y[k].txt);
    const cyc = (x) => "(CASE WHEN substr(" + x + ", 6) <= '03-15' THEN 0 ELSE 1 END + substr(" + x + ', 1, 4)::int)';
    const jst = (x) => "to_char((" + x + "::timestamptz) AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD')";
    rk.yearly = {
      onceAtOtherStages: await num("SELECT COUNT(*) FROM reminder_sends WHERE rkey = ANY($1) AND stage <> 7", [[key('nencho'), key('jumin')]]),
      afterDone: await num('SELECT COUNT(*) FROM reminder_sends s JOIN done_log d ON d.user_id = s.user_id AND d.node_id = \'4-5\' WHERE s.rkey = ANY($1) AND ' + cyc('s.due') + ' = ' + cyc('d.done_on') + ' AND ' + jst('s.created_at') + ' > d.done_on', [[key('nencho'), key('kakutei')]]),
      afterMute: await num('SELECT COUNT(*) FROM reminder_sends s JOIN reminder_mutes m ON m.user_id = s.user_id AND m.due = s.due WHERE s.rkey = $1 AND s.created_at > m.created_at', [key('kakutei')]),
      mutesWithoutOptIn: await num('SELECT COUNT(*) FROM reminder_mutes m LEFT JOIN user_emails e ON e.user_id = m.user_id WHERE e.remind_opt_in_at IS NULL OR m.created_at < e.remind_opt_in_at'),
      mutes: await num('SELECT COUNT(*) FROM reminder_mutes')
    };
  } finally { await store.close(); }
  add('提醒记录的 rkey 和定时任务算的一样（挑的账号“现在”该占档的：0 到 7 天内到期的，和 2 月 16 日起的确定申告；有这一档记录的比例）；占了档的那一轮以前算得出这一条',
    rk.itemsInWindow > 0 && rk.matchPct >= 95 && rk.wouldQueueNow.notExplainedByLastHour === 0 && rk.claimsChecked > 0 && rk.claimsBeforeSourceRecorded === 0 &&
    !rk.yearly.onceAtOtherStages && !rk.yearly.afterDone && !rk.yearly.afterMute && !rk.yearly.mutesWithoutOptIn, rk);

  // 5. 重度用户
  const heavy = await one(`WITH e AS (SELECT user_id, COUNT(*) AS n FROM events GROUP BY 1), a AS (SELECT user_id, COUNT(*) AS n FROM audit WHERE user_id IS NOT NULL GROUP BY 1), l AS (SELECT user_id, COUNT(*) AS n FROM ledger_items GROUP BY 1)
    SELECT COUNT(*) FILTER (WHERE COALESCE(e.n, 0) >= 10) AS heavy, AVG(COALESCE(a.n, 0)) FILTER (WHERE COALESCE(e.n, 0) >= 10) AS ha, AVG(COALESCE(a.n, 0)) FILTER (WHERE COALESCE(e.n, 0) < 10) AS na,
      AVG(COALESCE(l.n, 0)) FILTER (WHERE COALESCE(e.n, 0) >= 10) AS hl, AVG(COALESCE(l.n, 0)) FILTER (WHERE COALESCE(e.n, 0) < 10) AS nl, AVG(COALESCE(e.n, 0)) FILTER (WHERE COALESCE(e.n, 0) >= 10) AS he, AVG(COALESCE(e.n, 0)) FILTER (WHERE COALESCE(e.n, 0) < 10) AS ne, MAX(e.n) AS maxe
    FROM users u LEFT JOIN e ON e.user_id = u.id LEFT JOIN a ON a.user_id = u.id LEFT JOIN l ON l.user_id = u.id`);
  const frac = Number(heavy.heavy) / users, ratio = (h, n) => (Number(n) ? +(Number(h) / Number(n)).toFixed(1) : null);
  add('重度用户（事件 10 条以上）约占 1%', frac >= 0.005 && frac <= 0.02, { heavyUsers: Number(heavy.heavy), fractionPct: +(frac * 100).toFixed(2), auditRatio: ratio(heavy.ha, heavy.na), ledgerRatio: ratio(heavy.hl, heavy.nl), eventsRatio: ratio(heavy.he, heavy.ne), maxEvents: Number(heavy.maxe) });

  // 6. 限流 key 的样子
  const rate = await one(`SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE bucket !~ '^[a-z0-9-]+(:[0-9a-f]{64}){1,2}$') AS bad_format, COUNT(*) FILTER (WHERE NOT split_part(bucket, ':', 1) = ANY($1)) AS bad_prefix,
      COUNT(*) FILTER (WHERE bucket ~ ':[0-9a-f]{64}:[0-9a-f]{64}$') AS two, COUNT(*) FILTER (WHERE at <= $2 OR at > $3) AS out_of_window, COUNT(*) FILTER (WHERE bucket >= 'chat-u:' AND bucket < 'chat-u;') AS chat_u
    FROM rate_events`, [SERVER_PREFIXES, nowMs - DAY, nowMs]);
  const chatAll = await num("SELECT COALESCE(SUM(n), 0) FROM rate_minutes WHERE bucket >= 'chat-all:' AND bucket < 'chat-all;'");
  const twoShare = Number(rate.n) ? Number(rate.two) / Number(rate.n) : 0;
  const prefixes = (await c.query("SELECT split_part(bucket, ':', 1) AS p, COUNT(*) AS n FROM rate_events GROUP BY 1 ORDER BY 2 DESC")).rows.map((r) => [r.p, Number(r.n)]);
  add('限流记录的 key 是 src/server.js 的样子（sha256），都在最近 24 小时', Number(rate.n) > 0 && !Number(rate.bad_format) && !Number(rate.bad_prefix) && !Number(rate.out_of_window) && chatAll === Number(rate.chat_u),
    { rows: Number(rate.n), badFormat: Number(rate.bad_format), badPrefix: Number(rate.bad_prefix), outOfWindow: Number(rate.out_of_window), twoHashPct: +(twoShare * 100).toFixed(1), chatAllInRateMinutes: chatAll, chatURows: Number(rate.chat_u), prefixes });

  // 7. 保存期限有事可做
  const cuts = retentionCuts(nowMs), expired = {};
  for (const [k, table, , , where] of RETENTION_TABLES) expired[k] = await num('SELECT COUNT(*) FROM ' + table + ' WHERE ' + where, [cuts[k]]);
  expired.chatRounds = await num('SELECT COUNT(*) FROM chat_history WHERE oldest_at < $1', [cuts.chatRounds]);
  expired.inquiries = await num('SELECT COUNT(*) FROM inquiries WHERE last_at < $1', [cuts.inquiries]);
  const spendDays = (await c.query('SELECT day, COUNT(*) AS n FROM ai_user_spend GROUP BY 1 ORDER BY 1')).rows.map((r) => [r.day, Number(r.n)]);
  add('保存期限有事可做：ai_user_spend 有过期的行（前天的）', expired.aiUserSpend > 0, { expired, aiUserSpendByDay: spendDays });

  // 8. 几张表之间的量对得上
  const P = new Map(prefixes);
  const p = (k) => P.get(k) || 0;
  const ch = Object.fromEntries((await c.query('SELECT purpose, COUNT(*) FILTER (WHERE created_at > $1) AS n, COUNT(*) FILTER (WHERE used_at > $1) AS used FROM email_challenges GROUP BY 1', [dayAgoIso])).rows.map((r) => [r.purpose, [Number(r.n), Number(r.used)]]));
  const [bindN, bindUsed] = ch.bind || [0, 0], [recN, recUsed] = ch.recover || [0, 0];
  const cnt = async (t) => num(`SELECT COUNT(*) FROM ${t} WHERE created_at > $1`, [dayAgoIso]);
  const acts = { inquiries: await cnt('inquiries'), signups: await cnt('users'), events: await cnt('events'), exam: (await cnt('exam_plans')) + (await cnt('exam_results')), drafts: await cnt('form_drafts') };
  const pairs = {
    'req-bind-ue = 绑邮箱的验证码': [p('req-bind-ue'), bindN], 'req-bind-em = 绑邮箱的验证码': [p('req-bind-em'), bindN], 'code-new-all = 绑邮箱的验证码': [p('code-new-all'), bindN],
    'req-u = 绑邮箱的验证码': [p('req-u'), bindN], 'req-recover-ie = 找回登录的验证码': [p('req-recover-ie'), recN], 'req-recover-em = 找回登录的验证码': [p('req-recover-em'), recN],
    'req-ip = 全部验证码': [p('req-ip'), bindN + recN], 'ver-u = 用过的绑邮箱验证码': [p('ver-u'), bindUsed], 'ver-ip = 用过的验证码': [p('ver-ip'), bindUsed + recUsed],
    'inq-u = 咨询': [p('inq-u'), acts.inquiries], 'inq-up = 咨询': [p('inq-up'), acts.inquiries], 'inq-ip = 咨询': [p('inq-ip'), acts.inquiries], 'signup-ip = 新建账号': [p('signup-ip'), acts.signups],
    'ev-u = 事件': [p('ev-u'), acts.events], 'exam-u = 考试计划和成绩': [p('exam-u'), acts.exam], 'form-new = 草稿': [p('form-new'), acts.drafts], 'chat-ip = chat-u': [p('chat-ip'), p('chat-u')]
  };
  const rateOff = Object.entries(pairs).filter(([, [a, b]]) => a !== b);
  // 最近一天来过（有留痕）的账号数，和前 7 天每天的中位数比
  const dau = (await c.query(`SELECT floor(($1 - extract(epoch FROM at::timestamptz) * 1000) / ${DAY})::int AS d, COUNT(DISTINCT user_id) AS n FROM audit WHERE user_id IS NOT NULL AND at > $2 GROUP BY 1 ORDER BY 1`,
    [nowMs, new Date(nowMs - 8 * DAY).toISOString()])).rows.reduce((m, r) => { m[r.d] = Number(r.n); return m; }, {});
  const days = Array.from({ length: 8 }, (_, d) => dau[d] || 0), med = days.slice(1).sort((a, b) => a - b)[3], dauRatio = med ? +(days[0] / med).toFixed(2) : null;
  // 每人每天的 AI 花费加起来和全站的用量（ai_user_spend 有的那几天）
  const ai = (await c.query(`SELECT s.day, s.chats AS uc, s.cost AS ucost, COALESCE(u.chats, 0) AS ac, COALESCE(u.cost, 0) AS acost FROM (SELECT day, SUM(chats) AS chats, SUM(cost_micro) AS cost FROM ai_user_spend GROUP BY 1) s
      LEFT JOIN (SELECT day, SUM(chats) AS chats, SUM(cost_micro) AS cost FROM ai_usage GROUP BY 1) u ON u.day = s.day ORDER BY 1`)).rows.map((r) => ({ day: r.day, userChats: Number(r.uc), siteChats: Number(r.ac), userCost: Number(r.ucost), siteCost: Number(r.acost) }));
  const aiOff = ai.filter((x) => x.userChats !== x.siteChats || x.userCost !== x.siteCost);
  // 全站今天、这个月记下的花费不到 src/aicost.js 默认的上限（用完了压测时问助手全是 429）
  const caps = require('../src/aicost').DEFAULTS;
  const monthStart = today.slice(0, 8) + '01';
  const spent = await one('SELECT COALESCE(SUM(cost_micro) FILTER (WHERE day = $1), 0) AS d, COALESCE(SUM(cost_micro) FILTER (WHERE day >= $2), 0) AS m FROM ai_usage', [today, monthStart]);
  const aiUsd = { today: +(Number(spent.d) / 1e6).toFixed(1), thisMonth: +(Number(spent.m) / 1e6).toFixed(1), dailyCap: caps.dailyUsd, monthlyCap: caps.monthlyUsd };
  add('几张表之间的量对得上：最近 24 小时的限流记录和动作一样多，最近一天来过的人数和前几天差不多，每人的 AI 花费合计等于全站用量',
    !rateOff.length && dauRatio != null && dauRatio >= 0.6 && dauRatio <= 1.5 && ai.length > 0 && !aiOff.length && aiUsd.today < aiUsd.dailyCap && aiUsd.thisMonth < aiUsd.monthlyCap,
    { rateVsActions: Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, v])), rateMismatch: rateOff.map(([k]) => k), activeUsersByDayBack: days, lastDayVsMedianOf7: dauRatio, aiSpendVsUsage: ai, aiUsd });

  return { now: nowIso, users, ok: checks.every((x) => x.ok), checks };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  o.url = process.env.DATABASE_URL;
  if (!o.url) throw new Error('要设 DATABASE_URL（gen-dataset 灌的库）');
  require('../src/store-pg').assertTls(o.url, process.env);
  const { quoteIdent, IDENT } = require('../src/pg/migrate');
  o.schema = process.env.PG_SCHEMA || 'public';
  if (!IDENT.test(o.schema)) throw new Error('PG_SCHEMA 只能是小写字母、数字和下划线');
  const c = new pg.Client({ connectionString: o.url, application_name: 'zairyu-navi-check' });
  await c.connect();
  try {
    await c.query('SET search_path TO ' + quoteIdent(o.schema));
    const r = await check(c, o);
    if (o.json) console.log(JSON.stringify(r));
    else {
      console.log('合成库核对：' + r.users + ' 个账号，现在按 ' + r.now);
      for (const x of r.checks) { const { name, ok, ...data } = x; console.log((ok ? '过  ' : '不过') + '  ' + name + '\n      ' + JSON.stringify(data)); }
    }
    if (!r.ok) process.exitCode = 1;
  } finally { await c.end(); }
}

module.exports = { check, parseArgs };
if (require.main === module) main().catch((e) => { console.error('合成库核对：' + (e && e.message ? e.message : e)); process.exit(1); });
