// npm run db:migrate：把 PostgreSQL 的表结构迁移到最新（src/pg/ 下的 NNN_名字.sql，执行过的记在 schema_migrations），
// 再建（或升级）pg-boss 的表（PGBOSS_SCHEMA，默认 pgboss；pg-boss 自己的迁移，src/queue.js）。
// 部署时先跑这一步，再起网页进程和定时任务（它们打开时也会自己迁移；PG_MIGRATE=0 时不迁移，只靠这一步）。
//
// 两个数据库账号时（docs/ops.md 11.1：应用的表归迁移账号 migrator，pgboss schema 归应用账号 app）：
// - 应用的表用 DATABASE_URL（部署时给 migrator 的连接串）迁移。
// - pg-boss 的表要由 pgboss schema 的属主（app）来建和升级（pg-boss 维护时要在里面建按天的分区表，schema 必须归 app）。
//   PGBOSS_MIGRATE_URL 给了就用它（app 的连接串）迁移 pg-boss 的表；没给时：pgboss schema 已经在、但 DATABASE_URL 的账号不是它的属主
//   （也不是属主角色的成员），就不碰它（输出 queue.skipped），由 app 账号的进程启动时自己迁移（PGBOSS_MIGRATE 不是 0 时）。
//   schema 还不在时用 DATABASE_URL 建（只有一个账号的部署、开发）。两个账号时要先按 11.1 建好 pgboss schema，否则建出来归 migrator，app 用不了。
// 环境变量：DATABASE_URL（必须）、PG_SCHEMA（表放在哪个 schema，默认 public）、PGBOSS_SCHEMA、PGBOSS_MIGRATE_URL（可选）。
// 连接串里的密码不打印；出错时说明里的密码换成 ***。连的不是本机时两个连接串都必须 sslmode=verify-full（src/store-pg.js 的 tlsProblem）。
// 输出一行 JSON：{ msg: 'db.migrate', schema, applied: [这次执行的版本号], latest, queue: { schema, version } }，
// pg-boss 的部分跳过时 queue 是 { schema, version: null, skipped: 'not-owner' }。出错时打印一行原因，退出码 1。
const pg = require('pg');
const { migrate, LATEST, IDENT } = require('../src/pg/migrate');
const { redactText, secretsOf, pgConfig, assertTls } = require('../src/store-pg');
const { queueConfig, migrateQueue } = require('../src/queue');

async function run(env) {
  env = env || process.env;
  const url = env.DATABASE_URL;
  if (!url) throw new Error('没有设 DATABASE_URL（npm run db:migrate 只用于 PostgreSQL；SQLite 打开库时自动补表和列）');
  assertTls(url, env);
  if (env.PGBOSS_MIGRATE_URL) assertTls(env.PGBOSS_MIGRATE_URL, env);
  const schema = env.PG_SCHEMA || 'public';
  if (!IDENT.test(schema)) throw new Error('PG_SCHEMA 只能是小写字母、数字和下划线');
  const cfg = pgConfig(env), qcfg = queueConfig(Object.assign({}, env, { PG_TEST_SCHEMAS: '' }));
  // 迁移可能要建索引，语句超时放宽到 10 分钟；等别的进程的迁移锁最多等 lock_timeout
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: cfg.connectTimeoutMs, statement_timeout: 600000, lock_timeout: cfg.lockTimeoutMs, application_name: 'zairyu-navi-migrate' });
  await c.connect();
  let applied, owned;
  try {
    applied = await migrate(c, schema);
    // pgboss schema 在不在、DATABASE_URL 的账号能不能当它的属主用
    const r = await c.query("SELECT pg_has_role(current_user, nspowner, 'USAGE') AS mine FROM pg_namespace WHERE nspname=$1", [qcfg.schema]);
    owned = r.rowCount === 0 ? 'absent' : (r.rows[0].mine ? 'mine' : 'other');
  } finally { await c.end(); }
  if (env.PGBOSS_MIGRATE_URL) return { schema, applied, latest: LATEST, queue: { schema: qcfg.schema, version: await migrateQueue(env.PGBOSS_MIGRATE_URL, qcfg, env) } };
  if (owned === 'other') return { schema, applied, latest: LATEST, queue: { schema: qcfg.schema, version: null, skipped: 'not-owner' } };
  return { schema, applied, latest: LATEST, queue: { schema: qcfg.schema, version: await migrateQueue(url, qcfg, env) } };
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => {
    console.log(JSON.stringify(Object.assign({ t: new Date().toISOString(), msg: 'db.migrate' }, r)));
    if (r.queue.skipped) console.error('pg-boss 的表没有迁移：' + r.queue.schema + ' 归别的账号（应用账号）。由应用账号的进程启动时迁移，或另给 PGBOSS_MIGRATE_URL（应用账号的连接串）再跑一次（docs/ops.md 11.4）');
  }, (e) => {
    const secrets = secretsOf(process.env.DATABASE_URL || '').concat(secretsOf(process.env.PGBOSS_MIGRATE_URL || ''));
    console.error('迁移失败：' + redactText(String(e && e.message ? e.message : e), secrets).slice(0, 300));
    process.exit(1);
  });
}
