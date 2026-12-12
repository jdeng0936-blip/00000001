// tools/db-bootstrap.js：托管 PG 建好以后用管理员账号建 migrator、app 两个账号和库（docs/ops.md 11.1、第 12 节）。
// 前半不连库（SCRAM 校验值按 pg 自己的客户端握手核一遍、连接串的检查）；后半要 PostgreSQL（没有时跳过，见 test/pg-helper.js）：
// 用一个不是超级用户、只有 CREATEROLE 和 CREATEDB 的管理员账号（和 RDS 的主账号一样不是真正的超级用户）建账号和库，重跑一次，
// 再按 11.4 用 migrator 跑 db-migrate（带 app 的 PGBOSS_MIGRATE_URL），最后用 app 账号（PG_MIGRATE=0）开 store 读写。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sasl = require('pg/lib/crypto/sasl');
const { scramVerifier, configOf } = require('../tools/db-bootstrap');
const { pgTarget, stopPg, withClient } = require('./pg-helper');

const ROOT = path.join(__dirname, '..');
test.after(() => stopPg());

// 扮演服务器：拿校验值和 pg 的客户端（node_modules/pg/lib/crypto/sasl.js）走一遍 SCRAM-SHA-256 握手，双方都要认对方
async function handshake(verifier, password) {
  const m = /^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):(.+)$/.exec(verifier);
  assert.ok(m, verifier);
  const [iter, salt, storedKey, serverKey] = [Number(m[1]), m[2], Buffer.from(m[3], 'base64'), Buffer.from(m[4], 'base64')];
  const session = sasl.startSession(['SCRAM-SHA-256']);
  const nonce = session.clientNonce + crypto.randomBytes(12).toString('base64');
  const serverFirst = 'r=' + nonce + ',s=' + salt + ',i=' + iter;
  await sasl.continueSession(session, password, serverFirst);
  const final = session.response; // c=biws,r=…,p=…
  const proof = Buffer.from(/,p=(.+)$/.exec(final)[1], 'base64');
  const authMessage = 'n=*,r=' + session.clientNonce + ',' + serverFirst + ',' + final.replace(/,p=.+$/, '');
  const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
  const clientKey = Buffer.from(proof.map((b, i) => b ^ hmac(storedKey, authMessage)[i]));
  const clientOk = crypto.createHash('sha256').update(clientKey).digest().equals(storedKey);
  let serverOk = true;
  try { sasl.finalizeSession(session, 'v=' + hmac(serverKey, authMessage).toString('base64')); } catch (e) { serverOk = false; }
  return { clientOk, serverOk };
}

test('SCRAM-SHA-256 校验值：格式和 PostgreSQL 的 rolpassword 一样，pg 的客户端用对的密码能握手成功，错的不行', async () => {
  const pw = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
  const v = scramVerifier(pw);
  assert.match(v, /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/);
  assert.notEqual(scramVerifier(pw), v, '每次的盐不一样');
  assert.ok(!v.includes(pw));
  assert.deepEqual(await handshake(v, pw), { clientOk: true, serverOk: true });
  assert.deepEqual(await handshake(v, pw + 'x'), { clientOk: false, serverOk: false });
  // 给定盐和次数时结果固定
  const salt = Buffer.alloc(16, 7);
  assert.equal(scramVerifier(pw, { salt }), scramVerifier(pw, { salt }));
});

test('连接串的检查：两个不同的账号、同一台机器和库、密码够长只用安全的字符；连的不是本机时都要 verify-full', () => {
  const pw1 = 'm'.repeat(24), pw2 = 'a'.repeat(24);
  const base = { ADMIN_URL: 'postgres://admin@127.0.0.1:5432/postgres', MIGRATOR_URL: 'postgres://migrator:' + pw1 + '@127.0.0.1:5432/zairyu', APP_DATABASE_URL: 'postgres://app:' + pw2 + '@127.0.0.1:5432/zairyu' };
  const c = configOf(base);
  assert.equal(c.database, 'zairyu'); assert.equal(c.mig.user, 'migrator'); assert.equal(c.app.user, 'app'); assert.equal(c.boss, 'pgboss');
  const bad = (o, re) => assert.throws(() => configOf(Object.assign({}, base, o)), re);
  bad({ ADMIN_URL: '' }, /没有设 ADMIN_URL/);
  bad({ APP_DATABASE_URL: 'postgres://migrator:' + pw2 + '@127.0.0.1:5432/zairyu' }, /两个不同的账号/);
  bad({ APP_DATABASE_URL: 'postgres://app:' + pw1 + '@127.0.0.1:5432/zairyu' }, /密码要不一样/);
  bad({ APP_DATABASE_URL: 'postgres://app:' + pw2 + '@127.0.0.1:5432/other' }, /同一台机器、同一个库/);
  bad({ APP_DATABASE_URL: 'postgres://app:short@127.0.0.1:5432/zairyu' }, /20 到 200 个字符/);
  bad({ APP_DATABASE_URL: 'postgres://app:' + 'a'.repeat(20) + '%27x@127.0.0.1:5432/zairyu' }, /只用 ASCII/);
  bad({ MIGRATOR_URL: 'postgres://admin:' + pw1 + '@127.0.0.1:5432/zairyu' }, /不能和管理员账号同名/);
  bad({ ADMIN_URL: 'postgres://admin@localhost:5432/postgres' }, /不是同一台机器/);
  bad({ PG_SCHEMA: 'pgboss' }, /不能一样/);
  // 压测环境另给 migrator 看统计的权限：只在 DEPLOY_ENV=loadtest 时肯做
  assert.equal(configOf(Object.assign({}, base, { LOADTEST_STATS_GRANTS: '1', DEPLOY_ENV: 'loadtest' })).loadtestStats, true);
  assert.equal(c.loadtestStats, false);
  bad({ LOADTEST_STATS_GRANTS: '1' }, /只给云上压测的环境/);
  bad({ LOADTEST_STATS_GRANTS: '1', DEPLOY_ENV: 'prod' }, /只给云上压测的环境/);
  // 托管 PG：三个连接串都要 verify-full
  const ca = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zn-boot-')), 'ca.pem');
  fs.writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n');
  const tls = '?sslmode=verify-full&sslrootcert=' + ca;
  const remote = { ADMIN_URL: 'postgres://admin@db.example.internal:5432/postgres' + tls, MIGRATOR_URL: 'postgres://migrator:' + pw1 + '@db.example.internal:5432/zairyu' + tls, APP_DATABASE_URL: 'postgres://app:' + pw2 + '@db.example.internal:5432/zairyu' + tls };
  assert.equal(configOf(remote).database, 'zairyu');
  assert.throws(() => configOf(Object.assign({}, remote, { MIGRATOR_URL: remote.MIGRATOR_URL.replace('verify-full', 'require') })), /verify-full/);
  fs.rmSync(path.dirname(ca), { recursive: true, force: true });
});

test('[pg] 建账号和库：不是超级用户的管理员也能建；重跑只改密码；migrator 迁移、app（PG_MIGRATE=0）能读写，pgboss 归 app', { timeout: 120000 }, async (t) => {
  const pg = await pgTarget(); if (!pg.url) { t.skip(pg.why); return; }
  const url = pg.url;
  const id = crypto.randomBytes(5).toString('hex');
  const adm = 'zt_adm_' + id, mig = 'zt_mig_' + id, app = 'zt_app_' + id, db = 'zt_db_' + id;
  const as = (role, database, pw) => { const u = new URL(url); u.username = role; u.password = pw || ''; u.pathname = '/' + database; return u.toString(); };
  const pwM = crypto.randomBytes(16).toString('hex'), pwA = crypto.randomBytes(16).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-boot-'));
  let made = false;
  try {
    try { await withClient(url, (c) => c.query('CREATE ROLE ' + adm + ' LOGIN CREATEROLE CREATEDB')); made = true; } catch (e) { t.skip('建不了测试用的管理员账号（' + String(e.message).slice(0, 80) + '）'); return; }
    const env = (extra) => Object.assign({}, process.env, { DATABASE_URL: '', PG_TEST_SCHEMAS: '', PG_SCHEMA: '', PGBOSS_SCHEMA: '', NODE_OPTIONS: '--no-warnings', ADMIN_URL: as(adm, 'postgres'), MIGRATOR_URL: as(mig, db, pwM), APP_DATABASE_URL: as(app, db, pwA) }, extra);
    const boot = (extra) => spawnSync(process.execPath, ['tools/db-bootstrap.js'], { cwd: ROOT, env: env(extra), encoding: 'utf8', timeout: 60000 });
    const r1 = boot();
    assert.equal(r1.status, 0, r1.stderr);
    const o1 = JSON.parse(r1.stdout.trim());
    assert.equal(o1.msg, 'db.bootstrap'); assert.deepEqual(o1.roles, { migrator: 'created', app: 'created' });
    assert.equal(o1.databaseAction, 'created'); assert.equal(o1.pgboss, 'created');
    assert.ok(!r1.stdout.includes(pwM) && !r1.stdout.includes(pwA), '输出里没有密码');
    // 库里存的是这次算的校验值（盐取出来重算一遍对得上），不是把校验值当成密码又算了一次
    const check = async () => withClient(url, async (c) => {
      const rows = (await c.query('SELECT rolname, rolpassword, rolsuper, rolcreaterole, rolcreatedb FROM pg_authid WHERE rolname = ANY($1)', [[mig, app]])).rows;
      for (const r of rows) {
        const pw = r.rolname === mig ? pwM : pwA;
        const salt = Buffer.from(/^SCRAM-SHA-256\$4096:([^$]+)\$/.exec(r.rolpassword)[1], 'base64');
        assert.equal(r.rolpassword, scramVerifier(pw, { salt }), r.rolname);
        assert.deepEqual([r.rolsuper, r.rolcreaterole, r.rolcreatedb], [false, false, false]);
      }
      const d = (await c.query("SELECT pg_get_userbyid(datdba) AS owner, has_database_privilege($2, datname, 'CONNECT') AS app_conn, has_database_privilege($2, datname, 'CREATE') AS app_create, has_database_privilege('public', datname, 'CONNECT') AS pub FROM pg_database WHERE datname=$1", [db, app])).rows[0];
      assert.deepEqual(d, { owner: mig, app_conn: true, app_create: false, pub: false });
      // 临时授给管理员的都收回了：管理员不再能 SET ROLE 成它们（PostgreSQL 16 建账号的人只留 ADMIN），在库里也没有 CREATE
      const g = (await c.query("SELECT pg_has_role($1, $2, 'SET') AS m, pg_has_role($1, $3, 'SET') AS a, has_database_privilege($1, $4, 'CREATE') AS cr", [adm, mig, app, db])).rows[0];
      assert.deepEqual(g, { m: false, a: false, cr: false });
    });
    await check();
    // 重跑：账号改密码（换了新密码也照样对得上），库和 schema 不动
    const r2 = boot();
    assert.equal(r2.status, 0, r2.stderr);
    const o2 = JSON.parse(r2.stdout.trim());
    assert.deepEqual(o2.roles, { migrator: 'updated', app: 'updated' }); assert.equal(o2.databaseAction, 'exists'); assert.equal(o2.pgboss, 'exists');
    await check();
    // 11.4：migrator 迁移应用的表，app 迁移 pgboss（PGBOSS_MIGRATE_URL）
    const m = spawnSync(process.execPath, ['tools/db-migrate.js'], { cwd: ROOT, env: env({ DATABASE_URL: as(mig, db, pwM), PGBOSS_MIGRATE_URL: as(app, db, pwA) }), encoding: 'utf8', timeout: 60000 });
    assert.equal(m.status, 0, m.stderr);
    const line = JSON.parse(m.stdout.trim());
    assert.ok(line.applied.length >= 3); assert.ok(line.queue.version > 0, JSON.stringify(line.queue));
    // app 账号、PG_MIGRATE=0：开 store，建账号、写、读（迁移后建的表靠默认权限就能用，不用再跑 bootstrap）
    const code = `
      const { createStore } = require('./src/store');
      (async () => {
        const s = createStore(${JSON.stringify(path.join(dir, 'x.db'))});
        const u = await s.createUser('2026-11-26');
        const back = await s.getUser(u.id);
        console.log(JSON.stringify({ ok: !!back && back.id === u.id }));
        await s.close();
      })().catch((e) => { console.error(e.message); process.exit(1); });`;
    const w = spawnSync(process.execPath, ['-e', code], { cwd: ROOT, env: env({ DATABASE_URL: as(app, db, pwA), PG_MIGRATE: '0' }), encoding: 'utf8', timeout: 60000 });
    assert.equal(w.status, 0, w.stderr);
    assert.deepEqual(JSON.parse(w.stdout.trim().split('\n').pop()), { ok: true });
    await withClient(as(mig, db), async (c) => {
      const o = (await c.query("SELECT pg_get_userbyid(nspowner) AS o FROM pg_namespace WHERE nspname='pgboss'")).rows[0].o;
      assert.equal(o, app, 'pgboss 归 app');
      const tbl = (await c.query("SELECT tableowner FROM pg_tables WHERE schemaname='public' AND tablename='users'")).rows[0].tableowner;
      assert.equal(tbl, mig, '应用的表归 migrator');
      const can = (await c.query("SELECT has_table_privilege($1, 'public.users', 'DELETE') AS d, has_table_privilege($1, 'public.users', 'TRUNCATE') AS tr, has_schema_privilege($1, 'public', 'CREATE') AS cr", [app])).rows[0];
      assert.deepEqual(can, { d: true, tr: false, cr: false }, 'app 只能读写，不能建表、不能 TRUNCATE');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (made) {
      await withClient(url, async (c) => {
        await c.query('DROP DATABASE IF EXISTS ' + db + ' WITH (FORCE)');
        for (const r of [mig, app, adm]) await c.query('DROP ROLE IF EXISTS ' + r);
      }).catch(() => {});
    }
  }
});

// 云上压测（deploy/aws/loadtest.sh）：压测工具用 migrator 连库。管理员账号（RDS 的主账号不是超级用户）读不了归 migrator 的表；
// 压测环境建账号时（LOADTEST_STATS_GRANTS=1）给 migrator pg_monitor（管理员要有它的 ADMIN，RDS 的主账号有没有待核实），给不了就记下来接着做
test('[pg] 压测环境：管理员读不了应用的表、migrator 能；LOADTEST_STATS_GRANTS=1 时 migrator 得到 pg_monitor，给不了只记下来', { timeout: 120000 }, async (t) => {
  const pg = await pgTarget(); if (!pg.url) { t.skip(pg.why); return; }
  const url = pg.url;
  const id = crypto.randomBytes(5).toString('hex');
  const adm = 'zt_adm_' + id, adm2 = 'zt_adn_' + id, mig = 'zt_mig_' + id, app = 'zt_app_' + id, db = 'zt_db_' + id, db2 = 'zt_dc_' + id;
  const as = (role, database, pw) => { const u = new URL(url); u.username = role; u.password = pw || ''; u.pathname = '/' + database; return u.toString(); };
  const pwM = crypto.randomBytes(16).toString('hex'), pwA = crypto.randomBytes(16).toString('hex');
  let made = false;
  try {
    try {
      await withClient(url, async (c) => {
        await c.query('CREATE ROLE ' + adm + ' LOGIN CREATEROLE CREATEDB'); made = true;
        await c.query('GRANT pg_monitor TO ' + adm + ' WITH ADMIN OPTION');
        await c.query('CREATE ROLE ' + adm2 + ' LOGIN CREATEROLE CREATEDB');
      });
    } catch (e) { t.skip('建不了测试用的管理员账号（' + String(e.message).slice(0, 80) + '）'); return; }
    const env = (admin, database, extra, sfx) => Object.assign({}, process.env, { DATABASE_URL: '', PG_TEST_SCHEMAS: '', PG_SCHEMA: '', PGBOSS_SCHEMA: '', NODE_OPTIONS: '--no-warnings', ADMIN_URL: as(admin, 'postgres'), MIGRATOR_URL: as(mig + (sfx || ''), database, pwM), APP_DATABASE_URL: as(app + (sfx || ''), database, pwA) }, extra);
    const run = (file, e) => spawnSync(process.execPath, [file], { cwd: ROOT, env: e, encoding: 'utf8', timeout: 60000 });
    const lt = { DEPLOY_ENV: 'loadtest', LOADTEST_STATS_GRANTS: '1' };
    const r = run('tools/db-bootstrap.js', env(adm, db, lt));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout.trim()).loadtestStats.pgMonitor, 'ok');
    const m = run('tools/db-migrate.js', env(adm, db, { DATABASE_URL: as(mig, db, pwM), PGBOSS_MIGRATE_URL: as(app, db, pwA) }));
    assert.equal(m.status, 0, m.stderr);
    await withClient(as(new URL(url).username, db, new URL(url).password), async (c) => {
      const g = (await c.query("SELECT pg_has_role($1, 'pg_read_all_stats', 'USAGE') AS mig, has_table_privilege($2, 'public.user_emails', 'SELECT') AS adm_read, has_table_privilege($1, 'public.user_emails', 'SELECT') AS mig_read", [mig, adm])).rows[0];
      assert.deepEqual(g, { mig: true, adm_read: false, mig_read: true }, '压测工具要用 migrator：管理员读不了应用的表');
    });
    // 管理员没有 pg_monitor 的 ADMIN 时：照样建好，只记 no-permission
    const r2 = run('tools/db-bootstrap.js', env(adm2, db2, lt, '_2'));
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(JSON.parse(r2.stdout.trim()).loadtestStats.pgMonitor, 'no-permission');
    // 不是压测环境：拒绝
    const r3 = run('tools/db-bootstrap.js', env(adm, db, { LOADTEST_STATS_GRANTS: '1', DEPLOY_ENV: 'prod' }));
    assert.notEqual(r3.status, 0); assert.match(r3.stderr, /只给云上压测的环境/);
  } finally {
    if (made) {
      await withClient(url, async (c) => {
        for (const d of [db, db2]) await c.query('DROP DATABASE IF EXISTS ' + d + ' WITH (FORCE)');
        for (const x of [mig, app, mig + '_2', app + '_2', adm, adm2]) await c.query('DROP ROLE IF EXISTS ' + x);
      }).catch(() => {});
    }
  }
});
