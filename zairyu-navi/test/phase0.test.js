// 第 0 阶段的加固（docs/tech-stack-options.md 第四节“0. 马上”）：补的索引和旧库迁移、热点语句走索引（EXPLAIN QUERY PLAN）、
// 定期清理不在网页请求里做、定时任务可以挪到单独的进程（JOBS_IN_WEB）、按金额的 AI 上限和按天的用量、提示缓存的断点、保存期限的分批删除。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { createStore, RETENTION, monthsBefore, EMPTY_PROFILE } = require('../src/store');
const { createApp } = require('../src/server');
const aicost = require('../src/aicost');
const { jobsConfig } = require('../src/jobs');
const assistant = require('../src/assistant');
const createEngine = require('../src/engine');

const DAY = 864e5;
const tmpDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zn-p0-')), 'z.db');
const NEW_INDEXES = ['events_user', 'audit_user', 'audit_action', 'audit_at', 'outbox_user', 'outbox_to', 'outbox_created', 'rate_at', 'inquiries_user', 'inquiries_provider', 'replies_inquiry',
  'challenges_user', 'challenges_email', 'challenges_code', 'challenges_expires', 'form_pending_user', 'form_pending_created', 'reminder_due', 'papp_status', 'chat_updated', 'chat_oldest', 'ai_user_spend_day'];

test('索引：旧库（没有新索引、chat_history 没有新列）打开时补上；就绪检查通过；旧的对话行按最后保存的时间记', async (t) => {
  if (require('./db-helper').onPg()) { t.skip('只适用于 SQLite：旧的库文件打开时补表、补列；PostgreSQL 没有旧库，表结构按编号迁移（test/store-pg.test.js 的迁移几条）'); return; }
  const file = tmpDb();
  let s = createStore(file);
  const u = await s.createUser('v');
  await s.saveChat(u.id, [{ role: 'user', content: '旧的一句' }, { role: 'assistant', content: [{ type: 'text', text: '【A】好' }] }]);
  await s.close();
  // 做成“这次改动之前的库”：去掉新索引和新列
  const db = new DatabaseSync(file);
  for (const n of NEW_INDEXES) db.exec('DROP INDEX IF EXISTS ' + n);
  db.exec('ALTER TABLE chat_history DROP COLUMN round_times'); db.exec('ALTER TABLE chat_history DROP COLUMN oldest_at');
  db.exec('DROP TABLE ai_usage'); db.exec('DROP TABLE ai_user_spend');
  const before = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name));
  assert.ok(NEW_INDEXES.every((n) => !before.has(n)));
  db.close();
  s = createStore(file);
  try {
    assert.deepEqual(await s.readiness(), { ok: true, failed: [] });
    const names = s.schemaNames();
    for (const n of NEW_INDEXES) assert.ok(names.includes(n), '建表语句里有 ' + n);
    const db2 = new DatabaseSync(file);
    const have = new Set(db2.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name));
    for (const n of NEW_INDEXES) assert.ok(have.has(n), '旧库补上了 ' + n);
    const row = db2.prepare('SELECT oldest_at, updated_at FROM chat_history').get();
    assert.equal(row.oldest_at, row.updated_at);
    db2.close();
    assert.equal((await s.getChat(u.id)).length, 2, '旧的对话照常读');
  } finally { await s.close(); }
});

// PostgreSQL 上同一批语句（src/store-pg.js 里实际用的写法：$1 占位；SQLite 按 rowid 排序、按批删的几句换成 seq 和主键）
const HOT_PG = [
  // 删除账号（deleteUser）
  'SELECT id FROM inquiries WHERE user_id=$1 ORDER BY seq',
  'DELETE FROM replies WHERE inquiry_id=$1',
  'DELETE FROM form_reviews WHERE inquiry_id=$1',
  "UPDATE audit SET detail=NULL WHERE action IN ('inquiry.reply','form.review.save','form.review.confirm','form.review.unconfirm') AND detail=$1",
  'UPDATE audit SET user_id=NULL, detail=NULL WHERE user_id=$1',
  'DELETE FROM form_drafts WHERE user_id=$1', 'DELETE FROM form_pending WHERE user_id=$1', 'DELETE FROM inquiries WHERE user_id=$1', 'DELETE FROM events WHERE user_id=$1',
  'DELETE FROM done_log WHERE user_id=$1', 'DELETE FROM ledger_items WHERE user_id=$1', 'DELETE FROM exam_plans WHERE user_id=$1', 'DELETE FROM exam_results WHERE user_id=$1',
  'DELETE FROM chat_history WHERE user_id=$1', 'DELETE FROM ai_user_spend WHERE user_id=$1', 'DELETE FROM sessions WHERE user_id=$1',
  'DELETE FROM email_challenges WHERE user_id=$1', 'DELETE FROM email_challenges WHERE email=$1', 'DELETE FROM outbox WHERE user_id=$1', 'DELETE FROM outbox WHERE to_addr=$1',
  'DELETE FROM user_emails WHERE user_id=$1', 'DELETE FROM reminder_sends WHERE user_id=$1', 'DELETE FROM users WHERE id=$1',
  // 日常读写
  'SELECT id, type, date, note, done_on AS "doneOn" FROM events WHERE user_id=$1 ORDER BY date, seq',
  'SELECT text, created_at AS "createdAt" FROM replies WHERE inquiry_id=$1 ORDER BY created_at, seq',
  'SELECT COUNT(*) AS n FROM inquiries WHERE provider_id=$1 AND created_at>=$2 AND created_at<=$3',
  'SELECT id FROM email_challenges WHERE code_hash=$1 AND purpose=$2 AND user_id=$3 AND email=$4 AND used_at IS NULL AND expires_at>$5',
  "SELECT id FROM outbox WHERE user_id=$1 AND kind='reminder' AND status='queued' ORDER BY seq",
  "SELECT id FROM outbox WHERE status='queued' AND next_try_at<=$1 ORDER BY next_try_at, created_at, seq LIMIT 1 FOR UPDATE SKIP LOCKED",
  'SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_events WHERE bucket=$1 AND at>$2',
  'SELECT * FROM exam_plans WHERE user_id=$1 ORDER BY created_at, id', 'SELECT * FROM exam_results WHERE user_id=$1',
  'SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day>=$1 AND day<=$2', 'SELECT cost_micro AS n FROM ai_user_spend WHERE user_id=$1 AND day=$2',
  // 定期清理（purgeExpired）
  'DELETE FROM email_challenges WHERE expires_at<$1', 'DELETE FROM rate_events WHERE at<$1',
  "UPDATE outbox SET body='' WHERE kind='code' AND status<>'queued' AND body<>'' AND created_at<$1",
  "UPDATE outbox SET body='', to_addr='', headers=NULL WHERE status<>'queued' AND to_addr<>'' AND created_at<$1",
  'DELETE FROM form_pending WHERE created_at<$1',
  "DELETE FROM provider_applications WHERE status IN ('rejected','withdrawn') AND updated_at<$1",
  'DELETE FROM kb_gaps WHERE day<$1',
  // 保存期限（applyRetention）
  'DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at<$1 LIMIT $2)',
  "DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE created_at<$1 AND status<>'queued' LIMIT $2)",
  'DELETE FROM reminder_sends WHERE (user_id, rkey, due, stage) IN (SELECT user_id, rkey, due, stage FROM reminder_sends WHERE due<$1 LIMIT $2)',
  'DELETE FROM chat_history WHERE user_id IN (SELECT user_id FROM chat_history WHERE updated_at<$1 LIMIT $2)',
  'SELECT user_id, messages, round_times FROM chat_history WHERE oldest_at<$1 LIMIT $2 FOR UPDATE SKIP LOCKED',
  'DELETE FROM ai_user_spend WHERE (user_id, day) IN (SELECT user_id, day FROM ai_user_spend WHERE day<$1 LIMIT $2)',
  'DELETE FROM ai_usage WHERE (day, model) IN (SELECT day, model FROM ai_usage WHERE day<$1 LIMIT $2)',
  'SELECT id FROM inquiries WHERE last_at<$1 LIMIT $2 FOR UPDATE SKIP LOCKED', 'DELETE FROM inquiries WHERE id=$1'
];

test('索引：删除账号、定期清理、保存期限、按账号和服务商查的热点语句都走索引（EXPLAIN QUERY PLAN 没有整表扫描）', async () => {
  const file = tmpDb();
  if (require('./db-helper').onPg()) {
    // PostgreSQL：同一批语句（store-pg 的写法），EXPLAIN (GENERIC_PLAN) 看参数未定时的计划。空表上规划器本来就会选整表扫描，
    // 所以先 enable_seqscan=off：有能用的索引就一定走索引，计划里还出现 Seq Scan 就是没有能用的索引
    const { openRaw } = require('./db-helper');
    const st = createStore(file); await st.readiness(); await st.close();
    const db = await openRaw(file);
    try {
      await db.exec('SET enable_seqscan = off');
      for (const sql of HOT_PG) {
        const plan = (await db.client.query('EXPLAIN (GENERIC_PLAN, FORMAT JSON) ' + sql)).rows[0]['QUERY PLAN'][0].Plan;
        const nodes = [];
        (function walk(n) { nodes.push(n['Node Type'] + (n['Relation Name'] ? ' ' + n['Relation Name'] : '') + (n['Index Name'] ? ' ' + n['Index Name'] : '')); for (const c of n.Plans || []) walk(c); })(plan);
        assert.ok(!nodes.some((d) => /^Seq Scan/.test(d)), '整表扫描：' + sql + ' → ' + nodes.join(' | '));
        assert.ok(nodes.some((d) => /^(Index Scan|Index Only Scan|Bitmap Index Scan)/.test(d)), '没走索引：' + sql + ' → ' + nodes.join(' | '));
      }
    } finally { await db.close(); }
    return;
  }
  createStore(file).close();
  const db = new DatabaseSync(file);
  const HOT = [
    // 删除账号（deleteUser）
    'SELECT id FROM inquiries WHERE user_id=?',
    'DELETE FROM replies WHERE inquiry_id=?',
    'DELETE FROM form_reviews WHERE inquiry_id=?',
    "UPDATE audit SET detail=NULL WHERE action IN ('inquiry.reply','form.review.save','form.review.confirm','form.review.unconfirm') AND detail=?",
    'UPDATE audit SET user_id=NULL, detail=NULL WHERE user_id=?',
    'DELETE FROM form_drafts WHERE user_id=?', 'DELETE FROM form_pending WHERE user_id=?', 'DELETE FROM inquiries WHERE user_id=?', 'DELETE FROM events WHERE user_id=?',
    'DELETE FROM done_log WHERE user_id=?', 'DELETE FROM ledger_items WHERE user_id=?', 'DELETE FROM exam_plans WHERE user_id=?', 'DELETE FROM exam_results WHERE user_id=?',
    'DELETE FROM chat_history WHERE user_id=?', 'DELETE FROM ai_user_spend WHERE user_id=?', 'DELETE FROM sessions WHERE user_id=?',
    'DELETE FROM email_challenges WHERE user_id=?', 'DELETE FROM email_challenges WHERE email=?', 'DELETE FROM outbox WHERE user_id=?', 'DELETE FROM outbox WHERE to_addr=?',
    'DELETE FROM user_emails WHERE user_id=?', 'DELETE FROM reminder_sends WHERE user_id=?', 'DELETE FROM users WHERE id=?',
    // 日常读写
    'SELECT id, type, date, note, done_on AS doneOn FROM events WHERE user_id=? ORDER BY date',
    'SELECT text, created_at AS createdAt FROM replies WHERE inquiry_id=? ORDER BY created_at',
    'SELECT COUNT(*) AS n FROM inquiries WHERE provider_id=? AND created_at>=? AND created_at<=?',
    'SELECT id FROM email_challenges WHERE code_hash=? AND purpose=? AND user_id=? AND email=? AND used_at IS NULL AND expires_at>?',
    "SELECT id FROM outbox WHERE user_id=? AND kind='reminder' AND status='queued'",
    "SELECT id, user_id FROM outbox WHERE status='queued' AND next_try_at<=? ORDER BY next_try_at, created_at, rowid LIMIT 1",
    'SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_events WHERE bucket=? AND at>?',
    'SELECT * FROM exam_plans WHERE user_id=? ORDER BY created_at, id', 'SELECT * FROM exam_results WHERE user_id=?',
    'SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day>=? AND day<=?', 'SELECT cost_micro AS n FROM ai_user_spend WHERE user_id=? AND day=?',
    // 定期清理（purgeExpired）
    'DELETE FROM email_challenges WHERE expires_at<?', 'DELETE FROM rate_events WHERE at<?',
    "UPDATE outbox SET body='' WHERE kind='code' AND status<>'queued' AND body<>'' AND created_at<?",
    "UPDATE outbox SET body='', to_addr='', headers=NULL WHERE status<>'queued' AND to_addr<>'' AND created_at<?",
    'DELETE FROM form_pending WHERE created_at<?',
    "DELETE FROM provider_applications WHERE status IN ('rejected','withdrawn') AND updated_at<?",
    'DELETE FROM kb_gaps WHERE day<?',
    // 保存期限（applyRetention）
    'DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at<? LIMIT ?)',
    "DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE created_at<? AND status<>'queued' LIMIT ?)",
    'DELETE FROM reminder_sends WHERE rowid IN (SELECT rowid FROM reminder_sends WHERE due<? LIMIT ?)',
    'DELETE FROM chat_history WHERE user_id IN (SELECT user_id FROM chat_history WHERE updated_at<? LIMIT ?)',
    'SELECT user_id, messages, round_times FROM chat_history WHERE oldest_at<? LIMIT ?',
    'DELETE FROM ai_user_spend WHERE rowid IN (SELECT rowid FROM ai_user_spend WHERE day<? LIMIT ?)',
    'DELETE FROM ai_usage WHERE rowid IN (SELECT rowid FROM ai_usage WHERE day<? LIMIT ?)',
    'SELECT id FROM inquiries WHERE last_at<? LIMIT ?', 'DELETE FROM inquiries WHERE id=?'
  ];
  assert.equal(HOT.length, HOT_PG.length, '两边是同一批语句');
  try {
    for (const sql of HOT) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail);
      assert.ok(plan.length, sql);
      for (const d of plan) assert.ok(!/^SCAN \w+$/.test(d) && !/^SCAN \w+ USING COVERING INDEX/.test(d), '整表扫描：' + sql + ' → ' + plan.join(' | '));
      assert.ok(plan.some((d) => /^SEARCH /.test(d)), '没走索引：' + sql + ' → ' + plan.join(' | '));
    }
  } finally { db.close(); }
});

test('定期清理不在网页请求里：找回账号的请求不再顺手清理，maintain()（定时任务）才清理', async () => {
  let t = Date.parse('2026-12-01T00:00:00Z');
  const app = createApp({ clock: () => t });
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  try {
    await app.store.createChallenge({ purpose: 'recover', userId: null, email: 'old@example.com', code: '123456' }, 10 * 60 * 1000);
    t += 2 * DAY;
    await fetch(base + '/api/auth/recover', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'other@example.com' }) });
    assert.equal((await app.store.emailFootprint('', 'old@example.com')).challenges, 1, '请求里不清理');
    const r = await app.maintain();
    assert.equal((await app.store.emailFootprint('', 'old@example.com')).challenges, 0, '定时任务清理掉过期 24 小时以上的验证码');
    assert.equal(typeof r.retention.audit, 'number');
  } finally { app.server.close(); await app.store.close(); }
});

test('定时任务的进程：JOBS_IN_WEB 只收 1 或 0；为 0 时不能再开 REMINDERS_ENABLED；默认在网页进程里跑（开发时和以前一样）', () => {
  assert.deepEqual(jobsConfig({}), { inWeb: true });
  assert.deepEqual(jobsConfig({ JOBS_IN_WEB: '1' }), { inWeb: true });
  assert.deepEqual(jobsConfig({ JOBS_IN_WEB: '0' }), { inWeb: false });
  assert.throws(() => jobsConfig({ JOBS_IN_WEB: 'yes' }), /JOBS_IN_WEB 须是 1 或 0/);
  assert.throws(() => jobsConfig({ JOBS_IN_WEB: '0', REMINDERS_ENABLED: '1' }), /REMINDERS_ENABLED 要设 0/);
  // 服务器启动时检查，写错不启动（SQLite 时；PostgreSQL 时提醒是 pg-boss 的队列，可以这样设，见 test/pg-jobs.test.js）
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: Object.assign({}, process.env, { JOBS_IN_WEB: '0', REMINDERS_ENABLED: '1', DB_FILE: tmpDb(), PORT: '0', LOG_REQUESTS: '0', DATABASE_URL: '' }), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1); assert.match(r.stderr, /定时任务的设置不对，没有启动/);
});

test('npm run jobs：跑一轮新咨询通知、展示费、清理和保存期限、发件箱，日志一行只有数量，退出码 0', async () => {
  const file = tmpDb();
  const s = createStore(file, { clock: () => Date.parse('2024-01-01T00:00:00Z') });
  await s.audit('old.action'); await s.close(); // 13 个月以前的一条操作记录
  // --once：SQLite 时本来就只跑一轮；PostgreSQL（npm run test:pg）时不加的话是常驻的 pg-boss 工作者
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'jobs.js'), '--once'], { env: Object.assign({}, process.env, { DB_FILE: file }), encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  const line = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(line.msg, 'jobs'); assert.ok(line.retention.audit >= 1, '旧的操作记录按 13 个月删掉了');
  const s2 = createStore(file);
  try { assert.ok(!(await s2.auditRows()).some((x) => x.action === 'old.action')); } finally { await s2.close(); }
});

test('保存期限：操作记录 13 个月、发件箱整行 13 个月（排队的不删）、提醒发送记录到期后 13 个月、每天的 AI 花费按账号 2 天；分批删', async () => {
  let t = Date.parse('2026-01-10T00:00:00Z');
  const s = createStore(':memory:', { clock: () => t });
  try {
    const u = await s.createUser('v');
    for (let i = 0; i < 5; i++) await s.audit('old.' + i);
    const sent = await s.enqueueMail({ kind: 'notice', to: 'a@example.com', subject: 's', body: 'b' }); await s.markSent(sent);
    const queued = await s.enqueueMail({ kind: 'notice', to: 'b@example.com', subject: 's', body: 'b' });
    await s.claimReminder(u.id, 'k1', '2026-01-05', 7, 'sent');
    await s.recordAiUsage(u.id, '2026-01-10', 'claude-sonnet-5-5', { requests: 1, input_tokens: 10 }, 5);
    t = Date.parse('2027-02-11T00:00:00Z'); // 13 个月又 1 天以后
    await s.audit('new.one');
    await s.claimReminder(u.id, 'k2', '2027-02-20', 7, 'queued');
    await s.recordAiUsage(u.id, '2027-02-11', 'claude-sonnet-5-5', { requests: 1, input_tokens: 10 }, 5);
    // 分批：每批 2 行、这次最多 1 批
    let r = await s.applyRetention({ batch: 2, maxBatches: 1 });
    assert.equal(r.audit, 2, '一次只删一批');
    r = await s.applyRetention({ batch: 2 });
    assert.ok((await s.auditRows()).every((x) => !/^old\./.test(x.action) && x.action !== 'user.create'), '13 个月以前的操作记录都删掉了');
    assert.ok((await s.auditRows()).some((x) => x.action === 'new.one'));
    const ids = (await s.listOutbox()).map((x) => x.id);
    assert.ok(!ids.includes(sent), '发完 13 个月以上的整行删掉'); assert.ok(ids.includes(queued), '还在排队的不删');
    assert.deepEqual((await s.listReminderSends(u.id)).map((x) => x.rkey), ['k2'], '到期日以后 13 个月的删掉');
    assert.equal(await s.countRows('ai_user_spend', u.id), 1, '按账号的花费只留 2 天');
    assert.equal((await s.listAiUsage('2026-01-01', '2027-12-31')).length, 2, '全站按天的用量留 400 天');
    assert.equal(RETENTION.auditMonths, 13); assert.equal(RETENTION.chatMonths, 12);
  } finally { await s.close(); }
});

test('保存期限：咨询在最后一次动静（发出、回复、改状态、核对）之后 24 个月，连同回复和核对一起删；分批；旧库补上 last_at', async () => {
  const file = tmpDb();
  let t = Date.parse('2026-01-10T00:00:00Z');
  let s = createStore(file, { clock: () => t });
  const u = await s.createUser('v'), v = await s.createUser('v');
  const q = (who, sum) => s.addInquiry(who.id, { providerId: 'p1', category: 'gyosei', summary: sum });
  const { onPg, openRaw } = require('./db-helper');
  const pg = onPg();
  const sql = async (q) => { const x = await openRaw(file); try { return await x.all(q); } finally { await x.close(); } };
  const left = async () => (await sql('SELECT summary FROM inquiries ORDER BY summary')).map((r) => r.summary);
  const a = await q(u, '咨询一'), b = await q(u, '咨询二'), c = await q(v, '咨询三'), d = await q(v, '咨询四');
  t += 30 * DAY; await s.addReply(b, '回复二');
  t += 30 * DAY; await s.setInquiryStatus(c, 'closed');
  t += 30 * DAY; await s.saveFormReview(d, 'p1', { fields: {}, judgment: {}, note: '' });
  await s.close();
  // 做成“这次改动之前的库”：没有 last_at 列和它的索引；打开时补上，按发出、回复、核对里最晚的算。
  // PostgreSQL 没有旧库（表结构按编号迁移，一开始就有 last_at），这一步只在 SQLite 上做
  if (!pg) { const db = new DatabaseSync(file); db.exec('DROP INDEX inquiries_last'); db.exec('ALTER TABLE inquiries DROP COLUMN last_at'); db.close(); }
  s = createStore(file, { clock: () => t });
  try {
    assert.deepEqual(await s.readiness(), { ok: true, failed: [] });
    const last = Object.fromEntries((await sql('SELECT id, last_at FROM inquiries')).map((r) => [r.id, r.last_at]));
    assert.equal(last[a], '2026-01-10T00:00:00.000Z'); assert.equal(last[b], '2026-02-09T00:00:00.000Z', '最后一条回复');
    assert.equal(last[d], '2026-04-10T00:00:00.000Z', '核对记录');
    if (pg) assert.equal(last[c], '2026-03-11T00:00:00.000Z', '改状态的时间（PostgreSQL 没有旧库，改状态时就记下了）');
    // 24 个月还没到：都不删
    t = Date.parse('2028-01-09T00:00:00Z');
    assert.equal((await s.applyRetention()).inquiries, 0);
    // 过了 a 的 24 个月：删 a 和 c（c 改状态是在补列之前，旧库里没有记下时间，按发出的时间算）；b 有回复、d 有核对，晚一些。
    // PostgreSQL 没有“补列之前”：c 按改状态的时间算，也晚一些，这一轮只删 a
    t = Date.parse('2028-01-11T00:00:00Z');
    let r = await s.applyRetention();
    assert.equal(r.inquiries, pg ? 1 : 2);
    assert.deepEqual(await left(), pg ? ['咨询三', '咨询二', '咨询四'] : ['咨询二', '咨询四']);
    assert.equal(RETENTION.inquiryMonths, 24);
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'web', 'privacy.html'), 'utf8'), /咨询和回复（[^）]*）在最后一次往来（[^）]*）之后 2 年删除/, '隐私政策第 6 条写明');
    // 分批：每批 1 行、一次 1 批
    t = Date.parse('2028-06-01T00:00:00Z');
    r = await s.applyRetention({ batch: 1, maxBatches: 1 });
    assert.equal(r.inquiries, 1);
    r = await s.applyRetention({ batch: 1 });
    assert.equal(r.inquiries, pg ? 2 : 1);
    assert.deepEqual(await left(), []);
    for (const tb of ['inquiries', 'replies', 'form_reviews']) assert.equal((await sql('SELECT COUNT(*) AS n FROM ' + tb))[0].n, 0, tb + ' 删干净了');
    // 新的咨询：回复、改状态、核对都把期限往后推
    t = Date.parse('2030-01-01T00:00:00Z');
    const e = await q(u, '咨询五');
    t = Date.parse('2031-06-01T00:00:00Z'); await s.addReply(e, '回复五');
    t = Date.parse('2032-01-02T00:00:00Z');
    assert.equal((await s.applyRetention()).inquiries, 0, '最后一条回复之后还不到 24 个月');
    t = Date.parse('2033-06-02T00:00:00Z');
    assert.equal((await s.applyRetention()).inquiries, 1);
    // 改状态（结束）也往后推
    const f = await q(v, '咨询六');
    t = Date.parse('2034-06-02T00:00:00Z'); await s.setInquiryStatus(f, 'closed');
    t = Date.parse('2035-06-03T00:00:00Z');
    assert.equal((await s.applyRetention()).inquiries, 0, '结束之后还不到 24 个月');
    t = Date.parse('2036-06-03T00:00:00Z');
    assert.equal((await s.applyRetention()).inquiries, 1);
  } finally { await s.close(); }
});

test('保存期限：助手对话 12 个月，按轮删；最后一次对话超过 12 个月的整行删掉', async () => {
  let t = Date.parse('2026-01-10T00:00:00Z');
  const s = createStore(':memory:', { clock: () => t });
  try {
    const u = await s.createUser('v'), v = await s.createUser('v');
    const r1 = [{ role: 'user', content: '第一轮' }, { role: 'assistant', content: [{ type: 'text', text: '【A】一' }] }];
    const r2 = [{ role: 'user', content: '第二轮' }, { role: 'assistant', content: [{ type: 'text', text: '【A】二' }] }];
    await s.saveChat(u.id, r1, { newRound: true }); await s.saveChat(v.id, r1, { newRound: true });
    t += 180 * DAY;
    await s.saveChat(u.id, r1.concat(r2), { newRound: true });
    // 拒答等没有新一轮的保存：时间不变
    await s.saveChat(u.id, r1.concat(r2), { newRound: false });
    assert.equal((await s.chatRoundTimes(u.id)).length, 2);
    t = Date.parse('2027-01-11T00:00:00Z'); // 第一轮过了 12 个月，第二轮还没有
    const r = await s.applyRetention();
    assert.equal(r.chat, 1, 'v 最后一次对话已经超过 12 个月，整行删掉');
    assert.deepEqual(await s.getChat(v.id), []);
    assert.deepEqual(await s.getChat(u.id), r2, '只删掉过期的那一轮');
    assert.equal((await s.chatRoundTimes(u.id)).length, 1);
    t += 200 * DAY;
    await s.applyRetention();
    assert.deepEqual(await s.getChat(u.id), []);
  } finally { await s.close(); }
});

test('AI 花费的设置：默认值、写错不启动、价目表里没有的模型不启动、换用的模型要不同', () => {
  const d = aicost.aiCostConfig({}, 'claude-sonnet-5-5');
  assert.deepEqual(d, { dailyUsd: 300, monthlyUsd: 6000, userDailyUsd: 1, downgradeModel: null, downgradeAt: 0.8, reserveUsd: 0.5 });
  assert.equal(aicost.aiCostConfig({ AI_RESERVE_USD: '0.2' }, 'claude-sonnet-5-5').reserveUsd, 0.2);
  assert.equal(aicost.reserveMicroOf(d), 500000); assert.equal(aicost.reserveMicroOf({ dailyUsd: 1 }), 500000, '没写 reserveUsd 的设置用默认值');
  for (const [env, re] of [[{ AI_DAILY_USD: 'abc' }, /AI_DAILY_USD 须是/], [{ AI_DAILY_USD: '0' }, /AI_DAILY_USD 须是/], [{ AI_USER_DAILY_USD: '-1' }, /AI_USER_DAILY_USD 须是/],
    [{ AI_DAILY_USD: '100', AI_MONTHLY_USD: '50' }, /不能小于/], [{ AI_DAILY_USD: '1', AI_USER_DAILY_USD: '2' }, /不能大于/],
    [{ AI_DOWNGRADE_MODEL: 'claude-unknown-9' }, /不在价目表里/], [{ AI_DOWNGRADE_MODEL: 'claude-sonnet-5-5' }, /一样/],
    [{ AI_DOWNGRADE_AT: '0.5' }, /没有设 AI_DOWNGRADE_MODEL/], [{ AI_RESERVE_USD: '0' }, /AI_RESERVE_USD 须是/], [{ AI_DAILY_USD: '1', AI_USER_DAILY_USD: '0.5', AI_RESERVE_USD: '2' }, /AI_RESERVE_USD 不能大于/], [{ AI_DOWNGRADE_MODEL: 'claude-haiku-5-5', AI_DOWNGRADE_AT: '2' }, /0.1 到 1/]]) {
    assert.throws(() => aicost.aiCostConfig(env, 'claude-sonnet-5-5'), re, JSON.stringify(env));
  }
  assert.throws(() => aicost.aiCostConfig({}, 'claude-unknown-9'), /不在价目表里/);
  assert.equal(aicost.aiCostConfig({ AI_DOWNGRADE_MODEL: 'claude-haiku-5-5', AI_DOWNGRADE_AT: '0.5' }, 'claude-sonnet-5-5').downgradeAt, 0.5);
  // 服务器启动时检查
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: Object.assign({}, process.env, { AI_DAILY_USD: 'abc', DB_FILE: tmpDb(), PORT: '0' }), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1); assert.match(r.stderr, /助手的设置不对，没有启动：AI_DAILY_USD/);
  // 价格：输入 2、输出 10、缓存写 2.5、缓存读 0.1（每百万 token，美元）
  assert.equal(aicost.costOf('claude-sonnet-5-5', { input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 }), 14.6);
  // 日本时间的日期：UTC 15 点以后算第二天；retry-after 到日本时间 0 点
  const j = aicost.jstDays(Date.parse('2026-12-31T15:00:00Z'));
  assert.equal(j.day, '2027-01-01'); assert.equal(j.monthStart, '2027-01-01'); assert.equal(j.toNextDay, 86400);
});

async function chatApp(opts) {
  let t = Date.parse('2026-12-08T03:00:00Z');
  const seen = [], logs = [];
  const llm = opts.llm || (async (body) => { seen.push(body); return { stop_reason: 'end_turn', usage: { input_tokens: 100000, output_tokens: 10000, cache_creation_input_tokens: 0, cache_read_input_tokens: 50000 }, content: [{ type: 'text', text: '【A】好的。' }] }; });
  const app = createApp(Object.assign({ clock: () => t, llm, adminToken: 'adm-phase0-token-000000000', usageLog: (o) => logs.push(o) }, opts, { llm }));
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : null };
  };
  const newUser = async () => (await call('POST', '/api/users', { accept: app.termsVersion })).body;
  return { app, call, newUser, seen, logs, stop: async () => { app.server.close(); await app.store.close(); } };
}

test('AI 花费：每个账号每天的额度按金额算，用完返回 429 和中文说明（到日本时间明天 0 点）；用量和花费按天记，日志里没有账号和内容', async () => {
  // 每句 0.2 + 0.1 + 0.005 = 0.305 美元
  const s = await chatApp({ aiCost: { dailyUsd: 100, monthlyUsd: 1000, userDailyUsd: 0.5, downgradeModel: null, downgradeAt: 0.8 } });
  try {
    const u = await s.newUser();
    assert.equal((await s.call('POST', `/api/users/${u.id}/chat`, { message: '第一句话' }, u.token)).status, 200);
    assert.equal((await s.call('POST', `/api/users/${u.id}/chat`, { message: '第二句话' }, u.token)).status, 200);
    const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '第三句话' }, u.token);
    assert.equal(r.status, 429); assert.match(r.body.error, /你今天用助手的额度已经用完了/);
    assert.equal(r.headers.get('retry-after'), String(12 * 3600), '日本时间 12:00 到明天 0 点');
    assert.equal(s.seen.length, 2, '超了就不调模型');
    const rows = await s.app.store.listAiUsage('2026-12-08', '2026-12-08');
    assert.deepEqual(rows.map((x) => [x.model, x.chats, x.requests, x.inputTokens, x.outputTokens, x.cacheReadTokens, x.costMicro]), [['claude-sonnet-5-5', 2, 2, 200000, 20000, 100000, 610000]]);
    assert.equal(s.logs.length, 2);
    const line = JSON.stringify(s.logs);
    assert.doesNotMatch(line, new RegExp(u.id)); assert.doesNotMatch(line, /第一句话|好的/);
    assert.deepEqual(Object.keys(s.logs[0]).sort(), ['cacheReadTokens', 'cacheWriteTokens', 'downgraded', 'inputTokens', 'model', 'msg', 't', 'ok', 'outputTokens', 'requests', 'usd'].sort());
    // 另一个账号不受影响
    const v = await s.newUser();
    assert.equal((await s.call('POST', `/api/users/${v.id}/chat`, { message: '你好' }, v.token)).status, 200);
    // 管理后台：按天、按模型的合计和上限设置
    const a = await s.call('GET', '/api/admin/ai-usage', null, 'adm-phase0-token-000000000');
    assert.equal(a.status, 200);
    assert.equal(a.body.total.chats, 3); assert.equal(a.body.today.usd, 0.915); assert.equal(a.body.caps.userDailyUsd, 0.5);
    assert.equal(a.body.total.cacheReadShare, Math.round(150000 / 450000 * 1000) / 1000);
    assert.equal((await s.call('GET', '/api/admin/ai-usage', null, 'wrong')).status, 401);
    assert.equal((await s.call('GET', '/api/admin/ai-usage?from=2020-01-01&to=2026-12-08', null, 'adm-phase0-token-000000000')).status, 422);
    // 删除账号时按账号的花费一并删除；全站的合计不带账号，不删
    assert.equal(await s.app.store.countRows('ai_user_spend', u.id), 1);
    assert.equal((await s.call('DELETE', `/api/users/${u.id}`, null, u.token)).status, 204);
    assert.equal(await s.app.store.countRows('ai_user_spend', u.id), 0);
    assert.equal((await s.app.store.listAiUsage('2026-12-08', '2026-12-08'))[0].chats, 3);
  } finally { s.stop(); }
});

test('AI 花费：全站快到上限时换便宜模型（回答带说明）；到了每天或每月的上限就停（429，中文说明）', async () => {
  const s = await chatApp({ aiCost: { dailyUsd: 10, monthlyUsd: 20, userDailyUsd: 5, downgradeModel: 'claude-haiku-5-5', downgradeAt: 0.8 } });
  try {
    const u = await s.newUser();
    let r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '平时' }, u.token);
    assert.equal(r.status, 200); assert.equal(r.body.notice, null); assert.equal(s.seen[0].model, 'claude-sonnet-5-5');
    await s.app.store.recordAiUsage(null, '2026-12-08', 'claude-sonnet-5-5', { requests: 1 }, 8 * 1e6);
    r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '快到上限' }, u.token);
    assert.equal(r.status, 200); assert.equal(s.seen[1].model, 'claude-haiku-5-5', '花到 8 成以后换成便宜模型');
    assert.match(r.body.notice, /临时换成了简化的模型/);
    assert.ok((await s.app.store.listAiUsage('2026-12-08', '2026-12-08')).some((x) => x.model === 'claude-haiku-5-5' && x.downgraded === 1));
    await s.app.store.recordAiUsage(null, '2026-12-08', 'claude-sonnet-5-5', { requests: 1 }, 2 * 1e6);
    r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '到上限' }, u.token);
    assert.equal(r.status, 429); assert.match(r.body.error, /助手今天的总预算已经用完了/);
    // 这个月别的日子已经花满
    await s.app.store.recordAiUsage(null, '2026-12-01', 'claude-sonnet-5-5', { requests: 1 }, 20 * 1e6);
    r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '本月' }, u.token);
    assert.equal(r.status, 429); assert.match(r.body.error, /这个月的总预算已经用完了/);
    assert.equal(r.headers.get('retry-after'), String(Math.ceil((Date.parse('2026-12-31T15:00:00Z') - Date.parse('2026-12-08T03:00:00Z')) / 1000)));
    assert.equal(s.seen.length, 2);
  } finally { s.stop(); }
});

test('AI 花费：模型出错时已经花掉的也记上（出错前的用量），超时等不影响记账', async () => {
  let n = 0;
  const s = await chatApp({ aiCost: aicost.aiCostConfig({}, 'claude-sonnet-5-5'), llm: async () => { n++; if (n === 1) return { stop_reason: 'tool_use', usage: { input_tokens: 1000, output_tokens: 10 }, content: [{ type: 'tool_use', id: 't1', name: 'get_plan', input: {} }] }; throw Object.assign(new Error('x'), { status: 529, type: 'overloaded_error' }); } });
  try {
    const u = await s.newUser();
    const r = await s.call('POST', `/api/users/${u.id}/chat`, { message: '问一句' }, u.token);
    assert.equal(r.status, 503);
    const row = (await s.app.store.listAiUsage('2026-12-08', '2026-12-08'))[0];
    assert.equal(row.requests, 1, '出错的那次没有用量'); assert.equal(row.inputTokens, 1000);
    assert.equal(s.logs[0].ok, false);
  } finally { s.stop(); }
});

test('提示缓存：最后一个工具和系统提示的固定段带断点，用户概况和日期在断点之后；固定段对所有用户一样（文书准备开关各一份）', async () => {
  const s = await chatApp({ aiCost: aicost.aiCostConfig({}, 'claude-sonnet-5-5') });
  try {
    const u = await s.newUser(), v = await s.newUser();
    assert.equal((await s.call('PATCH', `/api/users/${v.id}/profile`, { status: 'student', entry: '2026-04-01' }, v.token)).status < 300, true);
    await s.call('POST', `/api/users/${u.id}/chat`, { message: '你好' }, u.token);
    await s.call('POST', `/api/users/${v.id}/chat`, { message: '你好' }, v.token);
    const [a, b] = s.seen;
    for (const body of [a, b]) {
      assert.equal(assistant.cacheBreakpoints(body), 3);
      assert.deepEqual(body.cache_control, { type: 'ephemeral' }, '对话的尾巴由接口自动加断点');
      assert.deepEqual(body.tools[body.tools.length - 1].cache_control, { type: 'ephemeral' });
      assert.ok(body.tools.slice(0, -1).every((t) => !t.cache_control));
      assert.equal(body.system.length, 2);
      assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' }); assert.ok(!body.system[1].cache_control);
      assert.match(body.system[0].text, /【补充规则】/); assert.doesNotMatch(body.system[0].text, /【用户概况】|今天是/);
      assert.match(body.system[1].text, /^\n\n【用户概况】/); assert.match(body.system[1].text, /今天是/);
    }
    assert.equal(a.system[0].text, b.system[0].text, '固定段一个字节都不差');
    assert.deepEqual(a.tools, b.tools);
    assert.notEqual(a.system[1].text, b.system[1].text);
  } finally { s.stop(); }
  // 连起来就是原来的整段提示词（eval 的 promptHash 照旧）；文书准备开关两份固定段不同；换日期固定段不变
  const e1 = createEngine({ now: '2026-12-08' }), e2 = createEngine({ now: '2027-03-01', profile: Object.assign({}, EMPTY_PROFILE, { status: 'work' }) });
  for (const forms of [false, true]) {
    const p = assistant.systemParts(e1, '2026-12-08', { forms });
    assert.equal(p.stable + p.user, assistant.systemPrompt(e1, '2026-12-08', { forms }));
    assert.equal(p.stable, assistant.systemParts(e2, '2027-03-01', { forms }).stable);
    assert.equal(assistant.systemText(assistant.buildRequest({ model: 'm', maxTokens: 1000, effort: 'medium' }, p, [{ role: 'user', content: 'x' }]).system), p.stable + p.user);
  }
  assert.notEqual(assistant.systemParts(e1, '2026-12-08', { forms: true }).stable, assistant.systemParts(e1, '2026-12-08').stable);
  // 断点超过 4 个不发
  const body = assistant.buildRequest({ model: 'm', maxTokens: 1000, effort: 'medium' }, assistant.systemParts(e1, '2026-12-08'), [{ role: 'user', content: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'b', cache_control: { type: 'ephemeral' } }] }]);
  assert.throws(() => assistant.checkRequest(body), /缓存断点最多 4 个/);
});
