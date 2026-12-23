// 删号、换绑和解除邮箱时按一个值的哈希删限流记录（store 的 dropRate）走表达式索引（2026-12-11，docs/loadtest-2026-12.md 第 4 节）：
// - 删的行和原来的 bucket LIKE '%:哈希%' 一样：哈希在第一个或第二个位置、按行数的 rate_events 和按分钟累计的 rate_minutes 两张表，
//   测试用的 emailFootprint 数到的也一样（两种存储都跑：npm test 是 SQLite，npm run test:pg 是 PostgreSQL）；
// - rateKey 只收 1 到 2 个值、前缀不能有冒号，hit 只记 rateKey 生成的样子（不然索引的式子和 LIKE 会对不上）；
// - 升级：旧库（SQLite 没有这几个索引；PostgreSQL 迁移到 006 号）里旧版本写的行，升级以后照样按索引找到、删掉；旧版本的备份核对得过。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore } = require('../src/store');
const { rateHashExprs } = require('../src/store-common');
const { openRaw, onPg } = require('./db-helper');
const { pgTarget, stopPg, newSchema, dropSchema, withClient } = require('./pg-helper');

const T0 = Date.parse('2026-12-11T03:00:20Z');
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const DIRS = [];
const tmpDb = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-rh-')); DIRS.push(d); return path.join(d, 'z.db'); };
test.after(() => { for (const d of DIRS) fs.rmSync(d, { recursive: true, force: true }); stopPg(); });

const TABLES = ['rate_events', 'rate_minutes'];
const NEW_INDEXES = ['rate_hash1', 'rate_hash2', 'rate_minutes_hash1', 'rate_minutes_hash2'];
// 原来的查法（改之前的 dropRate、emailFootprint，原样）和现在的查法（两个表达式等于这个哈希），直接对库查，看两边找到的行
const OLD_WHERE = "bucket LIKE '%:' || ? || '%'";
const newWhere = (db) => rateHashExprs(db.kind === 'pg' ? 'strpos' : 'instr').map((e) => e + '=?').join(' OR ');
const found = async (db, table, where, h) => (await db.all('SELECT bucket FROM ' + table + ' WHERE ' + where + ' ORDER BY bucket', ...Array(where.split('?').length - 1).fill(h))).map((r) => r.bucket);
const buckets = async (db, table) => (await db.all('SELECT bucket FROM ' + table + ' ORDER BY bucket')).map((r) => r.bucket);

test('dropRate：按表达式索引删的行和原来的 LIKE 一样（哈希在第一个或第二个位置、两张表）；emailFootprint 的计数也一样', async () => {
  const file = tmpDb(), clk = { t: T0 };
  const s = createStore(file, { clock: () => clk.t });
  const db = await openRaw(onPg() ? s : file);
  try {
    const u1 = await s.createUser('v'), u2 = await s.createUser('v');
    const e1 = 'a@example.com', e2 = 'b@example.com', ip = '203.0.113.9';
    assert.equal(await s.bindEmail(u1.id, e1, 'v2', null, null), true);
    const R = (key, perMinute) => ({ key, max: 100, windowMs: 3600e3, perMinute: !!perMinute });
    // 和 src/server.js 一样的几种 key：一个值、两个值（这个人在第一个位置、在第二个位置）、别人的、全站的
    const rows = [s.rateKey('ev-u', u1.id), s.rateKey('req-old-ue', u1.id, e1), s.rateKey('inq-up', u2.id, u1.id), s.rateKey('req-recover-ie', ip, e1),
      s.rateKey('req-bind-em', e2), s.rateKey('ev-u', u2.id), s.rateKey('req-ip', ip), s.rateKey('code-new-all', 'all')];
    for (const k of rows) { await s.hit([R(k)]); clk.t += 1000; await s.hit([R(k)]); }
    await s.hit([R(s.rateKey('pm-u', u1.id), true), R(s.rateKey('chat-all', 'all'), true), R(s.rateKey('pm-up', u2.id, u1.id), true), R(s.rateKey('pm-e', e1), true)]);
    // 不是 rateKey 写的行（就绪检查的探测那样的）：两种查法都不碰
    await db.run('INSERT INTO rate_events (bucket, at) VALUES (?, ?)', 'ready-probe', 0);
    await db.run('INSERT INTO rate_events (bucket, at) VALUES (?, ?)', 'chat-u:abc', 0);
    for (const table of TABLES) {
      for (const v of [u1.id, u2.id, e1, e2, ip, 'all', 'nobody']) {
        const old = await found(db, table, OLD_WHERE, sha(v));
        assert.deepEqual(await found(db, table, newWhere(db), sha(v)), old, table + '：' + v);
        if (['nobody'].includes(v)) assert.equal(old.length, 0); else if (table === 'rate_events') assert.ok(old.length >= 2);
      }
    }
    const like = async (vs) => { let n = 0; for (const t of TABLES) n += (await db.all('SELECT bucket FROM ' + t + ' WHERE ' + vs.map(() => OLD_WHERE).join(' OR '), ...vs.map(sha))).length; return n; };
    assert.equal((await s.emailFootprint(u1.id, e1)).rate, await like([u1.id, e1]));
    assert.equal((await s.emailFootprint(u1.id, e1)).rate, 11, 'rate_events 4 种 key 各 2 行、rate_minutes 3 行（在第二个位置的也算上，两个都对上的同一行只算一次）');
    // 删号：按账号和邮箱删掉的，正是原来的 LIKE 会删的那些
    const expect = {};
    for (const t of TABLES) { const gone = new Set((await found(db, t, OLD_WHERE, sha(u1.id))).concat(await found(db, t, OLD_WHERE, sha(e1)))); expect[t] = (await buckets(db, t)).filter((b) => !gone.has(b)); }
    await s.deleteUser(u1.id);
    for (const t of TABLES) assert.deepEqual(await buckets(db, t), expect[t], t);
    assert.ok(expect.rate_events.includes(s.rateKey('ev-u', u2.id)) && expect.rate_events.includes(s.rateKey('req-ip', ip)) && expect.rate_events.includes('ready-probe'), '别人的、来源地址的、不是 rateKey 写的都留着');
    assert.equal((await s.emailFootprint(u1.id, e1)).rate, 0);
  } finally { await db.close(); await s.close(); }
});

test('rateKey 只收 1 到 2 个值、前缀不能有冒号；hit 只记 rateKey 生成的样子（索引的式子才和原来的 LIKE 一样）', async () => {
  const s = createStore(':memory:');
  try {
    assert.equal(s.rateKey('req-old-ue', 'u', 'e@example.com'), 'req-old-ue:' + sha('u') + ':' + sha('e@example.com'));
    assert.throws(() => s.rateKey('x', 'a', 'b', 'c'), /1 到 2 个值/);
    assert.throws(() => s.rateKey('x'), /1 到 2 个值/);
    assert.throws(() => s.rateKey('a:b', 'v'), /前缀/);
    for (const key of ['x', 'x:abc', 'x:' + sha('a') + ':' + sha('b') + ':' + sha('c'), 'a:b:' + sha('a'), 'X:' + sha('a')]) {
      await assert.rejects(s.hit([{ key, max: 5, windowMs: 1000 }]), /rateKey/, key);
    }
    assert.equal(await s.hit([{ key: s.rateKey('ok', 'a', 'b'), max: 5, windowMs: 1000 }]), 0);
  } finally { await s.close(); }
});

// 旧版本写的行（升级前的、滚动发布时旧进程写的）：样子和现在一样，只是写的时候库里还没有这几个索引
const oldRows = (uid, other) => [['ev-u:' + sha(uid), T0], ['inq-up:' + sha(other) + ':' + sha(uid), T0 + 1], ['req-old-ue:' + sha(uid) + ':' + sha('a@example.com'), T0 + 2], ['ev-u:' + sha(other), T0 + 3], ['req-ip:' + sha('203.0.113.9'), T0 + 4]];

test('升级（SQLite）：旧库没有这几个索引，打开时补上；旧版本写的限流记录照样按索引找到、删掉；旧版本的备份核对得过', async (t) => {
  if (onPg()) { t.skip('只适用于 SQLite：旧的库文件打开时补索引；PostgreSQL 是 007 号迁移（下一条）'); return; }
  const { DatabaseSync } = require('node:sqlite');
  const { checkFile } = require('../tools/backup');
  const file = tmpDb();
  let s = createStore(file, { clock: () => T0 });
  const u = await s.createUser('v');
  await s.close();
  const db = new DatabaseSync(file);
  for (const n of NEW_INDEXES.concat(['invoices_provider'])) db.exec('DROP INDEX ' + n);
  for (const [b, at] of oldRows(u.id, 'other')) db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)').run(b, at);
  db.prepare('INSERT INTO rate_minutes (bucket, minute, n) VALUES (?, ?, ?)').run('pm-u:' + sha(u.id), 1, 2);
  db.close();
  assert.equal(checkFile(file).ok, true, '旧版本的备份里可以没有这几个索引（lateSql 里的名字）');
  s = createStore(file, { clock: () => T0 });
  try {
    assert.deepEqual(await s.readiness(), { ok: true, failed: [] });
    const d = new DatabaseSync(file, { readOnly: true });
    try {
      const have = new Set(d.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name));
      for (const n of NEW_INDEXES.concat(['invoices_provider'])) assert.ok(have.has(n), '旧库补上了 ' + n);
      const plan = d.prepare('EXPLAIN QUERY PLAN DELETE FROM rate_events WHERE ' + rateHashExprs('instr').map((e) => e + '=?1').join(' OR ')).all().map((r) => r.detail);
      assert.ok(plan.some((x) => /USING INDEX rate_hash1/.test(x)) && plan.some((x) => /USING INDEX rate_hash2/.test(x)), plan.join(' | '));
    } finally { d.close(); }
    await s.deleteUser(u.id);
    const d2 = new DatabaseSync(file, { readOnly: true });
    try {
      assert.deepEqual(d2.prepare('SELECT bucket FROM rate_events ORDER BY at').all().map((r) => r.bucket), ['ev-u:' + sha('other'), 'req-ip:' + sha('203.0.113.9')], '旧版本写的这个账号的三行（第一个、第二个位置）都删了，别人的留着');
      assert.equal(d2.prepare('SELECT COUNT(*) AS n FROM rate_minutes').get().n, 0);
    } finally { d2.close(); }
  } finally { await s.close(); }
});

test('升级（PostgreSQL）：迁移到 006 号的库里旧版本写的限流记录，007 号迁移以后照样按索引找到、删掉（没有库时跳过）', { timeout: 60000 }, async (t) => {
  const pg = await pgTarget();
  if (!pg.url) { t.skip(pg.why); return; }
  const { migrate, MIGRATIONS } = require('../src/pg/migrate');
  const schema = newSchema();
  const uid = crypto.randomUUID();
  try {
    await withClient(pg.url, async (c) => {
      assert.deepEqual(await migrate(c, schema, MIGRATIONS.filter((m) => m.version <= '006')), ['001', '002', '003', '004', '005', '006']);
      await c.query('INSERT INTO "' + schema + '".users (id, token_hash, created_at, consent_version, consent_at, profile, done, plan, auth) VALUES ($1, $2, $3, $4, $3, $5, $6, $6, $7)',
        [uid, sha('t'), new Date(T0).toISOString(), 'v', '{}', '{}', JSON.stringify({ mail: false, cal: false, push: false })]);
      for (const [b, at] of oldRows(uid, 'other')) await c.query('INSERT INTO "' + schema + '".rate_events (bucket, at) VALUES ($1, $2)', [b, at]);
      await c.query('INSERT INTO "' + schema + '".rate_minutes (bucket, minute, n) VALUES ($1, 1, 2)', ['pm-u:' + sha(uid)]);
      assert.deepEqual(await migrate(c, schema), ['007', '008', '009', '010']);
      // 索引能用（空表上规划器本来就选整表扫，关掉整表扫看有没有能用的索引）
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL search_path TO "' + schema + '"'); await c.query('SET LOCAL enable_seqscan = off');
        const plan = JSON.stringify((await c.query('EXPLAIN (FORMAT JSON) DELETE FROM rate_events WHERE ' + rateHashExprs('strpos').map((e) => e + '=$1').join(' OR '), [sha(uid)])).rows[0]['QUERY PLAN']);
        assert.match(plan, /"Index Name":"rate_hash1"/); assert.match(plan, /"Index Name":"rate_hash2"/);
      } finally { await c.query('ROLLBACK'); }
    });
    const s = createStore(null, { backend: 'pg', databaseUrl: pg.url, schema, clock: () => T0 });
    try { await s.deleteUser(uid); } finally { await s.close(); }
    await withClient(pg.url, async (c) => {
      assert.deepEqual((await c.query('SELECT bucket FROM "' + schema + '".rate_events ORDER BY at')).rows.map((r) => r.bucket), ['ev-u:' + sha('other'), 'req-ip:' + sha('203.0.113.9')]);
      assert.equal(Number((await c.query('SELECT COUNT(*) AS n FROM "' + schema + '".rate_minutes')).rows[0].n), 0);
    });
  } finally { try { await dropSchema(pg.url, schema); } catch (e) { /* 库已经停了 */ } }
});
