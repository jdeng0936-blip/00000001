// 列出还在用的 SQLite 专用写法（文件:行），给写 store-pg 的人逐条改（docs/tech-stack-options.md 第四节 1a 第 ③ 项）。只用 Node 自带的模块。
// 用法：node tools/sqlite-constructs.js            打印 Markdown 清单（docs/TODO.md 第 20 条贴的就是它）
//       node tools/sqlite-constructs.js --comment  打印 src/store.js 开头那段注释的内容
//       node tools/sqlite-constructs.js --write    把注释写回 src/store.js（SQLITE-LIST-BEGIN 和 SQLITE-LIST-END 之间）
// 只扫直接碰库的文件：SQLite 版的入口 src/store.js、按业务分的 src/store/sqlite/*.js（新加的块自动算进来）、tools/backup.js；
// 整行注释和 SQL 里的 -- 注释不算。位置写成“仓库里的路径:行”（src/store/sqlite/users.js:12）。test/store-async.test.js 从 src/store.js 开头和 docs/TODO.md 第 20 条的清单里按种类取出每个位置，和现扫的逐条比（条数、位置、先后），整段文字也要和这里生成的一样。
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SQLITE_DIR = 'src/store/sqlite';
// 每次现扫目录：拆出新的块不用改这里
const files = () => ['src/store.js', ...fs.readdirSync(path.join(ROOT, SQLITE_DIR)).filter((f) => f.endsWith('.js')).sort().map((f) => SQLITE_DIR + '/' + f), 'tools/backup.js'];
// [名字, 正则, store-pg 里怎么改]
const KINDS = [
  ['INSERT OR IGNORE', /INSERT OR IGNORE/g, 'INSERT … ON CONFLICT DO NOTHING；靠 rowCount 判断占到没有'],
  ['INSERT OR REPLACE', /INSERT OR REPLACE/g, 'INSERT … ON CONFLICT (…) DO UPDATE'],
  ['rowid', /\browid\b/g, '没有 rowid：排序改用 created_at 加主键；按批删用主键（或 ctid）'],
  ['AUTOINCREMENT', /AUTOINCREMENT/g, 'BIGINT GENERATED ALWAYS AS IDENTITY'],
  ['.changes', /\.changes\b/g, 'pg 的 rowCount（UPDATE 的“改到几行”语义一样，先数再写的几处另见 1a 第 ④ 项）'],
  ['BEGIN IMMEDIATE / COMMIT / ROLLBACK', /\b(BEGIN IMMEDIATE|COMMIT|ROLLBACK)\b/g, '每个事务从连接池拿一个连接：BEGIN … COMMIT，要锁的行用 SELECT … FOR UPDATE'],
  ['db.isTransaction', /\.isTransaction\b/g, '没有对应：就绪检查改成在单独的连接上 BEGIN 再 ROLLBACK'],
  ['PRAGMA', /\bPRAGMA\b/g, 'busy_timeout → lock_timeout/statement_timeout；secure_delete → 无（靠加密和备份期限）；table_info → information_schema.columns；integrity_check → 无'],
  ['sqlite_master', /\bsqlite_master\b/g, 'information_schema.tables / pg_indexes'],
  ['VACUUM INTO', /VACUUM INTO/g, '托管 PG 的快照和时间点恢复（docs/ops.md）'],
  ['DatabaseSync（驱动）', /\bDatabaseSync\b/g, 'pg 的 Pool（异步）']
];

function scan() {
  const out = KINDS.map(([name, re, fix]) => ({ name, fix, refs: [] }));
  for (const f of files()) {
    const lines = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n');
    let inList = false;
    lines.forEach((line, i) => {
      if (/SQLITE-LIST-BEGIN/.test(line)) { inList = true; return; }
      if (/SQLITE-LIST-END/.test(line)) { inList = false; return; }
      const s = line.trim();
      if (inList || s.startsWith('//') || s.startsWith('--')) return;
      KINDS.forEach(([, re], k) => { const n = (line.match(re) || []).length; for (let j = 0; j < n; j++) out[k].refs.push(f + ':' + (i + 1)); });
    });
  }
  return out;
}
// 同一行出现几次只写一次（条数另写）
const uniq = (refs) => [...new Set(refs)];

function markdown(rows) {
  return rows.filter((r) => r.refs.length).map((r) => '- **' + r.name + '**（' + r.refs.length + ' 处）：' + uniq(r.refs).join('、') + '。改法：' + r.fix).join('\n');
}
function comment(rows) {
  const out = [];
  for (const r of rows.filter((x) => x.refs.length)) {
    const refs = uniq(r.refs);
    for (let i = 0; i < refs.length; i += 6) out.push('// ' + (i ? '    ' : '- ' + r.name + '（' + r.refs.length + ' 处）：') + refs.slice(i, i + 6).join(' '));
  }
  out.push('// （以上是 2026-12 的位置；改了 src/store.js 或 src/store/sqlite/ 之后用 node tools/sqlite-constructs.js --write 重新生成。另外：全部语句用 ? 占位，pg 要改成 $1、$2…；布尔值存成 0/1 整数。）');
  return out.join('\n');
}
function writeBack() {
  const f = path.join(ROOT, 'src/store.js');
  // 写两遍：注释本身的行数变了会挪动下面的行号，第二遍按挪动后的位置写（行数不再变）
  for (let pass = 0; pass < 3; pass++) {
    const t = fs.readFileSync(f, 'utf8');
    const next = t.replace(/(\/\/ SQLITE-LIST-BEGIN\n)[\s\S]*?(\/\/ SQLITE-LIST-END)/, (m, a, b) => a + comment(scan()) + '\n' + b);
    if (next === t) return;
    fs.writeFileSync(f, next);
  }
}

module.exports = { scan, KINDS, files, comment, markdown };

if (require.main === module) {
  const arg = process.argv[2];
  if (arg === '--write') { writeBack(); console.log('已更新 src/store.js 开头的清单'); } else if (arg === '--comment') console.log(comment(scan()));
  else console.log(markdown(scan()));
}
