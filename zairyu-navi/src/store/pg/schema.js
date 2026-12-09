// 表结构的名字和测试用的按表查。
// PostgreSQL 版；SQLite 版是 src/store/sqlite/schema.js（同样的方法、参数、返回值和错误，并排看）。
// userTables、countRows（测试用）、schemaNames（同步）。建表语句是迁移文件 src/pg/001_init.sql 起的几号，迁移由 src/pg/migrate.js 做；
// 就绪检查 readiness、打开时的迁移、close 在入口文件 src/store-pg.js（要用连接池和“关了没有”的状态）。
// 由 src/store-pg.js 的 ops 拼进 o：c 是各块共用的东西（q、one、all、run、o…，见那里）；o 是拼好的整套方法，o.tx(async (t) => …) 的 t 是绑在事务那个连接上的一套。
// 连接、事务和重试的规则见 src/store-pg.js 开头。
const { SCHEMA_NAMES, quoteIdent } = require('../../pg/migrate');

module.exports = function schemaArea(c) {
  const { o, one, all, schema } = c;
  return {
    // 测试用（删除账号的完整性）：带 user_id 列的表（留痕 audit 除外）和某个账号在一张表里的行数
    async userTables() {
      return (await all("SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='user_id' AND NOT a.attisdropped WHERE n.nspname=$1 AND c.relkind='r' AND c.relname<>'audit' AND c.relname<>'schema_migrations' ORDER BY c.oid", [schema])).map((r) => r.name);
    },
    async countRows(table, userId) {
      if (!/^\w+$/.test(table) || !(await o.userTables()).concat(['audit']).includes(table)) throw new Error('没有这张表或没有 user_id 列：' + table);
      return (await one('SELECT COUNT(*) AS n FROM ' + quoteIdent(table) + ' WHERE user_id=$1', [userId])).n;
    },
    schemaNames() { return SCHEMA_NAMES.slice(); },
  };
};
