// 热点语句的清单：test/phase0.test.js 的索引测试（两种存储各看一遍 EXPLAIN，有没有整表扫描）和 tools/pg-scale.js explain（在合成的大库上
// EXPLAIN ANALYZE，看实际用时）用同一份。每项是 [PostgreSQL 的写法, SQLite 的写法, 参数]：
// - 两种写法是同一句（SQLite 按 rowid 排序、按批删的几句在 PG 换成 seq 和主键），必须一一对应；改 store 里的语句时两边一起改。
// - 参数是 tools/pg-scale.js 里 sample 的键名（在大库上取一个真实的账号、咨询、截止时间…），只给 PG 的 EXPLAIN ANALYZE 用。
const { rateHashWhere, RETENTION_TABLES, RETENTION_PICKS, PRIO, PRIO_LAST, pickSql, pickAnySql, staleSql, dueSql } = require('../src/store-common');
const { retentionSql: PG_RET } = require('../src/store/pg/maintenance');
const { retentionSql: SQLITE_RET } = require('../src/store/sqlite/maintenance');

// 保存期限（applyRetention）每批的语句，用 store 自己拼语句的函数（两边的 retentionSql）拼出来，和实际发出去的一字不差：
// 每张表第一批（从头）和后面的批（接着上一批最后一行往后）两种。2026-12-11 以前每批是 DELETE … IN (SELECT … LIMIT 500)、不排序，
// PG 上后面的批要从头跨过前面刚删的行（docs/loadtest-2026-12.md 第 4 节）。参数：截止（cut…）、上一批最后一行（last…，tools/pg-scale.js 在库里取第 500 行）、batch
const retentionHot = () => {
  const out = [];
  const lastArgs = (k, cols) => cols.map((c) => 'last.' + k + '.' + c);
  for (const [k, table, cols, pk, where] of RETENTION_TABLES) {
    for (const more of [false, true]) out.push([PG_RET.del(table, cols, pk, where, more), SQLITE_RET.del(table, cols, where, more), ['cut.' + k].concat(more ? lastArgs(k, cols) : [], ['batch'])]);
  }
  for (const [k, sql, cols] of RETENTION_PICKS) {
    for (const more of [false, true]) out.push([PG_RET.pick(sql, cols, more), SQLITE_RET.pick(sql, cols, more), ['cut.' + k].concat(more ? lastArgs(k, cols) : [], ['batch'])]);
  }
  return out;
};

const HOT = [
  // 删除账号（deleteUser）
  ['SELECT id FROM inquiries WHERE user_id=$1 ORDER BY seq', 'SELECT id FROM inquiries WHERE user_id=?', ['user']],
  ['DELETE FROM replies WHERE inquiry_id=$1', 'DELETE FROM replies WHERE inquiry_id=?', ['inquiry']],
  ['DELETE FROM form_reviews WHERE inquiry_id=$1', 'DELETE FROM form_reviews WHERE inquiry_id=?', ['inquiry']],
  ["UPDATE audit SET detail=NULL WHERE action IN ('inquiry.reply','form.review.save','form.review.confirm','form.review.unconfirm') AND detail=$1",
    "UPDATE audit SET detail=NULL WHERE action IN ('inquiry.reply','form.review.save','form.review.confirm','form.review.unconfirm') AND detail=?", ['inquiryDetail']],
  ['UPDATE audit SET user_id=NULL, detail=NULL WHERE user_id=$1', 'UPDATE audit SET user_id=NULL, detail=NULL WHERE user_id=?', ['user']],
  ['DELETE FROM form_drafts WHERE user_id=$1', 'DELETE FROM form_drafts WHERE user_id=?', ['user']],
  ['DELETE FROM form_pending WHERE user_id=$1', 'DELETE FROM form_pending WHERE user_id=?', ['user']],
  ['DELETE FROM inquiries WHERE user_id=$1', 'DELETE FROM inquiries WHERE user_id=?', ['user']],
  ['DELETE FROM events WHERE user_id=$1', 'DELETE FROM events WHERE user_id=?', ['user']],
  ['DELETE FROM done_log WHERE user_id=$1', 'DELETE FROM done_log WHERE user_id=?', ['user']],
  ['DELETE FROM ledger_items WHERE user_id=$1', 'DELETE FROM ledger_items WHERE user_id=?', ['user']],
  ['DELETE FROM exam_plans WHERE user_id=$1', 'DELETE FROM exam_plans WHERE user_id=?', ['user']],
  ['DELETE FROM exam_results WHERE user_id=$1', 'DELETE FROM exam_results WHERE user_id=?', ['user']],
  ['DELETE FROM chat_history WHERE user_id=$1', 'DELETE FROM chat_history WHERE user_id=?', ['user']],
  ['DELETE FROM ai_user_spend WHERE user_id=$1', 'DELETE FROM ai_user_spend WHERE user_id=?', ['user']],
  ['DELETE FROM sessions WHERE user_id=$1', 'DELETE FROM sessions WHERE user_id=?', ['user']],
  ['DELETE FROM email_challenges WHERE user_id=$1', 'DELETE FROM email_challenges WHERE user_id=?', ['user']],
  ['DELETE FROM email_challenges WHERE email=$1', 'DELETE FROM email_challenges WHERE email=?', ['email']],
  ['DELETE FROM outbox WHERE user_id=$1', 'DELETE FROM outbox WHERE user_id=?', ['user']],
  ['DELETE FROM outbox WHERE to_addr=$1', 'DELETE FROM outbox WHERE to_addr=?', ['email']],
  ['DELETE FROM user_emails WHERE user_id=$1', 'DELETE FROM user_emails WHERE user_id=?', ['user']],
  ['DELETE FROM reminder_sends WHERE user_id=$1', 'DELETE FROM reminder_sends WHERE user_id=?', ['user']],
  ['DELETE FROM reminder_mutes WHERE user_id=$1', 'DELETE FROM reminder_mutes WHERE user_id=?', ['user']],
  ['DELETE FROM users WHERE id=$1', 'DELETE FROM users WHERE id=?', ['user']],
  // 日常读写
  ['SELECT id, type, date, note, done_on AS "doneOn" FROM events WHERE user_id=$1 ORDER BY date, seq', 'SELECT id, type, date, note, done_on AS doneOn FROM events WHERE user_id=? ORDER BY date', ['user']],
  ['SELECT text, created_at AS "createdAt" FROM replies WHERE inquiry_id=$1 ORDER BY created_at, seq', 'SELECT text, created_at AS createdAt FROM replies WHERE inquiry_id=? ORDER BY created_at', ['inquiry']],
  ['SELECT COUNT(*) AS n FROM inquiries WHERE provider_id=$1 AND created_at>=$2 AND created_at<=$3', 'SELECT COUNT(*) AS n FROM inquiries WHERE provider_id=? AND created_at>=? AND created_at<=?', ['provider', 'monthAgo', 'nowIso']],
  ['SELECT id FROM email_challenges WHERE code_hash=$1 AND purpose=$2 AND user_id=$3 AND email=$4 AND used_at IS NULL AND expires_at>$5',
    'SELECT id FROM email_challenges WHERE code_hash=? AND purpose=? AND user_id=? AND email=? AND used_at IS NULL AND expires_at>?', ['codeHash', 'purpose', 'user', 'email', 'nowIso']],
  ["SELECT id FROM outbox WHERE user_id=$1 AND kind='reminder' AND status NOT IN ('sent','failed','dropped') ORDER BY seq", "SELECT id FROM outbox WHERE user_id=? AND kind='reminder' AND status NOT IN ('sent','failed','dropped')", ['user']],
  // 发件箱：占一封时每一档各取第一行（最急的和最后的两档；整句在下面 JOBS 里）、清掉过期的验证码和占位行
  ...[PRIO.urgent, PRIO_LAST].map((p) => [pickSql(p, '$1', 'seq', ' FOR UPDATE SKIP LOCKED'), pickSql(p, '?', 'rowid'), ['nowIso']]),
  ["UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error='验证码已过期' WHERE " + staleSql('$1') + " AND kind='code'",
    "UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error='验证码已过期' WHERE " + staleSql('?') + " AND kind='code'", ['tenMinAgoIso']],
  ['SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_events WHERE bucket=$1 AND at>$2', 'SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_events WHERE bucket=? AND at>?', ['bucket', 'hourAgoMs']],
  // 限流：全站一个桶（助手每 24 小时最多 CHAT_DAILY_MAX 句，src/server.js 的 chat-all），每问一句在全站一把 advisory lock 里数一次。
  // 2026-12-10 起按分钟累计（rate_minutes，主键 (bucket, minute)）：24 小时的窗口最多 1,441 行；原来是上面那句数 rate_events 的每一行（docs/loadtest-2026-12.md 第 4 节）
  ['SELECT COALESCE(SUM(n),0) AS n, MIN(minute) AS first FROM rate_minutes WHERE bucket=$1 AND minute>=$2', 'SELECT COALESCE(SUM(n),0) AS n, MIN(minute) AS first FROM rate_minutes WHERE bucket=? AND minute>=?', ['chatAllBucket', 'dayAgoMinute']],
  // “我今年不用申告”（setReminderMute）：读这个人的；点的时候找还排着的、有这一条的邮件（账本的主键前三列，再按编号找发件箱）
  ['SELECT topic, due FROM reminder_mutes WHERE user_id=$1 ORDER BY due, topic', 'SELECT topic, due FROM reminder_mutes WHERE user_id=? ORDER BY due, topic', ['user']],
  ["SELECT id, next_try_at FROM outbox WHERE id IN (SELECT outbox_id FROM reminder_sends WHERE user_id=$1 AND rkey=$2 AND due=$3 AND status='queued') AND status NOT IN ('sent','failed','dropped') ORDER BY seq FOR UPDATE",
    "SELECT o.id, o.next_try_at FROM outbox o WHERE o.status='queued' AND o.id IN (SELECT outbox_id FROM reminder_sends WHERE user_id=? AND rkey=? AND due=? AND status='queued')", ['user', 'rkey', 'due']],
  ['SELECT * FROM exam_plans WHERE user_id=$1 ORDER BY created_at, id', 'SELECT * FROM exam_plans WHERE user_id=? ORDER BY created_at, id', ['user']],
  ['SELECT * FROM exam_results WHERE user_id=$1', 'SELECT * FROM exam_results WHERE user_id=?', ['user']],
  ['SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day>=$1 AND day<=$2', 'SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day>=? AND day<=?', ['monthAgoDay', 'today']],
  ['SELECT cost_micro AS n FROM ai_user_spend WHERE user_id=$1 AND day=$2', 'SELECT cost_micro AS n FROM ai_user_spend WHERE user_id=? AND day=?', ['user', 'today']],
  // 定期清理（purgeExpired）
  ['DELETE FROM email_challenges WHERE expires_at<$1', 'DELETE FROM email_challenges WHERE expires_at<?', ['dayAgoIso']],
  ['DELETE FROM rate_events WHERE at<$1', 'DELETE FROM rate_events WHERE at<?', ['dayAgoMs']],
  ["UPDATE outbox SET body='' WHERE kind='code' AND status<>'queued' AND body<>'' AND created_at<$1", "UPDATE outbox SET body='' WHERE kind='code' AND status<>'queued' AND body<>'' AND created_at<?", ['hourAgoIso']],
  ["UPDATE outbox SET body='', to_addr='', headers=NULL WHERE status<>'queued' AND to_addr<>'' AND created_at<$1", "UPDATE outbox SET body='', to_addr='', headers=NULL WHERE status<>'queued' AND to_addr<>'' AND created_at<?", ['monthAgo']],
  ['DELETE FROM form_pending WHERE created_at<$1', 'DELETE FROM form_pending WHERE created_at<?', ['dayAgoIso']],
  ["DELETE FROM provider_applications WHERE status IN ('rejected','withdrawn') AND updated_at<$1", "DELETE FROM provider_applications WHERE status IN ('rejected','withdrawn') AND updated_at<?", ['days90AgoIso']],
  ['DELETE FROM kb_gaps WHERE day<$1', 'DELETE FROM kb_gaps WHERE day<?', ['kbKeepFrom']],
  // 保存期限（applyRetention）：一批的语句由 store 的 retentionSql 拼（下面 retentionHot），这里不另写一遍。
  ...retentionHot(),
  ['DELETE FROM inquiries WHERE id=$1', 'DELETE FROM inquiries WHERE id=?', ['inquiry']],
  // 删号、换邮箱时清这个人的限流记录（store 的 dropRate，2026-12-11 起）：key 里第一个或第二个哈希等于这个值的哈希，走两个表达式索引
  // （原来是 bucket LIKE '%:哈希%' 整表扫，旧的写法留在下面 JOBS 里对比）。式子从 src/store-common.js 的 rateHashExprs 取，和建索引的一模一样
  ['DELETE FROM rate_events WHERE ' + rateHashWhere('strpos', '$1'), 'DELETE FROM rate_events WHERE ' + rateHashWhere('instr', '?1'), ['rateHash']],
  ['DELETE FROM rate_minutes WHERE ' + rateHashWhere('strpos', '$1'), 'DELETE FROM rate_minutes WHERE ' + rateHashWhere('instr', '?1'), ['rateHash']],
  // 展示费（billing.runOnce 每小时一轮，对每家服务商）：按服务商取账单（listInvoices 只给服务商、加上状态；providerListing）。2026-12-11 起走 invoices_provider
  ['SELECT * FROM invoices WHERE provider_id=$1 ORDER BY period DESC, issued_at DESC, seq', 'SELECT * FROM invoices WHERE provider_id=? ORDER BY period DESC, issued_at DESC', ['billingProvider']],
  ['SELECT * FROM invoices WHERE status=$1 AND provider_id=$2 ORDER BY period DESC, issued_at DESC, seq', 'SELECT * FROM invoices WHERE status=? AND provider_id=? ORDER BY period DESC, issued_at DESC', ['issued', 'billingProvider']],
  ["SELECT period_start, period_end, due_date, status, method FROM invoices WHERE provider_id=$1 AND status IN ('paid','issued') ORDER BY period_start, seq",
    "SELECT period_start, period_end, due_date, status, method FROM invoices WHERE provider_id=? AND status IN ('paid','issued') ORDER BY period_start", ['billingProvider']]
];

// 定时任务里的另外几句（只在 tools/pg-scale.js explain 里看；不在上面的索引测试里：有的本来就是按小表扫，有的要整表看）
const JOBS = [
  // 提醒：2026-12 以前 scheduler.runOnce 一次取出开着提醒的全部账号（store.remindableUsers，现在只有测试用），再逐个账号读 6 次库
  ['提醒（旧）：一次取开着提醒的全部账号', 'SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL ORDER BY seq', []],
  // 现在：按账号编号一页 500 个（store.remindablePage），一页的数据每张表一条语句（store.reminderStates）
  ['提醒：取一页账号', 'SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL AND user_id>$1 ORDER BY user_id LIMIT $2', ['pageAfter', 'batch']],
  ['提醒：一页的账号', 'SELECT * FROM users WHERE id = ANY($1::text[])', ['pageIds']],
  ['提醒：一页的事件', 'SELECT user_id, id, type, date, note, done_on AS "doneOn" FROM events WHERE user_id = ANY($1::text[]) ORDER BY user_id, date, seq', ['pageIds']],
  ['提醒：一页的完成日期', 'SELECT user_id, node_id AS "nodeId", done_on AS "doneOn", due_on AS "dueOn" FROM done_log WHERE user_id = ANY($1::text[]) ORDER BY user_id, node_id', ['pageIds']],
  ['提醒：一页的缴费记录', 'SELECT * FROM ledger_items WHERE user_id = ANY($1::text[]) ORDER BY user_id, kind, period', ['pageIds']],
  ['提醒：一页的考试计划', 'SELECT * FROM exam_plans WHERE user_id = ANY($1::text[]) ORDER BY user_id, created_at, id', ['pageIds']],
  ['提醒：一页的考试成绩', 'SELECT * FROM exam_results WHERE user_id = ANY($1::text[]) ORDER BY user_id, COALESCE(taken_on, substr(created_at,1,10)), created_at, seq', ['pageIds']],
  ['提醒：一页的“今年不用”', 'SELECT user_id, topic, due FROM reminder_mutes WHERE user_id = ANY($1::text[]) ORDER BY user_id, due, topic', ['pageIds']],
  ['提醒：一页已经占过的档', 'SELECT user_id, rkey, due, stage, status FROM reminder_sends WHERE user_id = ANY($1::text[]) AND due>=$2 ORDER BY user_id, rkey, due, stage', ['pageIds', 'today']],
  // 新咨询通知（notifier.runOnce → store.dueNotices）
  ['通知：到时间的新咨询通知', "SELECT n.provider_id AS \"providerId\", n.pending_since AS \"pendingSince\" FROM provider_notices n WHERE n.pending_since IS NOT NULL AND n.pending_since<=$1 AND (n.last_sent_at IS NULL OR n.last_sent_at<=$2) AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.id=n.outbox_id AND o.status NOT IN ('sent','failed','dropped')) ORDER BY n.seq", ['fiveMinAgoIso', 'hourAgoIso']],
  // 展示费（billing.runOnce）
  ['展示费：要收费的服务商', "SELECT p.id, p.category FROM providers p JOIN provider_meta m ON m.provider_id=p.id WHERE p.active=1 AND (m.source='legacy' OR (m.source='apply' AND m.claimed_at IS NOT NULL)) ORDER BY p.created_at, p.seq", []],
  ['展示费：已开出的账单', "SELECT * FROM invoices WHERE status=$1 ORDER BY period DESC, issued_at DESC, seq", ['issued']],
  // 发件箱（deliverOutbox → store.claimNext）：整句
  ['发件箱：占一封', 'UPDATE outbox SET next_try_at=$2 WHERE id=' + pickAnySql(null, '$1', 'seq', ' FOR UPDATE SKIP LOCKED') + ' RETURNING id, (SELECT w.next_try_at FROM outbox w WHERE w.id=outbox.id) AS was', ['nowIso', 'tenMinLaterIso']],
  ['发件箱：有没有过期的验证码和占位行', 'SELECT id FROM outbox WHERE ' + staleSql('$1') + ' ORDER BY created_at LIMIT 1', ['tenMinAgoIso']],
  ['发件箱：今天、明天到期的提醒还排着几封（一轮没发完时算来不来得及）', 'SELECT COUNT(*) AS n FROM outbox WHERE ' + dueSql, []],
  ['发件箱：过期的验证码和占位行不再发', 'WITH p AS (DELETE FROM outbox WHERE ' + staleSql('$1') + " AND kind='pad') UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error='验证码已过期' WHERE " + staleSql('$1') + " AND kind='code'", ['tenMinAgoIso']],
  // 删号、换邮箱时清限流记录：2026-12-11 以前的写法（整表扫；现在的在上面 HOT 里），留着对比
  ['删号、换邮箱：清这个人的限流记录（旧）', "DELETE FROM rate_events WHERE bucket LIKE '%:' || $1 || '%'", ['rateHash']],
  // 每个请求都有的几句
  ['每个请求：读账号', 'SELECT * FROM users WHERE id=$1', ['user']],
  ['每个请求：核对令牌', 'SELECT token_hash FROM users WHERE id=$1', ['user']],
  ['读：缴费记录', 'SELECT * FROM ledger_items WHERE user_id=$1 ORDER BY kind, period', ['user']],
  ['读：完成日期', 'SELECT node_id AS "nodeId", done_on AS "doneOn", due_on AS "dueOn" FROM done_log WHERE user_id=$1 ORDER BY node_id', ['user']],
  ['读：提醒发送记录', 'SELECT rkey, due, stage, status, outbox_id AS "outboxId" FROM reminder_sends WHERE user_id=$1 ORDER BY due, stage DESC, rkey', ['user']],
  ['助手：全站正在答的预留', 'SELECT COALESCE(SUM(reserve_micro),0) AS n FROM chat_leases WHERE expires_at>$1', ['nowMs']],
  // 限流：全站助手句数（chat-all）按分钟累计以后（数的那一句在上面 HOT 里）：记一次是这一分钟那一行加 1；定期清理按 minute 删
  // （rate_minutes 只有按分钟累计的几个 key，每个最多 1,441 行，不另建 minute 的索引，按小表扫）
  ['限流：全站助手句数（chat-all）记一次', 'INSERT INTO rate_minutes (bucket, minute, n) VALUES ($1,$2,1) ON CONFLICT (bucket, minute) DO UPDATE SET n=rate_minutes.n+1', ['chatAllBucket', 'nowMinute']],
  ['定期清理：按分钟累计的限流', 'DELETE FROM rate_minutes WHERE minute<$1', ['dayAgoMinute']]
];

module.exports = { HOT, JOBS };
