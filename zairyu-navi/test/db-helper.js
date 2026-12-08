// 测试里绕过 store、直接查表或改表时用（两种存储都能用）：
// - npm test（没设 DATABASE_URL）：SQLite，打开库文件（node:sqlite）。
// - npm run test:pg（设了 DATABASE_URL 和 PG_TEST_SCHEMAS=1）：PostgreSQL，连到这个库的 schema（给了文件时按文件路径算，和 createStore 一样；
//   给了 store 时用它的 schema）。
// 写法：语句用 ? 占位（PostgreSQL 时换成 $1、$2…）；方法都返回 Promise。只给测试用，不进 src。
// 只对一种存储成立的用例用 onPg() 分开写；真正只适用于 SQLite 的部分 t.skip('只适用于 SQLite：…')。
const { storeKind } = require('../src/store');

// 这一轮测试是不是跑在 PostgreSQL 上（给了文件的 createStore 会选哪一种）
const onPg = () => storeKind('/x/a.db') === 'pg';

// ? → $1、$2…（测试里的语句不在字符串里写问号）
const pgSql = (sql) => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };

// int8（COUNT、BIGINT）和 numeric 转成数字，和 store-pg 一样（测试里拿来和数字比）
const TYPES = {
  getTypeParser(oid, format) {
    const pg = require('pg');
    if (oid === 20 || oid === 1700) return (v) => (v === null ? null : Number(v));
    return pg.types.getTypeParser(oid, format);
  }
};

// target：库文件的路径，或一个 store。返回 { kind, schema, all, get, run, exec, tables, dump, close }
async function openRaw(target, o) {
  o = o || {};
  const isStore = target && typeof target === 'object';
  const kind = isStore ? target.backend : (onPg() ? 'pg' : 'sqlite');
  if (kind === 'sqlite') {
    if (isStore) throw new Error('SQLite 要给库文件的路径');
    const { DatabaseSync } = require('node:sqlite');
    const db = o.readOnly ? new DatabaseSync(target, { readOnly: true }) : new DatabaseSync(target);
    return {
      kind, schema: null,
      async all(sql, ...a) { return db.prepare(sql).all(...a); },
      async get(sql, ...a) { return db.prepare(sql).get(...a); },
      async run(sql, ...a) { return db.prepare(sql).run(...a).changes; },
      async exec(sql) { db.exec(sql); },
      async tables() { return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name); },
      async close() { db.close(); }
    };
  }
  const pg = require('pg');
  const { schemaFor } = require('../src/store-pg');
  const schema = isStore ? target.schema : schemaFor(target, {}, process.env);
  if (!/^[a-z_][a-z0-9_]*$/.test(schema || '')) throw new Error('不知道表在哪个 schema');
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL, types: TYPES });
  await c.connect();
  // 被测的 store 正在建表（打开时的迁移）时先等它做完：迁移拿着同一把 advisory lock
  await c.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', ['zairyu:migrate:' + schema]);
  await c.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', ['zairyu:migrate:' + schema]);
  await c.query('SET search_path TO "' + schema + '"');
  const tables = async () => (await c.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename", [schema])).rows.map((r) => r.tablename);
  return {
    kind, schema, client: c,
    async all(sql, ...a) { return (await c.query(pgSql(sql), a)).rows; },
    async get(sql, ...a) { return (await c.query(pgSql(sql), a)).rows[0]; },
    async run(sql, ...a) { return (await c.query(pgSql(sql), a)).rowCount; },
    async exec(sql) { await c.query(sql); },
    tables,
    // 这个 schema 里每张表的每一行（JSON 文字）：PostgreSQL 上“库里还有没有这段文字”就查它（库文件的字节见 hasInDb）
    async dump() {
      let out = '';
      for (const t of await tables()) for (const r of (await c.query('SELECT row_to_json(x)::text AS j FROM "' + t + '" x')).rows) out += t + ' ' + r.j + '\n';
      return out;
    },
    async close() { await c.end(); }
  };
}

// 库里还找不找得到这几段文字：
// - SQLite：读库文件（和 -wal）的字节，删掉的数据也不能留在空闲页里（secure_delete）。
// - PostgreSQL：查这个库的 schema 里每张表的每一行。数据文件的字节不查：PostgreSQL 删掉的行要等 VACUUM 才回收，
//   这一点由“删除后线上立即无法访问；数据加密存储；备份最长保留 14 天”（隐私政策第 8 条）兜着，不是靠覆盖。
async function dbText(target) {
  if (!onPg() && typeof target === 'string') {
    const fs = require('node:fs');
    return fs.readFileSync(target).toString('latin1') + (fs.existsSync(target + '-wal') ? fs.readFileSync(target + '-wal').toString('latin1') : '');
  }
  const r = await openRaw(target);
  try { return await r.dump(); } finally { await r.close(); }
}
// 文字在 dbText 的结果里的样子（SQLite 是 latin1 读出的 UTF-8 字节，PostgreSQL 是原文；JSON 里的中文和 ASCII 都不转义）
const inText = (raw, text) => (onPg() ? raw.includes(text) : raw.includes(Buffer.from(text, 'utf8').toString('latin1')));

// “老服务商”（入驻申请这套机制之前就有的服务商：providers 里有、provider_meta 里没有）。rows 是 providers 那 11 列的值。
// - SQLite：做一个只有旧的 providers 表的库文件（以前的库就是这样），打开时 store 补上别的表。
// - PostgreSQL：没有旧库，先让 store 建好表（迁移），再直接往 providers 写这几行（不写 provider_meta），和旧库里的老服务商一样。
const PROVIDER_COLS = 'id, token_hash, name, category, area, langs, fee_note, license_no, fee_model, active, created_at';
async function seedLegacyProviders(file, rows) {
  if (!onPg()) {
    const { DatabaseSync } = require('node:sqlite');
    const old = new DatabaseSync(file);
    old.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, name TEXT NOT NULL, category TEXT NOT NULL, area TEXT, langs TEXT, fee_note TEXT, license_no TEXT, fee_model TEXT NOT NULL, active INTEGER NOT NULL, created_at TEXT NOT NULL)');
    const ins = old.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (const r of rows) ins.run(...r);
    old.close();
    return;
  }
  const { createStore } = require('../src/store');
  const st = createStore(file);
  try { const r = await st.readiness(); if (!r.ok) throw new Error('建表没成：' + r.failed.join()); } finally { await st.close(); }
  const db = await openRaw(file);
  try { for (const r of rows) await db.run('INSERT INTO providers (' + PROVIDER_COLS + ') VALUES (?,?,?,?,?,?,?,?,?,?,?)', ...r); } finally { await db.close(); }
}

module.exports = { onPg, openRaw, pgSql, dbText, inText, seedLegacyProviders };
