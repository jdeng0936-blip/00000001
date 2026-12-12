// 托管 PostgreSQL 建好以后、第一次迁移之前跑一次（docs/ops.md 11.1 的“账号”、第 12 节）：用管理员账号（RDS 的主账号）建两个数据库账号和库。
// 可以重跑（每一步先看在不在）：重跑时按两个连接串里的密码改密码（换密码就是改了密钥管理里的连接串以后再跑一次），已经有的库、schema 不动。
// AWS 上是 ECS 的一次性任务（deploy/aws 的 db-bootstrap 任务定义，主账号的密码从 RDS 自己管的密钥里取），不用跳板机。
//
// 做的事（和 test/pg-jobs.test.js 最后一条、test/db-bootstrap.test.js 按同样的顺序跑过）：
//   1. 账号 migrator、app（名字取自两个连接串）：没有就 CREATE ROLE … LOGIN，有了就 ALTER ROLE … LOGIN；密码一律在这里先算成 SCRAM-SHA-256 的校验值再交给库
//      （库的日志里即使记下语句，也只有校验值，没有密码原文）。
//   2. 库（名字取自连接串）：没有就 CREATE DATABASE … OWNER migrator；有了但不归 migrator 就改成归它。PUBLIC 不能连，app 只给 CONNECT、TEMPORARY。
//   3. 在库里（库归 migrator 以后管理员没有建东西的权限，由 migrator 临时给 CREATE，做完收回）：有 pg_stat_statements 就 CREATE EXTENSION（压测和慢查询要看；参数组里要先 shared_preload_libraries）；
//      PG_SCHEMA（默认 public）给 app 用；pgboss schema（PGBOSS_SCHEMA）没有就 CREATE SCHEMA pgboss AUTHORIZATION app，有了但不归 app 就报错不改
//      （里面的表归谁要人看过再定，docs/ops.md 11.1）。
//   4. 以 migrator 的身份：ALTER DEFAULT PRIVILEGES 让 migrator 以后建的表和序列自动给 app 读写（SELECT、INSERT、UPDATE、DELETE；序列 USAGE、SELECT），
//      再对已经有的表和序列补一遍同样的授权（迁移以后再跑一次也对）。
//   5. 为了第 2、3、4 步临时把 migrator、app 授给管理员账号（PostgreSQL 16 要能 SET ROLE 才能把库、schema 建成归它们），做完收回。
//   6. 只在云上压测的环境（LOADTEST_STATS_GRANTS=1，并且 DEPLOY_ENV=loadtest；deploy/aws 的压测环境的任务定义自己带上）：压测工具用 migrator 连库
//      （表归它；管理员账号读不了应用的表），所以给 migrator 看统计的权限：GRANT pg_monitor（看别的连接在做什么、pg_stat_statements 的语句文字）、
//      pg_stat_statements_reset 的 EXECUTE（每一级清一次）。给不了（没有权限）就记下来接着做，压测工具照样跑，只是少这几个数。正式环境不做这一步。
//
// 环境变量（值从密钥管理来，不打印）：
//   ADMIN_URL           管理员账号连维护库的连接串，不带密码，例如 postgres://zairyu_admin@<RDS 地址>:5432/postgres?sslmode=verify-full&sslrootcert=/etc/zairyu/rds-ca.pem
//   PGPASSWORD          管理员账号的密码（pg 在连接串里没有密码时读它；AWS 上从 RDS 管的密钥取）
//   MIGRATOR_URL        迁移账号的连接串（带密码），APP_DATABASE_URL 应用账号的连接串（带密码）：两个要指同一台机器、同一个库
//   PG_SCHEMA、PGBOSS_SCHEMA  同应用（默认 public、pgboss）
// 连的不是本机时三个连接串都必须 sslmode=verify-full（src/store-pg.js 的 tlsProblem）。密码只用 ASCII 的字母、数字和 - _ . ~（不用转义，SCRAM 也不用做 SASLprep），
// 至少 20 个字符（例如 openssl rand -hex 24）。
// 输出一行 JSON：{ msg: 'db.bootstrap', database, roles: { migrator: 'created'|'updated', app: … }, pgboss: 'created'|'exists', pgStatStatements: …,
//   loadtestStats（只在第 6 步）: { pgMonitor: 'ok'|'no-permission', reset: 'ok'|'no-permission'|'skipped' } }，没有密码。
const crypto = require('node:crypto');
const pg = require('pg');
const { assertTls, redactText, secretsOf } = require('../src/store-pg');
const { quoteIdent, IDENT } = require('../src/pg/migrate');

// SCRAM-SHA-256 的校验值（PostgreSQL 的 rolpassword 格式）：SCRAM-SHA-256$<次数>:<盐>$<StoredKey>:<ServerKey>（RFC 5802、7677）
function scramVerifier(password, o) {
  o = o || {};
  const salt = o.salt || crypto.randomBytes(16), iter = o.iterations || 4096;
  const salted = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iter, 32, 'sha256');
  const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
  const storedKey = crypto.createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const serverKey = hmac(salted, 'Server Key');
  return 'SCRAM-SHA-256$' + iter + ':' + salt.toString('base64') + '$' + storedKey.toString('base64') + ':' + serverKey.toString('base64');
}

const PASSWORD = /^[A-Za-z0-9._~-]{20,200}$/;
// 连接串里的账号、密码、机器、库
function partsOf(url, name) {
  let u;
  try { u = new URL(url); } catch (e) { throw new Error(name + ' 不是 postgres://… 形式的连接串'); }
  if (!/^postgres(ql)?:$/i.test(u.protocol)) throw new Error(name + ' 要以 postgres:// 开头');
  const user = decodeURIComponent(u.username || ''), password = decodeURIComponent(u.password || '');
  const database = decodeURIComponent((u.pathname || '/').slice(1));
  if (!IDENT.test(user)) throw new Error(name + ' 里的账号名只能是小写字母、数字和下划线');
  if (!IDENT.test(database)) throw new Error(name + ' 里的库名只能是小写字母、数字和下划线');
  if (!PASSWORD.test(password)) throw new Error(name + ' 里的密码要 20 到 200 个字符，只用 ASCII 的字母、数字和 - _ . ~（例如 openssl rand -hex 24）');
  return { user, password, database, host: (u.hostname + ':' + (u.port || '5432')).toLowerCase() };
}

function configOf(env) {
  env = env || process.env;
  for (const k of ['ADMIN_URL', 'MIGRATOR_URL', 'APP_DATABASE_URL']) if (!env[k]) throw new Error('没有设 ' + k + '（tools/db-bootstrap.js 开头的说明）');
  for (const k of ['ADMIN_URL', 'MIGRATOR_URL', 'APP_DATABASE_URL']) assertTls(env[k], env);
  const mig = partsOf(env.MIGRATOR_URL, 'MIGRATOR_URL'), app = partsOf(env.APP_DATABASE_URL, 'APP_DATABASE_URL');
  const admin = new URL(env.ADMIN_URL);
  const adminUser = decodeURIComponent(admin.username || '') || env.PGUSER || '';
  if (mig.user === app.user) throw new Error('MIGRATOR_URL 和 APP_DATABASE_URL 要用两个不同的账号（docs/ops.md 11.1）');
  if (mig.password === app.password) throw new Error('两个账号的密码要不一样');
  if ([mig.user, app.user].includes(adminUser)) throw new Error('migrator、app 不能和管理员账号同名');
  if (mig.host !== app.host || mig.database !== app.database) throw new Error('MIGRATOR_URL 和 APP_DATABASE_URL 要指同一台机器、同一个库');
  if ((admin.hostname + ':' + (admin.port || '5432')).toLowerCase() !== mig.host) throw new Error('ADMIN_URL 和另外两个连接串指的不是同一台机器');
  const schema = env.PG_SCHEMA || 'public', boss = env.PGBOSS_SCHEMA || 'pgboss';
  if (!IDENT.test(schema) || !IDENT.test(boss)) throw new Error('PG_SCHEMA、PGBOSS_SCHEMA 只能是小写字母、数字和下划线');
  if (schema === boss) throw new Error('PG_SCHEMA 和 PGBOSS_SCHEMA 不能一样');
  const loadtestStats = env.LOADTEST_STATS_GRANTS === '1';
  if (loadtestStats && env.DEPLOY_ENV !== 'loadtest') throw new Error('LOADTEST_STATS_GRANTS=1 只给云上压测的环境（DEPLOY_ENV=loadtest）；正式环境的 migrator 不要看统计的权限');
  return { adminUrl: env.ADMIN_URL, mig, app, database: mig.database, schema, boss, loadtestStats };
}

// 换掉连接串里的库名（管理员先连维护库建库，再连新库）
function withDatabase(url, db) { const u = new URL(url); u.pathname = '/' + db; return u.toString(); }

async function run(env) {
  const cfg = configOf(env);
  const q = quoteIdent, M = q(cfg.mig.user), A = q(cfg.app.user), D = q(cfg.database);
  const out = { database: cfg.database, roles: {}, pgboss: null, pgStatStatements: null };
  const connect = async (url) => { const c = new pg.Client({ connectionString: url, application_name: 'zairyu-navi-bootstrap', statement_timeout: 60000 }); await c.connect(); return c; };
  const c = await connect(cfg.adminUrl);
  const granted = [];
  try {
    for (const [who, p] of [['migrator', cfg.mig], ['app', cfg.app]]) {
      const has = (await c.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [p.user])).rowCount > 0;
      // 校验值放在字面量里（CREATE ROLE 不能用参数）：只有 base64 的字符和 $ : 。单引号先确认没有
      const v = scramVerifier(p.password);
      if (/'/.test(v)) throw new Error('校验值里出现了引号');
      // 新建时不给任何多余的权限（默认就没有）；改的时候只改 LOGIN 和密码（PostgreSQL 16 里改 SUPERUSER 一类的属性要超级用户）
      await c.query((has ? 'ALTER ROLE ' + q(p.user) + ' WITH LOGIN' : 'CREATE ROLE ' + q(p.user) + ' WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS') + ' PASSWORD \'' + v + '\'');
      out.roles[who] = has ? 'updated' : 'created';
    }
    // 临时授给管理员（PostgreSQL 16 起要能 SET ROLE 成它们，才能把库、schema 建成归它们）；finally 里收回
    for (const r of [cfg.mig.user, cfg.app.user]) {
      const already = (await c.query('SELECT pg_has_role(current_user, $1, \'SET\') AS ok', [r])).rows[0].ok;
      if (!already) { await c.query('GRANT ' + q(r) + ' TO CURRENT_USER WITH INHERIT FALSE, SET TRUE'); granted.push(r); }
    }
    const db = (await c.query('SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=$1', [cfg.database])).rows[0];
    if (!db) await c.query('CREATE DATABASE ' + D + ' OWNER ' + M + ' ENCODING \'UTF8\' TEMPLATE template0');
    else if (db.owner !== cfg.mig.user) await c.query('ALTER DATABASE ' + D + ' OWNER TO ' + M);
    out.databaseAction = !db ? 'created' : db.owner !== cfg.mig.user ? 'owner-changed' : 'exists';
    // 库的权限要由属主（migrator）改：管理员改的话收不回属主给 PUBLIC 的默认权限
    await c.query('SET ROLE ' + M);
    await c.query('REVOKE ALL ON DATABASE ' + D + ' FROM PUBLIC');
    await c.query('GRANT CONNECT, TEMPORARY ON DATABASE ' + D + ' TO ' + A);
    await c.query('GRANT CONNECT ON DATABASE ' + D + ' TO ' + q((await c.query('SELECT session_user AS u')).rows[0].u)); // 管理员（运维、恢复时要连）
    await c.query('RESET ROLE');
    const d = await connect(withDatabase(cfg.adminUrl, cfg.database));
    const S = q(cfg.schema);
    try {
      // 库归 migrator 以后，管理员（RDS 上不是真正的超级用户）在库里没有 CREATE 权限：由 migrator 临时给，做完收回
      const admin = q((await d.query('SELECT session_user AS u')).rows[0].u);
      await d.query('SET ROLE ' + M);
      await d.query('GRANT CREATE ON DATABASE ' + D + ' TO ' + admin);
      await d.query('RESET ROLE');
      try {
        const avail = (await d.query("SELECT 1 FROM pg_available_extensions WHERE name='pg_stat_statements'")).rowCount > 0;
        // 不是必须的：装不了（没有这个扩展、或管理员账号没有权限）就记下来接着做（RDS 的主账号能装，待核实）
        if (!avail) out.pgStatStatements = 'unavailable';
        else {
          try { await d.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements'); out.pgStatStatements = 'ok'; } catch (e) { if (e.code !== '42501') throw e; out.pgStatStatements = 'no-permission'; }
        }
        if (cfg.schema !== 'public') await d.query('CREATE SCHEMA IF NOT EXISTS ' + S + ' AUTHORIZATION ' + M);
        const boss = (await d.query('SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname=$1', [cfg.boss])).rows[0];
        if (!boss) { await d.query('CREATE SCHEMA ' + q(cfg.boss) + ' AUTHORIZATION ' + A); out.pgboss = 'created'; } else if (boss.owner !== cfg.app.user) {
          throw new Error(cfg.boss + ' schema 已经在，但归 ' + boss.owner + '，不归 ' + cfg.app.user + '：先看里面的表归谁，按 docs/ops.md 11.1 处理（这里不改）');
        } else out.pgboss = 'exists';
      } finally {
        await d.query('RESET ROLE'); await d.query('SET ROLE ' + M);
        await d.query('REVOKE CREATE ON DATABASE ' + D + ' FROM ' + admin);
        await d.query('RESET ROLE');
      }
      // 以 migrator 的身份给 app 授权：以后建的（默认权限）和已经有的。schema 里 PUBLIC 不能建东西（PostgreSQL 15 起 public 默认就是这样）
      await d.query('SET ROLE ' + M);
      await d.query('REVOKE CREATE ON SCHEMA ' + S + ' FROM PUBLIC');
      await d.query('GRANT USAGE ON SCHEMA ' + S + ' TO ' + A);
      await d.query('ALTER DEFAULT PRIVILEGES IN SCHEMA ' + S + ' GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ' + A);
      await d.query('ALTER DEFAULT PRIVILEGES IN SCHEMA ' + S + ' GRANT USAGE, SELECT ON SEQUENCES TO ' + A);
      await d.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ' + S + ' TO ' + A);
      await d.query('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ' + S + ' TO ' + A);
      await d.query('RESET ROLE');
      // 第 6 步（只在压测环境）：给不了就记下来（42501），别的错照常报
      if (cfg.loadtestStats) {
        const tryGrant = async (sql) => { try { await d.query(sql); return 'ok'; } catch (e) { if (e.code !== '42501') throw e; return 'no-permission'; } };
        const pgMonitor = await tryGrant('GRANT pg_monitor TO ' + M);
        const hasReset = (await d.query("SELECT 1 FROM pg_proc WHERE proname='pg_stat_statements_reset'")).rowCount > 0;
        const reset = hasReset ? await tryGrant('GRANT EXECUTE ON FUNCTION pg_stat_statements_reset TO ' + M) : 'skipped';
        out.loadtestStats = { pgMonitor, reset };
      }
    } finally { await d.end(); }
  } finally {
    for (const r of granted) { try { await c.query('REVOKE ' + q(r) + ' FROM CURRENT_USER'); } catch (e) { /* 连接已经断了：下次跑时再收 */ } }
    await c.end();
  }
  return out;
}

module.exports = { run, scramVerifier, configOf };

if (require.main === module) {
  run(process.env).then((r) => console.log(JSON.stringify(Object.assign({ t: new Date().toISOString(), msg: 'db.bootstrap' }, r))), (e) => {
    const env = process.env;
    const secrets = secretsOf(env.MIGRATOR_URL || '').concat(secretsOf(env.APP_DATABASE_URL || ''), secretsOf(env.ADMIN_URL || ''), env.PGPASSWORD ? [env.PGPASSWORD] : []);
    console.error('建账号和库失败：' + redactText(String(e && e.message ? e.message : e), secrets).slice(0, 300));
    process.exit(1);
  });
}
