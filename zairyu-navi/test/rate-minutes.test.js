// 按分钟累计的限流（规则带 perMinute；2026-12-10 负责人同意，现在只有助手的全站限额 chat-all 用，docs/loadtest-2026-12.md 第 4 节）：
// - 记在 rate_minutes（每个 key 每分钟一行），不再一次一行；满了返回要等的秒数，不记；
// - 窗口：分钟号 >= floor((现在 - windowMs) / 60000) 的几行（src/store-common.js 的 rateWaitOf），往严的方向最多偏 1 分钟；要等的秒数等到点正好放行；
// - 别的规则（不带 perMinute）照旧一次一行、按毫秒算；同一次 hit 里有一条满了，两张表都不记；
// - 定期清理删掉整分钟都过了 24 小时的行；删号时按哈希一起删；
// - 升级：旧版本记在 rate_events 里的 chat-all 行按分钟合计抄进 rate_minutes（SQLite 第一次打开、补上这张表时；PostgreSQL 的 006 号迁移），只抄一次、原来的行留着（旧版本数到的不变，24 小时内清理掉），不重复算；
// - 两种存储同一个时钟下返回一样的数字。
// 前几条两种存储都跑（npm test 是 SQLite，npm run test:pg 是 PostgreSQL）；比对两种存储的一条和 PostgreSQL 的迁移一条用 tools/pg-dev.js 的临时库（没有就跳过）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../src/store');
const { openRaw, onPg } = require('./db-helper');
const { pgTarget, stopPg, newSchema, dropSchema, withClient } = require('./pg-helper');

const MIN = 60000, DAY = 864e5;
// 一分钟里的第 20 秒（看得出按分钟取整）
const T0 = Date.parse('2026-12-10T03:00:20Z');
const M0 = Math.floor(T0 / MIN);
const DIRS = [];
const tmpDb = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-rm-')); DIRS.push(d); return path.join(d, 'z.db'); };
test.after(() => { for (const d of DIRS) fs.rmSync(d, { recursive: true, force: true }); stopPg(); });

const minutes = async (db) => (await db.all('SELECT bucket, minute, n FROM rate_minutes ORDER BY bucket, minute')).map((r) => ({ bucket: r.bucket, minute: Number(r.minute), n: Number(r.n) }));
const eventCount = async (db) => Number((await db.get('SELECT COUNT(*) AS n FROM rate_events')).n);

test('按分钟累计：记在 rate_minutes（每分钟一行），到上限返回要等的秒数、不记；peek 只看不记', async () => {
  const file = tmpDb(), clk = { t: T0 };
  const s = createStore(file, { clock: () => clk.t });
  await s.readiness();
  const db = await openRaw(file);
  try {
    const all = [{ key: s.rateKey('chat-all', 'all'), max: 3, windowMs: DAY, perMinute: true }];
    assert.equal(await s.hit(all), 0);
    clk.t = T0 + 10000; assert.equal(await s.hit(all), 0);
    clk.t = T0 + 50000; assert.equal(await s.hit(all), 0); // 下一分钟（03:01:10）
    assert.deepEqual(await minutes(db), [{ bucket: all[0].key, minute: M0, n: 2 }, { bucket: all[0].key, minute: M0 + 1, n: 1 }]);
    assert.equal(await eventCount(db), 0, '不写 rate_events');
    // 满了：最早的那一分钟（03:00）整个离开 24 小时的窗口是第二天 03:01:00，现在 03:01:10，还要 86390 秒
    assert.equal(await s.peek(all), DAY / 1000 - 10);
    assert.equal(await s.hit(all), DAY / 1000 - 10);
    assert.deepEqual((await minutes(db)).map((r) => r.n), [2, 1], '满了不记');
  } finally { await db.close(); await s.close(); }
});

test('按分钟累计：窗口的边界按整分钟（往严的方向偏，最多 1 分钟）；要等的秒数等到点正好放行', async () => {
  const clk = { t: T0 };
  const s = createStore(tmpDb(), { clock: () => clk.t });
  try {
    const r = [{ key: s.rateKey('chat-all', 'all'), max: 2, windowMs: DAY, perMinute: true }];
    assert.equal(await s.hit(r), 0); // 03:00:20
    clk.t = T0 + 10000; assert.equal(await s.hit(r), 0); // 03:00:30
    // 按毫秒算的话第二天 03:00:30 两次都已经离开窗口；按分钟算 03:00 这一分钟要到第二天 03:01:00 才整个离开
    clk.t = T0 + DAY + 10000; assert.equal(await s.peek(r), 30);
    clk.t = M0 * MIN + MIN + DAY - 1; assert.equal(await s.peek(r), 1, '差 1 毫秒也算 1 秒');
    clk.t = M0 * MIN + MIN + DAY; assert.equal(await s.peek(r), 0, '到点放行');
    // 要等的秒数：从被拒的那一刻起等 retry-after 秒正好放行，少等 1 秒还不行
    clk.t = T0 + DAY + 3 * MIN; // 新的一天 03:03:20，窗口里空了
    assert.equal(await s.hit(r), 0); clk.t += 15000; assert.equal(await s.hit(r), 0); // 03:03:20、03:03:35
    clk.t += 7000; // 03:03:42
    const wait = await s.hit(r);
    assert.equal(wait, 86400 + 18, '03:03 整个离开窗口是第二天 03:04:00');
    const at = clk.t;
    clk.t = at + (wait - 1) * 1000; assert.ok(await s.hit(r) > 0);
    clk.t = at + wait * 1000; assert.equal(await s.hit(r), 0);
    // 窗口不是整天的也一样：10 分钟的窗口
    const r10 = [{ key: s.rateKey('pm10', 'x'), max: 1, windowMs: 10 * MIN, perMinute: true }];
    clk.t = T0; assert.equal(await s.hit(r10), 0);
    clk.t = T0 + 10 * MIN; assert.equal(await s.peek(r10), 40, '03:10:20：03:00 这一分钟到 03:11:00 才离开');
    clk.t = (M0 + 11) * MIN; assert.equal(await s.peek(r10), 0);
  } finally { await s.close(); }
});

test('不带 perMinute 的规则照旧一次一行、按毫秒算；同一次 hit 有一条满了两张表都不记；同一个 key 两种规则各记各的', async () => {
  const file = tmpDb(), clk = { t: T0 };
  const s = createStore(file, { clock: () => clk.t });
  await s.readiness();
  const db = await openRaw(file);
  try {
    const own = [{ key: s.rateKey('chat-u', 'u1'), max: 2, windowMs: MIN }];
    const all = [{ key: s.rateKey('chat-all', 'all'), max: 3, windowMs: DAY, perMinute: true }];
    assert.equal(await s.hit(own.concat(all)), 0);
    clk.t += 1000; assert.equal(await s.hit(own.concat(all)), 0);
    clk.t += 1000;
    assert.equal(await s.hit(own.concat(all)), 58, '按行数的规则：最早一行 + 60 秒 - 现在');
    assert.equal(await eventCount(db), 2); assert.equal((await minutes(db))[0].n, 2, '账号的满了，全站的也不记');
    clk.t = T0 + MIN - 1; assert.equal(await s.peek(own), 1, '按毫秒：第一行到 T0 + 60 秒那一刻才离开');
    clk.t = T0 + MIN; assert.equal(await s.peek(own), 0);
    assert.equal(await s.hit(own.concat(all)), 0);
    // 全站满了：账号的也不记
    assert.equal(await s.hit(own.concat(all)) > 0, true);
    assert.equal(await eventCount(db), 3); assert.equal((await minutes(db)).reduce((a, r) => a + r.n, 0), 3);
    // 同一个 key 两种规则：两张表各记一次，每条只数自己那一边
    const k = s.rateKey('both', 'x');
    const both = [{ key: k, max: 5, windowMs: MIN }, { key: k, max: 5, windowMs: DAY, perMinute: true }];
    assert.equal(await s.hit(both), 0);
    assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM rate_events WHERE bucket=?', k)).n), 1);
    assert.equal(Number((await db.get('SELECT n FROM rate_minutes WHERE bucket=?', k)).n), 1);
  } finally { await db.close(); await s.close(); }
});

test('定期清理删掉整分钟都过了 24 小时的行（边界那一分钟留着）；删号时按哈希一起删，emailFootprint 算进去', async () => {
  const file = tmpDb(), clk = { t: T0 };
  const s = createStore(file, { clock: () => clk.t });
  await s.readiness();
  const db = await openRaw(file);
  try {
    const all = [{ key: s.rateKey('chat-all', 'all'), max: 100, windowMs: DAY, perMinute: true }];
    await s.hit(all); clk.t = T0 + MIN; await s.hit(all); clk.t = T0 + 2 * MIN; await s.hit(all);
    // 现在往前 24 小时那一刻落在 M0 + 1 那一分钟里：M0 整个过了 24 小时，删掉；M0 + 1 还在窗口里，留着
    clk.t = (M0 + 1) * MIN + DAY + 5000;
    assert.equal(await s.peek([Object.assign({}, all[0], { max: 2 })]), 55, '窗口里还有 M0 + 1、M0 + 2 两分钟');
    await s.purgeExpired();
    assert.deepEqual((await minutes(db)).map((r) => r.minute), [M0 + 1, M0 + 2]);
    assert.equal(await s.peek([Object.assign({}, all[0], { max: 2 })]), 55, '清理不改变窗口里数到的');
    // 按账号按分钟记的（现在没有这样的规则，机制是通用的）：删号时一起删
    const u = await s.createUser('v');
    const mine = [{ key: s.rateKey('pm-u', u.id), max: 9, windowMs: DAY, perMinute: true }, { key: s.rateKey('row-u', u.id), max: 9, windowMs: DAY }];
    assert.equal(await s.hit(mine), 0);
    assert.equal((await s.emailFootprint(u.id, null)).rate, 2, 'rate_events 一行加 rate_minutes 一行');
    await s.deleteUser(u.id);
    assert.equal((await s.emailFootprint(u.id, null)).rate, 0);
    assert.deepEqual((await minutes(db)).map((r) => r.bucket), [all[0].key, all[0].key], '全站的 chat-all 不受删号影响');
  } finally { await db.close(); await s.close(); }
});

// 一串操作：时钟在 26 个小时里走，每一步记下返回值（两种存储比对）
async function sweep(s, clk) {
  const out = [];
  const all = [{ key: s.rateKey('chat-all', 'all'), max: 7, windowMs: DAY, perMinute: true }];
  const own = [{ key: s.rateKey('chat-u', 'u'), max: 4, windowMs: 10 * MIN }, { key: s.rateKey('chat-ip', 'ip'), max: 6, windowMs: 3600e3 }];
  const short = [{ key: s.rateKey('pm', 's'), max: 2, windowMs: 3 * MIN + 7000, perMinute: true }];
  let x = 12345;
  const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  for (let i = 0; i < 160; i++) {
    clk.t += Math.floor(rnd() * (i % 9 === 0 ? 3 * 3600e3 : 4 * MIN));
    out.push([i, 'hit', await s.hit(own.concat(all))]);
    out.push([i, 'peek', await s.peek(all), await s.peek(own)]);
    out.push([i, 'short', await s.hit(short)]);
    if (i % 25 === 24) { await s.purgeExpired(); out.push([i, 'purge', await s.peek(all), await s.peek(short)]); }
  }
  return out;
}

test('两种存储同一个时钟下返回一样的数字（PostgreSQL 那一半没有库时跳过）', { timeout: 60000 }, async (t) => {
  const run = async (make) => { const clk = { t: T0 }; const s = make(() => clk.t); try { return await sweep(s, clk); } finally { await s.close(); } };
  const lite = await run((clock) => createStore(':memory:', { backend: 'sqlite', clock }));
  assert.ok(lite.some((r) => r[1] === 'hit' && r[2] > 0) && lite.some((r) => r[1] === 'hit' && r[2] === 0), '有放行也有被拒');
  const pg = await pgTarget();
  if (!pg.url) { t.skip(pg.why); return; }
  const schema = newSchema();
  try {
    const pgl = await run((clock) => createStore(null, { backend: 'pg', databaseUrl: pg.url, schema, clock }));
    assert.deepStrictEqual(pgl, lite);
  } finally { try { await dropSchema(pg.url, schema); } catch (e) { /* 库已经停了 */ } }
});

// 升级前（旧版本）rate_events 里的行：chat-all 两分钟 5 行、一行负的时刻（看向下取整），别的限流两行（包括前缀相近、不该抄的）
const CHAT = 'chat-all:' + require('node:crypto').createHash('sha256').update('all').digest('hex');
const OLD_ROWS = [[CHAT, T0], [CHAT, T0 + 1000], [CHAT, T0 + 39000], [CHAT, T0 + 40000], [CHAT, T0 + 100000], [CHAT, -30000], ['chat-u:abc', T0], ['chat-all-x:abc', T0]];
const COPIED = [{ bucket: CHAT, minute: -1, n: 1 }, { bucket: CHAT, minute: M0, n: 3 }, { bucket: CHAT, minute: M0 + 1, n: 1 }, { bucket: CHAT, minute: M0 + 2, n: 1 }];
const OLD_BUCKETS = OLD_ROWS.map((r) => r[0]).sort();
// 旧版本的代码数 chat-all 的那一句（改之前的 peek，原样）：升级以后滚动发布时还在跑的旧进程、回滚回去的旧镜像都这样数
const OLD_PEEK = 'SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_events WHERE bucket=? AND at>?';

test('升级（SQLite）：旧库没有 rate_minutes，第一次打开时把 chat-all 的行按分钟合计抄过去，原来的行留着（旧版本数到的不变），24 小时内清理掉；以后打开不再抄', async (t) => {
  if (onPg()) { t.skip('只适用于 SQLite：旧的库文件打开时补表；PostgreSQL 是 006 号迁移（下一条）'); return; }
  const { DatabaseSync } = require('node:sqlite');
  const { checkFile } = require('../tools/backup');
  const file = tmpDb();
  createStore(file).close();
  const db = new DatabaseSync(file);
  db.exec('DROP TABLE rate_minutes');
  for (const [b, at] of OLD_ROWS) db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)').run(b, at);
  db.close();
  assert.equal(checkFile(file).ok, true, '旧版本的备份里可以没有 rate_minutes（lateSql 里的名字）');
  const clk = { t: T0 + 2 * MIN };
  const open = () => createStore(file, { clock: () => clk.t });
  const look = () => { const d = new DatabaseSync(file, { readOnly: true }); try { return { m: d.prepare('SELECT bucket, minute, n FROM rate_minutes ORDER BY bucket, minute').all().map((r) => ({ ...r })), ev: d.prepare('SELECT bucket FROM rate_events ORDER BY bucket').all().map((r) => r.bucket) }; } finally { d.close(); } };
  const oldPeek = () => { const d = new DatabaseSync(file, { readOnly: true }); try { return { ...d.prepare(OLD_PEEK).get(CHAT, clk.t - DAY) }; } finally { d.close(); } };
  const before = oldPeek();
  assert.deepEqual(before, { n: 5, first: T0 });
  let s = open();
  const rule = [{ key: CHAT, max: 5, windowMs: DAY, perMinute: true }];
  assert.ok(await s.peek(rule) > 0, '抄过来的 5 次照样算（负的那一行早就过了窗口）');
  await s.close();
  assert.deepEqual(look(), { m: COPIED, ev: OLD_BUCKETS }, '只抄不删');
  assert.deepEqual(oldPeek(), before, '旧版本（滚动发布时还在跑的、回滚回去的）数到的 chat-all 和升级前一样，不会从零数起');
  // 以后再打开：表已经有了，不再抄（和 PostgreSQL 的 006 号迁移只跑一次一样）；旧版本后来写的 chat-all 行新版本不算
  const d2 = new DatabaseSync(file);
  d2.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)').run(CHAT, T0 + 3 * MIN);
  d2.close();
  s = open(); await s.close();
  assert.deepEqual(look().m, COPIED, '再打开一次不重复算');
  // 留下的 chat-all 行新版本不读，定期清理照旧删 24 小时以前的
  clk.t = T0 + 3 * MIN + DAY + 1;
  s = open();
  try {
    await s.purgeExpired();
    assert.deepEqual(look().ev, [], 'rate_events 里 24 小时以前的都清掉了（包括留下的 chat-all 行）');
  } finally { await s.close(); }
});

test('升级（PostgreSQL）：006 号迁移把 chat-all 的行按分钟合计抄过去（和 SQLite 抄出来的一样），原来的行留着（旧版本数到的不变）；再迁移一次什么都不做（没有库时跳过）', { timeout: 60000 }, async (t) => {
  const pg = await pgTarget();
  if (!pg.url) { t.skip(pg.why); return; }
  const { migrate, MIGRATIONS } = require('../src/pg/migrate');
  const schema = newSchema();
  const clk = { t: T0 + 2 * MIN };
  try {
    await withClient(pg.url, async (c) => {
      const oldPeek = async () => { const r = (await c.query(OLD_PEEK.replace('bucket=?', 'bucket=$1').replace('at>?', 'at>$2').replace('rate_events', '"' + schema + '".rate_events'), [CHAT, clk.t - DAY])).rows[0]; return { n: Number(r.n), first: Number(r.first) }; };
      assert.deepEqual(await migrate(c, schema, MIGRATIONS.filter((m) => m.version < '006')), ['001', '002', '003', '004', '005']);
      for (const [b, at] of OLD_ROWS) await c.query('INSERT INTO "' + schema + '".rate_events (bucket, at) VALUES ($1, $2)', [b, at]);
      const before = await oldPeek();
      assert.deepEqual(before, { n: 5, first: T0 });
      assert.deepEqual(await migrate(c, schema, MIGRATIONS.filter((m) => m.version <= '006')), ['006']);
      const m = (await c.query('SELECT bucket, minute, n FROM "' + schema + '".rate_minutes ORDER BY bucket, minute')).rows.map((r) => ({ bucket: r.bucket, minute: Number(r.minute), n: Number(r.n) }));
      assert.deepEqual(m, COPIED);
      assert.deepEqual((await c.query('SELECT bucket FROM "' + schema + '".rate_events ORDER BY bucket')).rows.map((r) => r.bucket), OLD_BUCKETS, '只抄不删（迁移只加不删）');
      assert.deepEqual(await oldPeek(), before, '旧版本（滚动发布时还在跑的、回滚回去的）数到的 chat-all 和升级前一样，不会从零数起');
      assert.deepEqual(await migrate(c, schema, MIGRATIONS.filter((m) => m.version <= '006')), []);
      assert.equal(Number((await c.query('SELECT SUM(n) AS n FROM "' + schema + '".rate_minutes')).rows[0].n), 6);
    });
    const s = createStore(null, { backend: 'pg', databaseUrl: pg.url, schema, clock: () => clk.t });
    try {
      assert.ok(await s.peek([{ key: CHAT, max: 5, windowMs: DAY, perMinute: true }]) > 0, '抄过来的 5 次照样算');
      assert.equal(await s.peek([{ key: CHAT, max: 6, windowMs: DAY, perMinute: true }]), 0, '留在 rate_events 的不重复算');
      clk.t = T0 + 2 * MIN + DAY + 1;
      await s.purgeExpired();
      await withClient(pg.url, async (c) => assert.equal(Number((await c.query('SELECT COUNT(*) AS n FROM "' + schema + '".rate_events')).rows[0].n), 0, '留下的 chat-all 行 24 小时内清掉'));
    } finally { await s.close(); }
  } finally { try { await dropSchema(pg.url, schema); } catch (e) { /* 库已经停了 */ } }
});
