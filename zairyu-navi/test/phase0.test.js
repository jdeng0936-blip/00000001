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
const NEW_INDEXES = ['outbox_code_body', 'outbox_addr', 'events_user', 'audit_user', 'audit_action', 'audit_at', 'outbox_user', 'outbox_to', 'outbox_created', 'rate_at', 'inquiries_user', 'inquiries_provider', 'replies_inquiry',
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

// 热点语句（两种写法一一对应）在 tools/hot-queries.js：tools/pg-scale.js 在合成的大库上用同一份清单 EXPLAIN ANALYZE
const { HOT: HOT_LIST } = require('../tools/hot-queries');
const HOT_PG = HOT_LIST.map((x) => x[0]);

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
  const HOT = HOT_LIST.map((x) => x[1]);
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

// docs/loadtest-2026-12.md：100 万用户的合成库上发件箱 450 万行，定期清理（每分钟）里这两句整表扫，每分钟约 1.3 秒。
// 上面那条测试是 enable_seqscan=off 时“有索引能用”，看不出这一点（outbox_created 也“能用”，只是 created_at 早于 1 小时几乎是整张表）。
// 这里按正式库的样子：大多数行已经清过（正文、地址是空的），只有几行要清；不关整表扫描，规划器要选只收没清的行的部分索引（004 号迁移、SQLite 的 lateSql）
test('索引：定期清理清发件箱正文和地址的两句用部分索引（outbox_code_body、outbox_addr），不扫整张发件箱', async () => {
  const file = tmpDb();
  const SQL = [["UPDATE outbox SET body='' WHERE kind='code' AND status<>'queued' AND body<>'' AND created_at<?", 'outbox_code_body'],
    ["UPDATE outbox SET body='', to_addr='', headers=NULL WHERE status<>'queued' AND to_addr<>'' AND created_at<?", 'outbox_addr']];
  if (require('./db-helper').onPg()) {
    const { openRaw, pgSql } = require('./db-helper');
    const st = createStore(file); await st.readiness(); await st.close();
    const db = await openRaw(file);
    try {
      await db.exec("INSERT INTO outbox (id, user_id, kind, to_addr, subject, body, headers, status, tries, created_at) SELECT 'o' || g, NULL, CASE WHEN g % 4 = 0 THEN 'code' ELSE 'reminder' END, '', 's', '', NULL, 'sent', 1, to_char(timestamp '2026-01-01' + g * interval '1 minute', 'YYYY-MM-DD\"T\"HH24:MI:SS.000\"Z\"') FROM generate_series(1, 20000) g");
      await db.exec("INSERT INTO outbox (id, user_id, kind, to_addr, subject, body, headers, status, tries, created_at) SELECT 'n' || g, NULL, 'code', 'a@example.invalid', 's', '验证码', NULL, 'sent', 1, '2026-12-01T00:00:00.000Z' FROM generate_series(1, 20) g");
      await db.exec('ANALYZE outbox');
      for (const [sql, idx] of SQL) {
        const plan = (await db.client.query('EXPLAIN (GENERIC_PLAN, FORMAT JSON) ' + pgSql(sql))).rows[0]['QUERY PLAN'][0].Plan;
        const nodes = [];
        (function walk(n) { nodes.push(n['Node Type'] + ' ' + (n['Index Name'] || n['Relation Name'] || '')); for (const c of n.Plans || []) walk(c); })(plan);
        assert.ok(nodes.some((d) => d.endsWith(' ' + idx)), '没用 ' + idx + '：' + nodes.join(' | '));
        assert.ok(!nodes.some((d) => /^Seq Scan/.test(d)), '整表扫描：' + nodes.join(' | '));
      }
    } finally { await db.close(); }
    return;
  }
  createStore(file).close();
  const db = new DatabaseSync(file);
  try {
    for (const [sql, idx] of SQL) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail);
      assert.ok(plan.some((d) => d.includes('USING INDEX ' + idx + ' ')), '没用 ' + idx + '：' + plan.join(' | '));
    }
  } finally { db.close(); }
});

// docs/loadtest-2026-12.md：全站一个桶的限流（chat-all）每次数一个 24 小时的窗口，没 VACUUM 过的行要回表，100 万用户的合成库上 13.5 毫秒，VACUUM 之后 3.3 毫秒
test('PostgreSQL：限流记录（rate_events）的 autovacuum 设得勤（005 号迁移），index-only scan 不用回表；发件箱（009 号）也是', async (t) => {
  if (!require('./db-helper').onPg()) { t.skip('只适用于 PostgreSQL：SQLite 没有 VACUUM 的存储参数，也不用回表'); return; }
  const { openRaw } = require('./db-helper');
  const file = tmpDb();
  const st = createStore(file); await st.readiness(); await st.close();
  const db = await openRaw(file);
  try {
    const r = await db.get("SELECT c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=? AND c.relname='rate_events'", db.schema);
    const o = Object.fromEntries((r.reloptions || []).map((x) => x.split('=')));
    assert.deepEqual(o, { autovacuum_vacuum_insert_scale_factor: '0', autovacuum_vacuum_insert_threshold: '20000', autovacuum_vacuum_scale_factor: '0.02', autovacuum_analyze_scale_factor: '0.02' });
    // 发件箱（009 号）：每 5 万行作废清一次，不然占一封时要从越攒越多的作废索引项上面走过去（docs/loadtest-2026-12.md 第 9 节）
    const m = await db.get("SELECT c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=? AND c.relname='outbox'", db.schema);
    assert.deepEqual([...m.reloptions].sort(), ['autovacuum_vacuum_scale_factor=0', 'autovacuum_vacuum_threshold=50000']);
  } finally { await db.close(); }
});

// 2026-12-10：全站的 chat-all 改成按分钟累计（rate_minutes），数的那一句（tools/hot-queries.js 的 HOT 里）走主键 (bucket, minute)，一个窗口最多 1,441 行
test('索引：全站助手限流（chat-all）数的是 rate_minutes，用主键 (bucket, minute) 按 bucket 和起始分钟查', async () => {
  const { HOT } = require('../tools/hot-queries');
  const hot = HOT.find((x) => /FROM rate_minutes/.test(x[0]));
  assert.ok(hot, 'HOT 里有按分钟累计的那一句');
  assert.deepEqual(hot[2], ['chatAllBucket', 'dayAgoMinute']);
  const file = tmpDb();
  if (require('./db-helper').onPg()) {
    const { openRaw } = require('./db-helper');
    const st = createStore(file); await st.readiness(); await st.close();
    const db = await openRaw(file);
    try {
      await db.exec('SET enable_seqscan = off');
      const plan = (await db.client.query('EXPLAIN (GENERIC_PLAN, FORMAT JSON) ' + hot[0])).rows[0]['QUERY PLAN'][0].Plan;
      const scans = [];
      (function walk(n) { if (n['Index Name']) scans.push(n); for (const c of n.Plans || []) walk(c); })(plan);
      assert.equal(scans.length, 1); assert.equal(scans[0]['Index Name'], 'rate_minutes_pkey');
      // 主键的列的先后要是 (bucket, minute)：反过来 (minute, bucket) 时索引名一样，条件也都在，只是先后反了（SQLite 那边的计划会变，PG 要另查）
      assert.match(scans[0]['Index Cond'], /^\(\(bucket = \$1\) AND \(minute >= \$2\)\)$/);
      const cols = (await db.client.query("SELECT a.attname FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum WHERE i.indexrelid = 'rate_minutes_pkey'::regclass ORDER BY k.ord")).rows.map((r) => r.attname);
      assert.deepEqual(cols, ['bucket', 'minute']);
    } finally { await db.close(); }
    return;
  }
  createStore(file).close();
  const db = new DatabaseSync(file);
  try {
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + hot[1]).all().map((r) => r.detail);
    assert.deepEqual(plan, ['SEARCH rate_minutes USING INDEX sqlite_autoindex_rate_minutes_1 (bucket=? AND minute>?)']);
  } finally { db.close(); }
});

// 2026-12-11（docs/loadtest-2026-12.md 第 4 节“报告以后修的”）：删号、换邮箱时清限流记录原来是 bucket LIKE '%:哈希%'，100 万用户时整表扫 200 万行；
// 展示费每小时一轮对每家服务商按服务商取账单原来整表扫。上面那条测试是关掉整表扫描时“有索引能用”；这里按正式库的样子灌一些行、ANALYZE，
// 不关整表扫描，规划器要选新加的索引（rate_hash1 和 rate_hash2 两个都用上：哈希在第一个或第二个位置；invoices_provider）。语句是 tools/hot-queries.js 里的那几句
test('索引：删号、换邮箱时清限流记录按 key 里的哈希走 rate_hash1、rate_hash2；展示费按服务商取账单走 invoices_provider（不关整表扫描，规划器自己选）', async () => {
  const { HOT } = require('../tools/hot-queries');
  const crypto = require('node:crypto');
  const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
  const drop = HOT.find((x) => /^DELETE FROM rate_events WHERE substr/.test(x[0]));
  const inv = HOT.filter((x) => /FROM invoices WHERE .*provider_id=\$/.test(x[0]) && !/period=/.test(x[0]));
  assert.ok(drop); assert.equal(inv.length, 3, 'listInvoices（只给服务商、加上状态）和 providerListing 三句');
  const rows = [];
  for (let i = 0; i < 4000; i++) rows.push([i % 3 ? 'ev-u:' + sha(i) : 'req-old-ue:' + sha(i) + ':' + sha('e' + i), 1000 + i]);
  const invs = [];
  for (let p = 0; p < 300; p++) for (let m = 1; m <= 13; m++) invs.push(['i' + p + '-' + m, 'p' + p, '2026-' + String(m).padStart(2, '0'), m % 4 ? 'paid' : 'issued']);
  const file = tmpDb();
  if (require('./db-helper').onPg()) {
    const { openRaw } = require('./db-helper');
    const st = createStore(file); await st.readiness(); await st.close();
    const db = await openRaw(file);
    try {
      await db.client.query('INSERT INTO rate_events (bucket, at) SELECT * FROM unnest($1::text[], $2::bigint[])', [rows.map((r) => r[0]), rows.map((r) => r[1])]);
      await db.client.query("INSERT INTO invoices (id, provider_id, period, period_start, period_end, plan, amount_yen, tax_yen, plan_version, method, ref_code, status, issued_at, due_date) SELECT id, pid, per, per || '-01', per || '-28', 'p', 1, 0, 'v', 'bank', 'R' || id, st, '2026-01-01', per || '-28' FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS x(id, pid, per, st)",
        [invs.map((r) => r[0]), invs.map((r) => r[1]), invs.map((r) => r[2]), invs.map((r) => r[3])]);
      await db.exec('ANALYZE rate_events'); await db.exec('ANALYZE invoices');
      const plan = async (sql, args) => JSON.stringify((await db.client.query('EXPLAIN (FORMAT JSON) ' + sql, args)).rows[0]['QUERY PLAN']);
      const p1 = await plan(drop[0], [sha(7)]);
      assert.match(p1, /"Index Name":"rate_hash1"/, p1); assert.match(p1, /"Index Name":"rate_hash2"/, p1); assert.doesNotMatch(p1, /Seq Scan/, p1);
      for (const [sql] of inv) {
        const p2 = await plan(sql, /status=\$1/.test(sql) ? ['issued', 'p7'] : ['p7']);
        assert.match(p2, /"Index Name":"invoices_provider"/, sql + ' → ' + p2); assert.doesNotMatch(p2, /Seq Scan/, sql);
      }
    } finally { await db.close(); }
    return;
  }
  createStore(file).close();
  const db = new DatabaseSync(file);
  try {
    const ins = db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)');
    for (const r of rows) ins.run(...r);
    const ii = db.prepare("INSERT INTO invoices (id, provider_id, period, period_start, period_end, plan, amount_yen, tax_yen, plan_version, method, ref_code, status, issued_at, due_date) VALUES (?, ?, ?, ?, ?, 'p', 1, 0, 'v', 'bank', ?, ?, '2026-01-01', ?)");
    for (const [id, pid, per, st] of invs) ii.run(id, pid, per, per + '-01', per + '-28', 'R' + id, st, per + '-28');
    db.exec('ANALYZE');
    const p1 = db.prepare('EXPLAIN QUERY PLAN ' + drop[1]).all().map((r) => r.detail);
    assert.ok(p1.includes('SEARCH rate_events USING INDEX rate_hash1 (<expr>=?)') && p1.includes('SEARCH rate_events USING INDEX rate_hash2 (<expr>=?)'), p1.join(' | '));
    for (const [, sql] of inv) {
      const p2 = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail);
      assert.ok(p2.includes('SEARCH invoices USING INDEX invoices_provider (provider_id=?)'), sql + ' → ' + p2.join(' | '));
    }
  } finally { db.close(); }
});

// 2026-12-11 审查：保存期限每批原来按（时间列, 主键）排，提醒记录（到期日 due）和每人每天的助手花费（日期 day）的时间列是日期，同一天的行很多，
// 只有 reminder_due (due)、ai_user_spend_day (day) 两个单列索引：每批要把同一天的行全读出来排（PG 的 Incremental Sort、SQLite 的临时 B 树）再删 500 行，
// 同一天 10 万行时一轮慢 5 到 10 倍。现在这两张表（2026-12-23 起还有 reminder_mutes）只按日期排、下一批从上一批最后的那一天接着删（src/store-common.js 的 RETENTION_TABLES），
// 顺着单列索引读一批就停。这里按正式库的样子灌一组同一天过期的行（加上没过期的），不关整表扫描：第一批和接着的一批都不排序、索引里只读一批的行
test('保存期限：提醒记录和每人每天的助手花费同一天的行很多时，每批顺着日期的单列索引（reminder_due 等）读一批就停（不排序）', async () => {
  const { HOT } = require('../tools/hot-queries');
  const stmts = HOT.filter((x) => /^DELETE FROM (reminder_sends|reminder_mutes|ai_user_spend) WHERE .* ORDER BY /.test(x[0]));
  assert.equal(stmts.length, 6, '三张表各两句（第一批、接着的一批）');
  const G = 3000, BATCH = 500, DAYX = '2026-01-05', CUT = '2026-02-01';
  const file = tmpDb();
  if (require('./db-helper').onPg()) {
    const { openRaw } = require('./db-helper');
    const st = createStore(file); await st.readiness(); await st.close();
    const db = await openRaw(file);
    try {
      await db.exec("INSERT INTO users (id, token_hash, created_at, consent_version, consent_at, profile, done, plan, auth) SELECT 'u' || lpad(((g * 7919) % " + G + ")::text, 6, '0'), 't', 'x', 'v', 'x', '{}', '{}', '{}', '{}' FROM generate_series(0, " + (G - 1) + ') g');
      await db.exec("INSERT INTO ai_user_spend (user_id, day, cost_micro, chats, created_at) SELECT id, d, 1, 1, 'x' FROM users, unnest(ARRAY['" + DAYX + "', '2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06']) d");
      await db.exec("INSERT INTO reminder_sends (user_id, rkey, due, stage, status, created_at) SELECT id, k, CASE k WHEN 'k0' THEN '" + DAYX + "' ELSE '2026-03-0' || substr(k, 2) END, 1, 'sent', 'x' FROM users, unnest(ARRAY['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6']) k");
      await db.exec("INSERT INTO reminder_mutes (user_id, topic, due, created_at) SELECT id, k, CASE k WHEN 'k0' THEN '" + DAYX + "' ELSE '2026-03-0' || substr(k, 2) END, 'x' FROM users, unnest(ARRAY['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6']) k");
      await db.exec('ANALYZE ai_user_spend'); await db.exec('ANALYZE reminder_sends'); await db.exec('ANALYZE reminder_mutes');
      // 参数按 tools/hot-queries.js 的名字给：截止、上一批最后一行（那一天；主键的列给最小的值，那一天的行都还在）、batch
      const argOf = (k) => (k === 'batch' ? BATCH : /^cut\./.test(k) ? CUT : /\.(due|day)$/.test(k) ? DAYX : /\.stage$/.test(k) ? 0 : '');
      for (const [sql, , args] of stmts) {
        await db.exec('BEGIN');
        let plan;
        try { plan = (await db.client.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, args.map(argOf))).rows[0]['QUERY PLAN'][0].Plan; } finally { await db.exec('ROLLBACK'); }
        const nodes = [];
        (function walk(n, inLimit) { const lim = inLimit || n['Node Type'] === 'Limit'; if (lim) nodes.push(n); for (const c of n.Plans || []) walk(c, lim); })(plan, false);
        const desc = nodes.map((n) => n['Node Type'] + ' ' + (n['Index Name'] || '') + ' rows=' + n['Actual Rows']).join(' | ');
        assert.ok(!nodes.some((n) => /Sort/.test(n['Node Type'])), '排序了：' + sql + ' → ' + desc);
        const scan = nodes.find((n) => /^Index (Only )?Scan$/.test(n['Node Type']));
        assert.ok(scan && /^(reminder_due|reminder_mutes_due|ai_user_spend_day)$/.test(scan['Index Name']), '没顺着日期的索引读：' + sql + ' → ' + desc);
        assert.ok(scan['Actual Rows'] <= BATCH, '索引里读了一整天的行：' + sql + ' → ' + desc);
      }
    } finally { await db.close(); }
    return;
  }
  createStore(file).close();
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    const iu = db.prepare("INSERT INTO users (id, token_hash, created_at, consent_version, consent_at, profile, done, plan, auth) VALUES (?, 't', 'x', 'v', 'x', '{}', '{}', '{}', '{}')");
    const is = db.prepare("INSERT INTO ai_user_spend (user_id, day, cost_micro, chats, created_at) VALUES (?, ?, 1, 1, 'x')");
    const ir = db.prepare("INSERT INTO reminder_sends (user_id, rkey, due, stage, status, created_at) VALUES (?, ?, ?, 1, 'sent', 'x')");
    const im = db.prepare("INSERT INTO reminder_mutes (user_id, topic, due, created_at) VALUES (?, ?, ?, 'x')");
    for (let i = 0; i < G; i++) {
      const id = 'u' + String((i * 7919) % G).padStart(6, '0'); iu.run(id);
      is.run(id, DAYX); ir.run(id, 'k0', DAYX); im.run(id, 'k0', DAYX);
      for (let d = 1; d <= 6; d++) { is.run(id, '2026-03-0' + d); ir.run(id, 'k' + d, '2026-03-0' + d); im.run(id, 'k' + d, '2026-03-0' + d); }
    }
    db.exec('COMMIT'); db.exec('ANALYZE');
    for (const [, sql] of stmts) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail);
      assert.ok(!plan.some((d) => /TEMP B-TREE/.test(d)), '排序了：' + sql + ' → ' + plan.join(' | '));
      assert.ok(plan.some((d) => /^SEARCH (reminder_sends|reminder_mutes|ai_user_spend) USING (COVERING )?INDEX (reminder_due|reminder_mutes_due|ai_user_spend_day) /.test(d)), '没顺着日期的索引读：' + sql + ' → ' + plan.join(' | '));
    }
  } finally { db.close(); }
});

// 2026-12-11 审查：tools/pg-scale.js explain 给保存期限“接着上一批”的几句的参数是库里按排序的列排的第 500 行；过期的不到 500 行时没有这一行，
// 原来照样拿空参数（时间列 >= NULL）去跑，表里是一句 0.03 毫秒、0 页的“很快的语句”，看不出其实什么都没找。现在不跑、标“无积压”
test('tools/pg-scale.js explain：过期的不到一批的表，接着上一批的那句标“无积压”、不拿空参数跑；有积压的照常跑', async (t) => {
  if (!require('./db-helper').onPg()) { t.skip('只适用于 PostgreSQL：pg-scale 是 PostgreSQL 的压测工具'); return; }
  const { explain } = require('../tools/pg-scale');
  const { openRaw } = require('./db-helper');
  const file = tmpDb();
  const st = createStore(file); await st.readiness(); await st.close();
  const db = await openRaw(file);
  const log = console.log;
  try {
    // 留痕有 600 行过期的（多于一批），别的表都是空的
    await db.exec("INSERT INTO audit (at, user_id, action, detail) SELECT '2020-01-01T00:00:00.' || lpad(g::text, 3, '0') || 'Z', NULL, 'old', NULL FROM generate_series(1, 600) g");
    console.log = () => {};
    let out;
    try { out = await explain(db.client, true); } finally { console.log = log; }
    const { HOT } = require('../tools/hot-queries');
    const more = out.filter((r, i) => i < HOT.length && HOT[i][2].some((k) => /^last\./.test(k)));
    assert.equal(more.length, 9, '七张表和咨询、对话各一句');
    for (const r of more) {
      if (/^DELETE FROM audit /.test(r.sql)) { assert.ok(!r.noBacklog && typeof r.ms === 'number' && typeof r.coldMs === 'number', '留痕有积压，照常跑：' + JSON.stringify(r)); continue; }
      assert.equal(r.noBacklog, true, '没有积压的不跑：' + r.sql);
      assert.equal(r.ms, null);
    }
  } finally { console.log = log; await db.close(); }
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
