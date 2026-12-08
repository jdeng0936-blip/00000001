// PostgreSQL 版存储（src/store-pg.js）自己的几件事：选哪种存储的规则、连接设置、不泄露密码、迁移（版本、校验值、advisory lock）、就绪检查。
// 两种存储返回值一样的比对在 test/store-parity.test.js。要库的几条在没有 PostgreSQL 时跳过（见 test/pg-helper.js）。
const test = require('node:test');
const assert = require('node:assert');
const { createStore, createSqliteStore, storeKind } = require('../src/store');
const { pgConfig, redactUrl, redactText, secretsOf, tlsProblem, schemaFor } = require('../src/store-pg');
const { migrate, loadMigrations, MIGRATIONS, LATEST, SCHEMA_NAMES } = require('../src/pg/migrate');
const { pgTarget, stopPg, newSchema, withClient, dropSchema } = require('./pg-helper');

test('选存储：没有 DATABASE_URL 用 SQLite；有就用 PostgreSQL；临时库（没给文件）仍是 SQLite，除非 PG_TEST_SCHEMAS=1；backend 可以强制', () => {
  assert.equal(storeKind('/x/a.db', {}, {}), 'sqlite');
  assert.equal(storeKind('/x/a.db', {}, { DATABASE_URL: 'postgres://h/db' }), 'pg');
  assert.equal(storeKind(null, {}, { DATABASE_URL: 'postgres://h/db' }), 'sqlite', 'eval 每题一个临时库，不写进正式库');
  assert.equal(storeKind(':memory:', {}, { DATABASE_URL: 'postgres://h/db' }), 'sqlite');
  assert.equal(storeKind(':memory:', {}, { DATABASE_URL: 'postgres://h/db', PG_TEST_SCHEMAS: '1' }), 'pg');
  assert.equal(storeKind('/x/a.db', { databaseUrl: 'postgres://h/db' }, {}), 'pg');
  assert.equal(storeKind('/x/a.db', { backend: 'sqlite' }, { DATABASE_URL: 'postgres://h/db' }), 'sqlite');
  assert.equal(storeKind(null, { backend: 'pg' }, {}), 'pg');
  assert.throws(() => storeKind(null, { backend: 'mysql' }, {}), /sqlite 或 pg/);
  const s = createStore(':memory:'); assert.equal(s.backend, storeKind(':memory:', {}, process.env), '没给 backend 时按环境变量选'); s.close();
  assert.equal(typeof createSqliteStore, 'function');
});

test('TLS：连的不是本机时必须 sslmode=verify-full；本机、unix socket、compose 里的 postgres 不要求；PG_ALLOW_INSECURE=1 才放过；CA 文件要在、不是空的', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const remote = 'postgres://app:pw@db.example.internal:5432/zairyu';
  for (const q of ['', '?sslmode=disable', '?sslmode=no-verify', '?sslmode=require', '?sslmode=prefer', '?sslmode=verify-ca', '?ssl=true']) {
    const why = tlsProblem(remote + q, {});
    assert.match(String(why), /sslmode=verify-full/, q || '没写 sslmode');
    assert.ok(!why.includes('pw@') && !why.includes('db.example.internal'), '说明里不带连接串：' + why);
  }
  assert.equal(tlsProblem(remote + '?sslmode=verify-full', {}), null);
  assert.equal(tlsProblem('postgres://app:pw@db.example.internal/zairyu?uselibpqcompat=true&sslmode=verify-full', {}), null);
  for (const u of ['postgres://postgres@127.0.0.1:5432/zairyu', 'postgres://postgres@localhost/zairyu', 'postgres://u@[::1]:5432/z', 'postgres://zairyu:pw@postgres:5432/zairyu?sslmode=disable', 'postgresql:///zn?host=/var/run/postgresql', 'postgresql:///zn']) {
    assert.equal(tlsProblem(u, {}), null, u);
  }
  assert.match(String(tlsProblem('postgresql:///zn', { PGHOST: 'db.example.internal' })), /verify-full/, '主机来自 PGHOST 时也查');
  assert.equal(tlsProblem(remote, { PG_ALLOW_INSECURE: '1' }), null);
  assert.match(String(tlsProblem('mysql://x@h/db', {})), /postgres:\/\//);
  // sslrootcert：文件不在、是空的（compose 没设 DB_CA_FILE 时挂进来的 /dev/null）都报
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-ca-'));
  try {
    const empty = path.join(dir, 'empty.pem'), ca = path.join(dir, 'ca.pem');
    fs.writeFileSync(empty, ''); fs.writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
    assert.match(String(tlsProblem(remote + '?sslmode=verify-full&sslrootcert=' + path.join(dir, 'none.pem'), {})), /CA 文件不存在/);
    assert.match(String(tlsProblem(remote + '?sslmode=verify-full&sslrootcert=' + empty, {})), /CA 文件是空的/);
    assert.match(String(tlsProblem(remote + '?sslmode=verify-full&sslrootcert=/dev/null', {})), /CA 文件是空的.*DB_CA_FILE/);
    assert.equal(tlsProblem(remote + '?sslmode=verify-full&sslrootcert=' + ca, {}), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  // store、pg-boss、迁移工具都在连库之前拒绝（报一行原因，不带密码）
  assert.throws(() => createStore(null, { backend: 'pg', databaseUrl: remote, env: {} }), (e) => /verify-full/.test(e.message) && !e.message.includes('pw@'));
  const r = require('node:child_process').spawnSync(process.execPath, [require('node:path').join(__dirname, '..', 'tools', 'db-migrate.js')], { env: Object.assign({}, process.env, { DATABASE_URL: remote + '?sslmode=require', PG_ALLOW_INSECURE: '' }), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1); assert.match(r.stderr, /^迁移失败：.*verify-full/); assert.ok(!r.stderr.includes('pw@'));
});

test('tools/pg-dev.js 的临时库：max_connections 默认 100（和 CI 的服务容器一样），PG_DEV_MAX_CONNECTIONS 可以改', () => {
  const { maxConnectionsOf } = require('../tools/pg-dev');
  assert.equal(maxConnectionsOf({}), 100);
  assert.equal(maxConnectionsOf({ PG_DEV_MAX_CONNECTIONS: '300' }), 300);
  for (const v of ['5', 'x', '1.5']) assert.throws(() => maxConnectionsOf({ PG_DEV_MAX_CONNECTIONS: v }), /PG_DEV_MAX_CONNECTIONS/);
});

test('连接设置：PG_POOL_MAX 默认 10、有范围；几个超时有默认值、写错了报一行原因；PG_MIGRATE=0 关掉打开时的迁移', () => {
  const d = pgConfig({});
  assert.deepEqual(d, { poolMax: 10, statementTimeoutMs: 15000, idleTxTimeoutMs: 30000, lockTimeoutMs: 10000, connectTimeoutMs: 10000, migrate: true });
  assert.equal(pgConfig({ PG_POOL_MAX: '25' }).poolMax, 25);
  for (const v of ['0', '201', '1.5', 'x']) assert.throws(() => pgConfig({ PG_POOL_MAX: v }), /PG_POOL_MAX/);
  assert.throws(() => pgConfig({ PG_STATEMENT_TIMEOUT_MS: '5' }), /PG_STATEMENT_TIMEOUT_MS/);
  assert.equal(pgConfig({ PG_MIGRATE: '0' }).migrate, false);
  assert.equal(schemaFor(null, {}, {}), 'public');
  assert.equal(schemaFor(null, {}, { PG_SCHEMA: 'zairyu' }), 'zairyu');
  assert.throws(() => schemaFor(null, {}, { PG_SCHEMA: 'a;drop' }), /PG_SCHEMA/);
  assert.match(schemaFor(null, {}, { PG_TEST_SCHEMAS: '1' }), /^zt_[a-f0-9]{20}$/);
  assert.equal(schemaFor('/x/a.db', {}, { PG_TEST_SCHEMAS: '1' }), schemaFor('/x/a.db', {}, { PG_TEST_SCHEMAS: '1' }), '同一个文件同一个 schema');
});

test('DATABASE_URL 里的密码不出现在说明和错误里', async () => {
  assert.equal(redactUrl('postgres://app:p%40ss-w0rd@db.example.com:5432/zairyu?sslmode=verify-full'), 'postgres://app:***@db.example.com:5432/zairyu?sslmode=verify-full');
  assert.equal(redactText('password authentication failed: p@ss-w0rd', ['p@ss-w0rd']), 'password authentication failed: ***');
  assert.equal(redactUrl('postgres://db.example.com/zairyu'), 'postgres://db.example.com/zairyu');
  // pg 也认查询参数里的密码（?password=…）：两种写法都要遮住（审查 2026-12-08：以前 tools/pg-dev.js 原样打印）
  assert.equal(redactUrl('postgres://app@db.example/zn?password=hunter2&sslmode=verify-full'), 'postgres://app@db.example/zn?password=***&sslmode=verify-full');
  assert.equal(redactUrl('postgresql:///zn?host=/tmp&user=app&password=hunter2'), 'postgresql:///zn?host=/tmp&user=app&password=***');
  assert.equal(redactUrl('postgres://app@h/zn?PASSWORD=p%40ss%2Fw'), 'postgres://app@h/zn?PASSWORD=***');
  const qs = secretsOf('postgres://app@h/zn?password=p%40ss%2Fw');
  assert.ok(qs.includes('p@ss/w') && qs.includes('p%40ss%2Fw'), JSON.stringify(qs));
  assert.equal(redactText('password authentication failed for p@ss/w', qs), 'password authentication failed for ***');
  for (const u of ['postgres://app@127.0.0.1:1/zn?password=hunter2', 'postgres://app:hunter3@127.0.0.1:1/zn?password=hunter2']) {
    const r = require('node:child_process').spawnSync(process.execPath, [require('node:path').join(__dirname, '..', 'tools', 'pg-dev.js')], { env: Object.assign({}, process.env, { DATABASE_URL: u }), encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /已经设了 DATABASE_URL/);
    assert.ok(!/hunter[23]/.test(r.stdout + r.stderr), 'pg-dev 打印的连接串里没有密码：' + r.stdout);
  }
  // 连不上的库：每个方法都报连不上（不带密码），就绪检查不过，close 照常结束
  const url = 'postgres://app:Sup3rSecretPw@127.0.0.1:1/zairyu';
  const s = createStore(null, { backend: 'pg', databaseUrl: url, schema: 'public', env: { PG_CONNECT_TIMEOUT_MS: '2000' } });
  const e = await s.getUser('x').then(() => null, (err) => err);
  assert.ok(e, '连不上要报错');
  assert.ok(!String(e.message).includes('Sup3rSecretPw') && !String(e.stack).includes('Sup3rSecretPw'), e.message);
  assert.deepEqual(await s.readiness(), { ok: false, failed: ['readable'] });
  await s.close();
});

test('两种存储的接口一样：同样的方法名，同步的只有 rateKey、configureListing、schemaNames', async () => {
  const a = createStore(':memory:', { backend: 'sqlite' });
  const b = createStore(null, { backend: 'pg', databaseUrl: 'postgres://u@127.0.0.1:1/x', schema: 'public', env: { PG_CONNECT_TIMEOUT_MS: '1000' } });
  try {
    const keys = (s) => Object.keys(s).filter((k) => k !== 'backend').sort();
    assert.deepEqual(keys(b), keys(a));
    for (const k of keys(a)) assert.equal(typeof b[k], typeof a[k], k);
    assert.equal(a.backend, 'sqlite'); assert.equal(b.backend, 'pg');
    assert.deepEqual(b.schemaNames(), a.schemaNames(), '表和索引的名字、先后一样');
    assert.equal(b.rateKey('x', 'y'), a.rateKey('x', 'y'));
    const p = b.getUser('x'); assert.ok(p && typeof p.then === 'function'); await p.catch(() => {});
  } finally { a.close(); await b.close(); }
});

test('迁移文件：编号连续、建表语句里的名字和 SQLite 一样、没有 SQLite 专用的写法', () => {
  assert.ok(MIGRATIONS.length >= 1);
  MIGRATIONS.forEach((m, i) => assert.equal(m.version, String(i + 1).padStart(3, '0'), m.file));
  assert.equal(LATEST, MIGRATIONS[MIGRATIONS.length - 1].version);
  const lite = createStore(':memory:', { backend: 'sqlite' });
  assert.deepEqual(SCHEMA_NAMES, lite.schemaNames()); lite.close();
  for (const m of MIGRATIONS) assert.doesNotMatch(m.sql.replace(/^--.*$/mg, ''), /AUTOINCREMENT|INSERT OR|PRAGMA|sqlite_master|\browid\b|DATETIME\(|IF NOT EXISTS/i, m.file);
  // 按账号的表都有指向 users 的外键（删号兜底）；email_challenges、audit 不加（见 001_init.sql 的说明）
  const sql = MIGRATIONS.map((m) => m.sql).join('\n');
  for (const t of ['chat_history', 'events', 'inquiries', 'sessions', 'user_emails', 'outbox', 'reminder_sends', 'form_drafts', 'form_pending', 'done_log', 'ledger_items', 'exam_plans', 'exam_results', 'ai_user_spend']) {
    assert.match(sql, new RegExp('CREATE TABLE ' + t + ' \\([^;]*user_id TEXT COLLATE "C"[^,]*REFERENCES users \\(id\\) ON DELETE CASCADE'), t);
  }
});

test('PostgreSQL：迁移只做一次（几个进程同时打开也一样）、改过的迁移文件拒绝、PG_MIGRATE=0 时不建表、就绪检查看表和索引', { timeout: 60000 }, async (t) => {
  const pg = await pgTarget();
  if (!pg.url) { t.skip(pg.why); return; }
  const schema = newSchema();
  try {
    // PG_MIGRATE=0：不建表，就绪检查报没迁移
    const off = createStore(null, { backend: 'pg', databaseUrl: pg.url, schema, env: { PG_MIGRATE: '0' } });
    const r0 = await off.readiness();
    assert.equal(r0.ok, false); assert.ok(r0.failed.includes('migrations'), r0.failed.join());
    await off.close();
    // 三个 store 同时打开（像网页进程和两个定时任务）：只迁移一次
    const ss = [0, 1, 2].map(() => createStore(null, { backend: 'pg', databaseUrl: pg.url, schema }));
    const rs = await Promise.all(ss.map((s) => s.readiness()));
    for (const r of rs) assert.deepEqual(r, { ok: true, failed: [] });
    const u = await ss[0].createUser('v');
    assert.equal((await ss[1].getUser(u.id)).id, u.id, '几个 store 用的是同一份数据');
    await Promise.all(ss.map((s) => s.close()));
    const rows = await withClient(pg.url, (c) => c.query('SELECT version, name FROM "' + schema + '".schema_migrations ORDER BY version'));
    assert.deepEqual(rows.rows, MIGRATIONS.map((m) => ({ version: m.version, name: m.name })));
    // 再迁移一次什么都不做；迁移文件改过（校验值对不上）就报错
    await withClient(pg.url, async (c) => {
      assert.deepEqual(await migrate(c, schema), []);
      const changed = loadMigrations().map((m, i) => (i === 0 ? Object.assign({}, m, { checksum: 'x' }) : m));
      await assert.rejects(migrate(c, schema, changed), /校验值对不上/);
    });
    // 少了一个索引：就绪检查报没迁移
    await withClient(pg.url, (c) => c.query('DROP INDEX "' + schema + '".inquiries_last'));
    const s = createStore(null, { backend: 'pg', databaseUrl: pg.url, schema });
    assert.deepEqual(await s.readiness(), { ok: false, failed: ['migrations'] });
    assert.ok(await s.getUser(u.id), '数据还在');
    await s.close();
    // 连接带着 application_name（排查时在 pg_stat_activity 里认得出）；超时设置生效见下一条
    const s2 = createStore(null, { backend: 'pg', databaseUrl: pg.url, schema, env: { PG_STATEMENT_TIMEOUT_MS: '1234', PG_IDLE_TX_TIMEOUT_MS: '4321', PG_LOCK_TIMEOUT_MS: '99' } });
    await s2.readiness();
    const act = await withClient(pg.url, (c) => c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name='zairyu-navi' AND datname=current_database()"));
    assert.ok(act.rows[0].n >= 1, '连接带着 application_name');
    await s2.close();
  } finally {
    await dropSchema(pg.url, schema);
  }
});

// SQLite 那边“旧的库文件打开时补表、补列”的几条（auth-email、state-version、server-forms、phase0、ops）在 PostgreSQL 上跳过，换成这一条：
// PostgreSQL 没有旧库，表结构的变化都是新编号的迁移，要证明的是“已有数据的库再打开、再迁移，数据不变；新的迁移在已有数据上执行”。
test('PostgreSQL：已有数据的库再打开不重建、数据和令牌不变；新编号的迁移在已有数据上执行、只执行一次；库比代码新仍就绪，比代码旧不就绪', { timeout: 60000 }, async (t) => {
  const pg = await pgTarget();
  if (!pg.url) { t.skip(pg.why); return; }
  const schema = newSchema();
  const open = () => createStore(null, { backend: 'pg', databaseUrl: pg.url, schema });
  try {
    let s = open();
    const u = await s.createUser('v');
    await s.bindEmail(u.id, 'old@example.com', 'v');
    await s.addEvent(u.id, { type: 'move', date: '2026-12-01', note: '旧的备注' });
    await s.close();
    const at = async () => (await withClient(pg.url, (c) => c.query('SELECT version, applied_at FROM "' + schema + '".schema_migrations ORDER BY version'))).rows;
    const before = await at();
    // 再打开：不重做迁移（执行时间不变），账号、令牌、邮箱、事件都在
    s = open();
    assert.deepEqual(await s.readiness(), { ok: true, failed: [] });
    assert.deepEqual(await at(), before, '已经做过的迁移不再执行');
    assert.ok(await s.checkToken(u.id, u.token), '原来的令牌照常能用');
    assert.equal((await s.getEmail(u.id)).email, 'old@example.com');
    assert.equal((await s.listEvents(u.id))[0].note, '旧的备注');
    await s.close();
    // 以后的 002：在已有数据上加一列、给旧行填值（这里用一个只在测试里的迁移，不写进 src/pg）
    const next = String(MIGRATIONS.length + 1).padStart(3, '0');
    const extra = { version: next, name: 'test_extra', file: next + '_test_extra.sql', sql: "ALTER TABLE users ADD COLUMN zz_extra TEXT COLLATE \"C\";\nUPDATE users SET zz_extra='filled';", checksum: 'test-' + next };
    await withClient(pg.url, async (c) => {
      await c.query('SET search_path TO "' + schema + '"');
      assert.deepEqual(await migrate(c, schema, MIGRATIONS.concat([extra])), [next], '只执行新的那一号');
      assert.deepEqual(await migrate(c, schema, MIGRATIONS.concat([extra])), [], '再跑一次什么都不做');
      assert.deepEqual((await c.query('SELECT id, zz_extra FROM "' + schema + '".users')).rows, [{ id: u.id, zz_extra: 'filled' }], '旧的行也有了新列的值');
    });
    // 库比现在的代码新（滚动发布：先跑了下一版的迁移，旧版本的进程还在）：照常就绪、照常读写
    s = open();
    assert.deepEqual(await s.readiness(), { ok: true, failed: [] });
    assert.equal((await s.getUser(u.id)).id, u.id);
    assert.ok((await s.createUser('v')).id);
    // 库比代码旧（少做了最新的一号）：不就绪
    await withClient(pg.url, (c) => c.query('DELETE FROM "' + schema + '".schema_migrations WHERE version IN ($1, $2)', [next, LATEST]));
    assert.deepEqual(await s.readiness(), { ok: false, failed: ['migrations'] });
    await s.close();
  } finally {
    await dropSchema(pg.url, schema);
  }
});

test('PostgreSQL：连接的超时设置生效（语句超时、事务里空闲超时）；连接在事务中途被断开时进程不崩，连接池换新连接；关掉之后不能再用', { timeout: 60000 }, async (t) => {
  const pg = await pgTarget();
  if (!pg.url) { t.skip(pg.why); return; }
  const schema = newSchema();
  const s = createStore(null, { backend: 'pg', databaseUrl: pg.url, schema, testTx: true, env: { PG_STATEMENT_TIMEOUT_MS: '300', PG_IDLE_TX_TIMEOUT_MS: '1000' } });
  try {
    await s.readiness();
    // 语句超过 statement_timeout 被取消（57014）
    const e1 = await s._testTx((tx) => tx._q('SELECT pg_sleep(2)')).then(() => null, (e) => e);
    assert.equal(e1 && e1.code, '57014');
    // 事务开着却不做事超过 idle_in_transaction_session_timeout：连接被断开，事务回滚，之后照常能用
    const u = await s.createUser('v');
    const e2 = await s._testTx(async (tx) => { await tx.addEvent(u.id, { type: 'move', date: '2026-12-01' }); await new Promise((ok) => setTimeout(ok, 1600)); await tx._q('SELECT 1'); }).then(() => null, (e) => e);
    assert.ok(e2, '空闲太久的事务要失败');
    assert.equal(await s.countEvents(u.id), 0, '回滚了');
    assert.equal(typeof await s.addEvent(u.id, { type: 'move', date: '2026-12-02' }), 'string', '连接池换了新连接，照常能用');
    await s.close();
    await assert.rejects(s.getUser(u.id), '关掉之后连接池不再给连接');
  } finally {
    await s.close();
    await dropSchema(pg.url, schema);
  }
});

test.after(() => stopPg());
