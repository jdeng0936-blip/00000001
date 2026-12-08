// PostgreSQL 的表结构迁移（store-pg 打开时自动跑；npm run db:migrate 单独跑，部署前先跑一遍）。
// - 迁移是本目录下的 NNN_名字.sql，按编号从小到大执行；执行过的记在 schema_migrations（版本、名字、校验值、执行时间）。
// - 一次只有一个进程在迁移：整个过程在一个事务里，先拿 advisory lock（按 schema 分开），网页进程和定时任务同时启动也不会重复建表。
//   中途出错整个回滚，库还是原来的样子。
// - 已经执行过的迁移文件被改过（校验值对不上）就报错、不启动：改结构要另写一个新编号的文件。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DIR = __dirname;
// [{ version: '001', name: 'init', file, sql, checksum }]
function loadMigrations(dir) {
  dir = dir || DIR;
  return fs.readdirSync(dir).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort().map((f) => {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    return { version: f.slice(0, 3), name: f.slice(4, -4), file: f, sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') };
  });
}
const MIGRATIONS = loadMigrations();
const LATEST = MIGRATIONS.length ? MIGRATIONS[MIGRATIONS.length - 1].version : null;

// 建表语句里的表和索引的名字（和 SQLite 那边的 schemaNames 一样的清单、一样的顺序；test/store-parity.test.js 核对）
const SCHEMA_NAMES = MIGRATIONS.flatMap((m) => [...m.sql.matchAll(/^CREATE (?:UNIQUE )?(?:TABLE|INDEX) (\w+)/gm)].map((x) => x[1]));

// 标识符（schema 名）只收小写字母、数字、下划线，不用拼接外来的文字
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const quoteIdent = (s) => { if (!IDENT.test(s)) throw new Error('schema 名只能是小写字母、数字和下划线：' + s); return '"' + s + '"'; };

// client：一个已经连上的 pg.Client（不是连接池：整个迁移要在同一个连接上）。schema：表放在哪个 schema（要已经是 search_path 的第一个）。
// 返回这次执行了的版本号
async function migrate(client, schema, migrations) {
  migrations = migrations || MIGRATIONS;
  const applied = [];
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['zairyu:migrate:' + schema]);
    // schema 已经有了就不建（托管 PG 上应用的账号可能没有建 schema 的权限；public 本来就有）
    if (!(await client.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount) await client.query('CREATE SCHEMA ' + quoteIdent(schema));
    // 迁移文件里的表名不带 schema：建在 search_path 的第一个里
    await client.query('SET LOCAL search_path TO ' + quoteIdent(schema));
    await client.query('CREATE TABLE IF NOT EXISTS ' + quoteIdent(schema) + '.schema_migrations (version TEXT COLLATE "C" PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)');
    const done = new Map((await client.query('SELECT version, checksum FROM ' + quoteIdent(schema) + '.schema_migrations')).rows.map((r) => [r.version, r.checksum]));
    for (const m of migrations) {
      if (done.has(m.version)) {
        if (done.get(m.version) !== m.checksum) throw new Error('迁移 ' + m.file + ' 执行过之后被改过（校验值对不上）：改结构要另写一个新编号的文件');
        continue;
      }
      await client.query(m.sql);
      await client.query('INSERT INTO ' + quoteIdent(schema) + '.schema_migrations (version, name, checksum, applied_at) VALUES ($1, $2, $3, $4)', [m.version, m.name, m.checksum, new Date().toISOString()]);
      applied.push(m.version);
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (e2) { /* 连接已经断了 */ }
    throw e;
  }
  return applied;
}

module.exports = { migrate, loadMigrations, MIGRATIONS, LATEST, SCHEMA_NAMES, quoteIdent, IDENT };
