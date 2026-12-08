// 把现有的 SQLite 库搬进 PostgreSQL（换库那一次用；docs/ops.md“PostgreSQL”的“从 SQLite 搬过来”）。
// 用法：DATABASE_URL=… [PG_SCHEMA=…] node tools/migrate-sqlite-to-pg.js [--skip-orphans] [--tmp-dir 目录] [SQLite 库文件]
//   库文件不给就用 DB_FILE（和 npm start 一样，默认项目根目录的 zairyu.db）。先停掉网页进程和定时任务（不再有写入），再跑。
//
// 做法：
// 1. 不动原来的库文件：先用 SQLite 的在线备份复制一份（页一级的复制，rowid 和原来一样），用现在的代码打开这份副本
//    （补上新版本的表和列），之后只读这份副本。跑完删掉副本。副本放在库文件旁边的 .zn-migrate-XXXX 目录（0700）里，或 --tmp-dir 指的目录：
//    要有库文件 1.2 倍加 16MB 的空间，先查，不够直接报。不用系统临时目录（容器里的 /tmp 是 64MB 的 tmpfs）。
// 2. PostgreSQL 先迁移到最新（src/pg/，和 npm run db:migrate 一样），然后在**一个事务**里：锁住全部表、确认每张表都是空的
//    （不是空的就拒绝，什么都不写）、按建表的先后一张一张地搬（users 在最前，外键才对得上）、把 identity 列的序列接到最大值之后、
//    逐表核对行数和校验值，全部对上才提交；任何一步出错整个回滚，PostgreSQL 还是空的。
// 3. 列：两边同名的列照搬；PostgreSQL 里只用来排序的 seq 列（src/pg/001_init.sql 开头）取 SQLite 的 rowid（同一毫秒写进去的几行先后不变）；
//    audit、rate_events 的自增编号照搬，序列接到最大值之后。SQLite 有而 PostgreSQL 没有的列：代码版本不一致，拒绝。
// 4. 校验值：两边都按全部列排序（文字按字节比较，NULL 在前），每一行的值转成文字后算 sha256。PostgreSQL 这边用服务器端游标分批读。
// 5. 没有主人的行（SQLite 以前删号和写入同时发生时可能留下的、user_id 指向已经不存在的账号的行，或指向已经删掉的咨询的回复、核对）：
//    PostgreSQL 有外键，搬不进去。
//    默认列出各表的条数后拒绝；加 --skip-orphans 时不搬这些行（只是数量写进结果）。
// pg-boss 的表（PGBOSS_SCHEMA）不搬：里面只有排着的定时任务，没有数据，新环境的工作者启动时会自己建。
// 输出一行 JSON：{ msg: 'migrate.sqlite-to-pg', schema, tables: { 表: { rows, sha256 } }, skippedOrphans, ms }，只有数量和校验值，没有内容。
// 出错时打印一行原因（DATABASE_URL 的密码换成 ***），退出码 1。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pg = require('pg');
const { migrate, MIGRATIONS, IDENT, quoteIdent } = require('../src/pg/migrate');
const { redactText, secretsOf, pgConfig, assertTls } = require('../src/store-pg');

// 全部表，按建表的先后（users 最前；按账号的表的外键都指向它）
const PG_TABLES = MIGRATIONS.flatMap((m) => [...m.sql.matchAll(/^CREATE TABLE (\w+)/gm)].map((x) => x[1]));
// 每一行转成一段文字（两边一样）：NULL 和文字分得开
const rowText = (vals) => JSON.stringify(vals.map((v) => (v === null || v === undefined ? null : String(v))));
const qi = (s) => '"' + String(s).replace(/"/g, '""') + '"';

async function run(o) {
  const env = o.env || process.env;
  const url = env.DATABASE_URL;
  if (!url) throw new Error('没有设 DATABASE_URL（要搬到哪个 PostgreSQL）');
  assertTls(url, env);
  const file = path.resolve(o.file || env.DB_FILE || path.join(__dirname, '..', 'zairyu.db'));
  if (!fs.existsSync(file)) throw new Error('SQLite 库文件不存在：' + file);
  const schema = env.PG_SCHEMA || 'public';
  if (!IDENT.test(schema)) throw new Error('PG_SCHEMA 只能是小写字母、数字和下划线');
  const t0 = Date.now();
  const sqlite = require('node:sqlite');
  const { createSqliteStore } = require('../src/store');

  // 1. 复制一份、用现在的代码打开（补表补列）。副本默认放在库文件旁边（容器里是 /data 卷）：不放系统临时目录，
  //    compose 里容器的 /tmp 只是 64MB 的 tmpfs，正式的库一大就“磁盘已满”。--tmp-dir 可以另指。副本里有个人信息：目录 0700，跑完删掉。
  const base = path.resolve(o.tmpDir || path.dirname(file));
  const need = ['', '-wal'].reduce((n, x) => { try { return n + fs.statSync(file + x).size; } catch (e) { return n; } }, 0);
  let fsInfo = null;
  try { fsInfo = (o.statfs || fs.statfsSync)(base); } catch (e) { throw new Error('放临时副本的目录用不了：' + base + '（' + (e.code || e.message) + '；用 --tmp-dir 指到别处）'); }
  const free = Number(fsInfo.bavail) * Number(fsInfo.bsize), want = Math.ceil(need * 1.2) + 16 * 1024 * 1024;
  if (free < want) throw new Error('放临时副本的目录空间不够：' + base + ' 要约 ' + Math.ceil(want / 1048576) + ' MB，只剩 ' + Math.floor(free / 1048576) + ' MB（用 --tmp-dir 指到空间够的地方）');
  const tmp = fs.mkdtempSync(path.join(base, '.zn-migrate-'));
  fs.chmodSync(tmp, 0o700);
  const copy = path.join(tmp, 'copy.db');
  let src = null, c = null;
  try {
    const orig = new sqlite.DatabaseSync(file, { readOnly: true });
    try { await sqlite.backup(orig, copy); } finally { orig.close(); }
    const st = createSqliteStore(copy, {}); await st.close();
    src = new sqlite.DatabaseSync(copy, { readOnly: true });
    // 64 位整数按 BigInt 读，不丢精度
    const prep = (sql) => { const s = src.prepare(sql); s.setReadBigInts(true); return s; };
    const sqliteCols = (t) => src.prepare('PRAGMA table_info(' + qi(t) + ')').all().map((r) => r.name);
    const sqliteHas = new Set(src.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
    const missing = PG_TABLES.filter((t) => !sqliteHas.has(t));
    if (missing.length) throw new Error('SQLite 库里少了表：' + missing.join('、') + '（代码版本不一致）');

    // 2. PostgreSQL：先迁移到最新
    const cfg = pgConfig(env);
    c = new pg.Client({ connectionString: url, connectionTimeoutMillis: cfg.connectTimeoutMs, statement_timeout: 0, lock_timeout: cfg.lockTimeoutMs, application_name: 'zairyu-navi-migrate-sqlite',
      // 全部按文字读：校验值和 SQLite 那边一样算
      types: { getTypeParser: () => (v) => v } });
    await c.connect();
    await migrate(c, schema);
    await c.query('BEGIN');
    try {
      await c.query('SET LOCAL search_path TO ' + quoteIdent(schema));
      // 两边的列
      const pgColsAll = (await c.query('SELECT table_name, column_name, is_identity, ordinal_position FROM information_schema.columns WHERE table_schema=$1 ORDER BY table_name, ordinal_position', [schema])).rows;
      const colsOf = (t) => pgColsAll.filter((r) => r.table_name === t);
      // 外键（指向 users 的按账号的表；003 号迁移以后还有 replies、form_reviews 指向 inquiries）：没有主人的行搬不进去
      const fks = (await c.query(`SELECT cl.relname AS t, a.attname AS col, rc.relname AS rt, ra.attname AS rcol FROM pg_constraint k JOIN pg_class cl ON cl.oid=k.conrelid JOIN pg_namespace n ON n.oid=cl.relnamespace
        JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=k.conkey[1] JOIN pg_class rc ON rc.oid=k.confrelid JOIN pg_attribute ra ON ra.attrelid=k.confrelid AND ra.attnum=k.confkey[1]
        WHERE k.contype='f' AND n.nspname=$1 ORDER BY cl.relname, a.attname`, [schema])).rows;
      // 锁住全部表（别的进程这时写不进来），再确认都是空的
      await c.query('LOCK TABLE ' + PG_TABLES.map(qi).join(', ') + ' IN ACCESS EXCLUSIVE MODE');
      const notEmpty = [];
      for (const t of PG_TABLES) if ((await c.query('SELECT EXISTS (SELECT 1 FROM ' + qi(t) + ') AS x')).rows[0].x === 't') notEmpty.push(t);
      if (notEmpty.length) throw new Error('PostgreSQL 的 ' + schema + ' 里已经有数据（' + notEmpty.join('、') + '）：只往空库里搬，什么都没写');

      // 每张表“有主人”的条件（SQLite 的写法）。指向的那一行本身没有主人（例如咨询的账号删了）时，它下面的行也算没有主人（按建表先后，父表先算好）
      const okWhere = {};
      const plan = PG_TABLES.map((t) => {
        const have = new Set(sqliteCols(t));
        const pc = colsOf(t);
        const extra = [...have].filter((x) => !pc.some((p) => p.column_name === x));
        if (extra.length) throw new Error('表 ' + t + ' 的列 ' + extra.join('、') + ' 在 PostgreSQL 里没有（代码版本不一致）');
        // 每一列：PG 的列名、SQLite 那边取什么（同名的列，或者 seq 取 rowid）
        const cols = [];
        for (const p of pc) {
          if (have.has(p.column_name)) cols.push({ pg: p.column_name, lite: qi(p.column_name), identity: p.is_identity === 'YES' });
          else if (p.column_name === 'seq' && p.is_identity === 'YES') cols.push({ pg: 'seq', lite: 'rowid', identity: true, seq: true });
          // 其他只在 PG 里有的列：用默认值（目前没有）
        }
        const fk = fks.filter((f) => f.t === t);
        const orphanWhere = fk.length ? fk.map((f) => '(' + qi(f.col) + ' IS NULL OR ' + qi(f.col) + ' IN (SELECT ' + qi(f.rcol) + ' FROM ' + qi(f.rt) + (okWhere[f.rt] ? ' WHERE ' + okWhere[f.rt] : '') + '))').join(' AND ') : null;
        okWhere[t] = orphanWhere;
        return { t, cols, orphanWhere };
      });
      // 没有主人的行
      const orphans = {};
      for (const p of plan) if (p.orphanWhere) { const n = Number(prep('SELECT COUNT(*) AS n FROM ' + qi(p.t) + ' WHERE NOT (' + p.orphanWhere + ')').get().n); if (n) orphans[p.t] = n; }
      if (Object.keys(orphans).length && !o.skipOrphans) throw new Error('SQLite 库里有没有主人的行（指向的账号或咨询已经删了）：' + Object.entries(orphans).map(([t, n]) => t + ' ' + n + ' 行').join('，') + '。确认不要以后加 --skip-orphans 再跑');

      // 3. 一张一张地搬，搬完逐表核对
      const tables = {};
      for (const p of plan) {
        const where = p.orphanWhere && o.skipOrphans ? ' WHERE ' + p.orphanWhere : '';
        const order = p.cols.filter((x) => !x.seq).map((x) => x.lite + ' NULLS FIRST').concat(p.cols.filter((x) => x.seq).map((x) => x.lite)).join(', ');
        const sel = 'SELECT ' + p.cols.map((x, i) => x.lite + ' AS c' + i).join(', ') + ' FROM ' + qi(p.t) + where;
        const n = p.cols.length, per = Math.max(1, Math.min(1000, Math.floor(60000 / n)));
        const head = 'INSERT INTO ' + qi(p.t) + ' (' + p.cols.map((x) => qi(x.pg)).join(', ') + ')' + (p.cols.some((x) => x.identity) ? ' OVERRIDING SYSTEM VALUE' : '') + ' VALUES ';
        let batch = [], rows = 0;
        const flush = async () => {
          if (!batch.length) return;
          const args = [], parts = [];
          for (const r of batch) { parts.push('(' + r.map((v) => { args.push(v); return '$' + args.length; }).join(', ') + ')'); }
          await c.query(head + parts.join(', '), args);
          batch = [];
        };
        for (const r of prep(sel).iterate()) {
          const vals = p.cols.map((x, i) => { const v = r['c' + i]; if (v instanceof Uint8Array) throw new Error('表 ' + p.t + ' 里有二进制的值（没有对应的列类型）'); return v === null ? null : typeof v === 'bigint' ? v.toString() : v; });
          batch.push(vals); rows++;
          if (batch.length >= per) await flush();
        }
        await flush();
        // identity 列的序列接到最大值之后（之后新写的编号不和搬过来的重）
        for (const x of p.cols.filter((y) => y.identity)) {
          await c.query('SELECT setval(pg_get_serial_sequence($1, $2), GREATEST(COALESCE((SELECT MAX(' + qi(x.pg) + ') FROM ' + qi(p.t) + '), 0), 1), (SELECT MAX(' + qi(x.pg) + ') IS NOT NULL FROM ' + qi(p.t) + '))', [quoteIdent(schema) + '.' + qi(p.t), x.pg]);
        }
        // 核对：行数、校验值
        const hl = crypto.createHash('sha256');
        let nl = 0;
        for (const r of prep(sel + ' ORDER BY ' + order).iterate()) { hl.update(rowText(p.cols.map((x, i) => r['c' + i])) + '\n'); nl++; }
        const pgOrder = p.cols.filter((x) => !x.seq).map((x) => qi(x.pg) + ' NULLS FIRST').concat(p.cols.filter((x) => x.seq).map((x) => qi(x.pg))).join(', ');
        await c.query('DECLARE zn_check NO SCROLL CURSOR FOR SELECT ' + p.cols.map((x) => qi(x.pg)).join(', ') + ' FROM ' + qi(p.t) + ' ORDER BY ' + pgOrder);
        const hp = crypto.createHash('sha256');
        let np = 0;
        for (;;) {
          const got = (await c.query({ text: 'FETCH 2000 FROM zn_check', rowMode: 'array' })).rows;
          if (!got.length) break;
          for (const r of got) { hp.update(rowText(r) + '\n'); np++; }
        }
        await c.query('CLOSE zn_check');
        const a = hl.digest('hex'), b = hp.digest('hex');
        if (nl !== rows || np !== rows || a !== b) throw new Error('表 ' + p.t + ' 核对没过（SQLite ' + nl + ' 行，PostgreSQL ' + np + ' 行' + (a !== b ? '，校验值不一样' : '') + '）：已回滚，PostgreSQL 还是空的');
        tables[p.t] = { rows, sha256: a.slice(0, 16) };
      }
      await c.query('COMMIT');
      return { schema, tables, skippedOrphans: o.skipOrphans ? orphans : {}, ms: Date.now() - t0 };
    } catch (e) {
      try { await c.query('ROLLBACK'); } catch (e2) { /* 连接已经断了 */ }
      throw e;
    }
  } finally {
    if (src) src.close();
    if (c) await c.end().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { run };

if (require.main === module) {
  process.umask(0o077); // 临时副本里有个人信息
  const args = process.argv.slice(2);
  const skipOrphans = args.includes('--skip-orphans');
  let tmpDir = null;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--skip-orphans') continue;
    if (args[i] === '--tmp-dir') { tmpDir = args[++i] || ''; continue; }
    if (args[i].startsWith('--tmp-dir=')) { tmpDir = args[i].slice(10); continue; }
    rest.push(args[i]);
  }
  (async () => {
    if (rest.length > 1 || rest.some((a) => a.startsWith('--')) || tmpDir === '') throw new Error('用法：node tools/migrate-sqlite-to-pg.js [--skip-orphans] [--tmp-dir 目录] [SQLite 库文件]');
    const r = await run({ file: rest[0], skipOrphans, tmpDir });
    console.log(JSON.stringify(Object.assign({ t: new Date().toISOString(), msg: 'migrate.sqlite-to-pg' }, r)));
  })().catch((e) => {
    console.error('搬库失败：' + redactText(String(e && e.message ? e.message : e), secretsOf(process.env.DATABASE_URL || '')).slice(0, 400));
    process.exit(1);
  });
}
