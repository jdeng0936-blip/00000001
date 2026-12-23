// 持久化层。两种实现，接口一样（同一套测试，test/store-parity.test.js 两边逐个比对返回值）：
// - 本文件：Node 自带的 SQLite（node:sqlite）。没设 DATABASE_URL 时用它（开发、npm test、单机部署）。
// - src/store-pg.js：PostgreSQL（docs/tech-stack-options.md 第四节 1a 第 ③ 项）。设了 DATABASE_URL 时用它。
// 选哪一种由文件末尾的 createStore 定（规则写在那里）；调用方都只 require('./store') 的 createStore，不用管是哪一种。
// 两种都按业务拆成几个文件（下面“按业务分的文件”），本文件是 SQLite 版的入口：接口和事务的规则写在这里，每一块的说明写在那一块的文件开头。
//
// ==== 接口和事务的规则（第 1a 阶段第 ② 项，2026-12） ====
// 1. 对外的每个方法都返回 Promise（createStore 返回的对象见文件末尾 api），调用方一律 await。只有三个例外不碰库、仍是同步的：
//    rateKey（只算哈希）、configureListing（只记一个设置）、schemaNames（建表语句里的名字，固定的清单）。
// 2. 调用方不持有事务：没有对外的 tx。要“几次写入要么都成、要么都不成”的，在本文件里写一个有名字的方法（例如 createChallengeWithMail、
//    issueInvoice、queueReminderMail、recordExamResult），放在对应业务块的文件里（src/store/sqlite/<块>.js），在里面用内部的 tx（this.tx）。
// 3. tx() 的回调必须完全同步：不能 await、不能返回 Promise。现在只有一个连接，回调里一旦 await，别的请求的语句就会跑进这个没提交的事务里，
//    被一起提交或回滚。tx 发现回调返回了 Promise 会回滚并报错；test/store-async.test.js 另有一条扫源码的检查（本文件和 src/store/sqlite/ 下每个文件的 tx 回调里不许出现 await）。
// 4. 有名字的方法可以收一个“生成邮件”之类的回调（mailFor、render）：它必须是纯函数，不碰 store。事务里调用对外的接口会直接抛错（见 api）。
// 5. 里面的实现（impl）仍是同步的 node:sqlite；对外的方法在调用的那一刻同步执行完，再把结果包成 Promise，所以一个方法本身不会和别的请求交错。
//    但调用方两次 await 之间可能插进别的请求：先查再写、必须一起成的，放进同一个方法（例如 addEvent 的 max、addInquiries 的重复检查）。
// 6. 按账号写一行的方法（addEvent、logDone、upsertLedger、createFormDraft、addInquiry、createSession、bindEmail、带 userId 的 enqueueMail、claimReminder、
//    claimChat、createProof、登录以后的 createChallenge、clearLedger 等）先查账号还在（mustUser；renewConsent 看 UPDATE 改到没有），不在就抛 goneError
//    （404、code 'gone'，服务器答 401）：调用方查过令牌之后账号可能被删掉。
//    和 PostgreSQL 的外键 ON DELETE CASCADE 对应，两种存储的返回和错误一样。saveChat、recordAiUsage 照旧是“账号不在就不写”。
// 7. 几台应用机共用一个库时要靠库的那几处（1a 第 ④ 项）：办法的编号在 src/store-pg.js 开头，每一处写在 src/store/pg/ 下那一块的文件开头；本文件的同名方法行为一样（例如助手的租约 claimChat、
//    花费的预留 admitChat、完成日期和“已完成”一起写的 saveUser doneLog）。SQLite 只用于单机，多台机器的测试只在 PostgreSQL 上有意义
//    （test/pg-concurrency.test.js 两边都跑，SQLite 那边是两个 app 共用一个 store）。
//
// ==== 按业务分的文件（两种存储同样的分法、同样的文件名：同一块的 SQLite 版和 PostgreSQL 版并排看） ====
// 块            内容                                                        SQLite                          PostgreSQL
// schema        建表和补列（SQLite）、表名清单、测试用的按表查              src/store/sqlite/schema.js      src/store/pg/schema.js（建表在 src/pg/*.sql）
// users         账号、令牌、保存概况、删号、别的设备的登录                  src/store/sqlite/users.js       src/store/pg/users.js
// email         邮箱绑定和解除、验证码、原邮箱的确认                        src/store/sqlite/email.js       src/store/pg/email.js
// maintenance   限流、留痕、定期清理、保存期限                              src/store/sqlite/maintenance.js src/store/pg/maintenance.js
// mail          发件箱、提醒邮件的开关和去重账本                            src/store/sqlite/mail.js        src/store/pg/mail.js
// chat          助手的对话、用量和花费、“资料库暂无”统计、租约和预留        src/store/sqlite/chat.js        src/store/pg/chat.js
// plan          事件、完成日期、缴费记录                                    src/store/sqlite/plan.js        src/store/pg/plan.js
// exams         日语考试的计划和成绩                                        src/store/sqlite/exams.js       src/store/pg/exams.js
// inquiries     咨询和服务商的回复                                          src/store/sqlite/inquiries.js   src/store/pg/inquiries.js
// forms         文书准备的草稿、等确认的稿、行政书士的核对                  src/store/sqlite/forms.js       src/store/pg/forms.js
// providers     服务商、入驻申请和审核、联系邮箱、新咨询通知                src/store/sqlite/providers.js   src/store/pg/providers.js
// billing       展示费账单、账单邮件的去重账本、老服务商的迁移              src/store/sqlite/billing.js     src/store/pg/billing.js
// 入口文件（本文件和 src/store-pg.js）只留：打开库或连接池、内部的 tx、readiness / ready / close、几个各块共用的小工具（log、mustUser…）、
// 把各块拼成一个对象、对外的包装。每块是一个函数 (c) => ({ 方法… })，c 是入口文件给的共用的东西；同名的方法拼的时候直接报错。
// 2026-12-09 从一个文件拆开，只搬代码：方法的原文、SQL、事务的范围和加锁的先后都没改（PG 那边整体少缩进两格）。
//
// ==== 还在用的 SQLite 专用写法（写 store-pg 时逐条改；docs/TODO.md 第 20 条有同一份清单；扫本文件、src/store/sqlite/ 下的文件和 tools/backup.js） ====
// SQLITE-LIST-BEGIN
// - INSERT OR IGNORE（6 处）：src/store/sqlite/billing.js:20 src/store/sqlite/billing.js:60 src/store/sqlite/billing.js:75 src/store/sqlite/mail.js:9 src/store/sqlite/mail.js:70 src/store/sqlite/mail.js:101
// - INSERT OR REPLACE（1 处）：src/store/sqlite/plan.js:38
// - rowid（19 处）：src/store/sqlite/billing.js:58 src/store/sqlite/billing.js:63 src/store/sqlite/forms.js:25 src/store/sqlite/forms.js:28 src/store/sqlite/forms.js:67 src/store/sqlite/mail.js:53
//     src/store/sqlite/mail.js:57 src/store/sqlite/mail.js:164 src/store/sqlite/mail.js:258 src/store/sqlite/maintenance.js:17 src/store/sqlite/providers.js:50 src/store/sqlite/providers.js:54
//     src/store/sqlite/providers.js:86 src/store/sqlite/providers.js:92 src/store/sqlite/users.js:109 src/store/sqlite/users.js:128
// - AUTOINCREMENT（2 处）：src/store/sqlite/schema.js:24 src/store/sqlite/schema.js:35
// - .changes（47 处）：src/store.js:118 src/store/sqlite/billing.js:22 src/store/sqlite/billing.js:44 src/store/sqlite/billing.js:45 src/store/sqlite/billing.js:49 src/store/sqlite/billing.js:50
//     src/store/sqlite/billing.js:60 src/store/sqlite/billing.js:75 src/store/sqlite/chat.js:31 src/store/sqlite/chat.js:71 src/store/sqlite/chat.js:87 src/store/sqlite/email.js:86
//     src/store/sqlite/email.js:92 src/store/sqlite/exams.js:28 src/store/sqlite/exams.js:32 src/store/sqlite/exams.js:47 src/store/sqlite/exams.js:51 src/store/sqlite/exams.js:52
//     src/store/sqlite/forms.js:43 src/store/sqlite/forms.js:48 src/store/sqlite/forms.js:64 src/store/sqlite/forms.js:97 src/store/sqlite/forms.js:108 src/store/sqlite/forms.js:114
//     src/store/sqlite/inquiries.js:52 src/store/sqlite/mail.js:18 src/store/sqlite/mail.js:70 src/store/sqlite/mail.js:71 src/store/sqlite/mail.js:101 src/store/sqlite/mail.js:102
//     src/store/sqlite/mail.js:169 src/store/sqlite/mail.js:176 src/store/sqlite/plan.js:27 src/store/sqlite/plan.js:30 src/store/sqlite/plan.js:40 src/store/sqlite/plan.js:75
//     src/store/sqlite/plan.js:76 src/store/sqlite/providers.js:99 src/store/sqlite/providers.js:100 src/store/sqlite/providers.js:104 src/store/sqlite/providers.js:105 src/store/sqlite/providers.js:115
//     src/store/sqlite/providers.js:117 src/store/sqlite/providers.js:167 src/store/sqlite/users.js:35 src/store/sqlite/users.js:47 src/store/sqlite/users.js:137
// - BEGIN IMMEDIATE / COMMIT / ROLLBACK（11 处）：src/store.js:140 src/store.js:142 src/store.js:144 src/store.js:159 src/store.js:160 src/store/sqlite/schema.js:129
//     src/store/sqlite/schema.js:130 src/store/sqlite/schema.js:131 src/store/sqlite/schema.js:203 src/store/sqlite/schema.js:208 src/store/sqlite/schema.js:210
// - db.isTransaction（1 处）：src/store.js:157
// - PRAGMA（5 处）：src/store.js:95 src/store.js:96 src/store/sqlite/schema.js:124 tools/backup.js:51 tools/backup.js:75
// - sqlite_master（4 处）：src/store.js:154 src/store/sqlite/schema.js:200 src/store/sqlite/schema.js:229 tools/backup.js:53
// - VACUUM INTO（1 处）：tools/backup.js:76
// - DatabaseSync（驱动）（6 处）：src/store.js:89 src/store.js:90 tools/backup.js:21 tools/backup.js:49 tools/backup.js:56 tools/backup.js:73
// （以上是 2026-12 的位置；改了 src/store.js 或 src/store/sqlite/ 之后用 node tools/sqlite-constructs.js --write 重新生成。另外：全部语句用 ? 占位，pg 要改成 $1、$2…；布尔值存成 0/1 整数。）
// SQLITE-LIST-END
const crypto = require('node:crypto');
// 常量、日期的算法和“库里的一行 → 接口返回的样子”和 store-pg 共用（src/store-common.js）
const {
  EMPTY_PROFILE, MAX_ATTEMPTS, LEDGER_MAX, KB_GAP_DAYS, CODE_TTL_MS, PROOF_TTL_MS, UNAUTH_PURPOSES,
  addDays, jstToday, RETENTION, monthsBefore, safeCode, isoOf, hash, ledgerVals, SYNC_METHODS, IN_TX_MSG, goneError, rateHashWhere
} = require('./store-common');
// 按业务分的块（文件开头的清单；顺序就是拼进去的顺序）
const { openSchema } = require('./store/sqlite/schema');
const AREAS = [
  require('./store/sqlite/schema'), require('./store/sqlite/users'), require('./store/sqlite/email'), require('./store/sqlite/maintenance'),
  require('./store/sqlite/mail'), require('./store/sqlite/chat'), require('./store/sqlite/plan'), require('./store/sqlite/exams'),
  require('./store/sqlite/inquiries'), require('./store/sqlite/forms'), require('./store/sqlite/providers'), require('./store/sqlite/billing')
];

// opts.clock：返回毫秒时间的函数，测试里用它拨时间（验证码过期、限流窗口）。
// opts.trace（只给测试用）：trace('begin' | 'commit' | 'rollback') 在最外层事务的开始和结束时调，trace('call', 方法名) 在每次调用对外的接口时调。
// opts.testTx（只给测试用）：对外多一个 _testTx(fn)，在内部事务里调 fn(impl)，用来证明“回调是异步的会被拒绝并回滚”（test/store-async.test.js）。
function createSqliteStore(file, opts) {
  const clock = (opts && opts.clock) || (() => Date.now());
  const trace = (opts && typeof opts.trace === 'function') ? opts.trace : null;
  // 用到 SQLite 时才加载 node:sqlite（用 PostgreSQL 的进程不加载它，也就不打印 SQLite 的实验性提示）
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file || ':memory:');
  // 这两项要在建表之前设好。
  // busy_timeout：定时提醒可以由另一个进程跑（npm run remind），对方正在写的时候等一等，不直接报“数据库忙”（建表那一步也要读库，同样会撞上）。
  // secure_delete：删掉的行（邮箱、备注、邮件正文）在文件里用零盖掉，不留在空闲页里。备份文件不归这里管，要按同样的期限清理。
  // opts.busyTimeoutMs 只给测试用（库被别的连接占着时，就绪检查不用等满 10 秒）
  db.exec('PRAGMA busy_timeout = ' + (opts && Number.isInteger(opts.busyTimeoutMs) ? opts.busyTimeoutMs : 10000));
  db.exec('PRAGMA secure_delete = ON');
  // 建表、给旧库补列和索引（src/store/sqlite/schema.js 的 openSchema，原来就在这里）
  const { cols, SCHEMA_NAMES, migrated } = openSchema(db);
  const now = () => new Date(clock()).toISOString();
  let txDepth = 0;
  const ledgerWrite = (userId, it, had) => {
    const t = now(), v = ledgerVals(it);
    if (had) db.prepare('UPDATE ledger_items SET via=?, due=?, due_src=?, paid_on=?, on_time=?, method=?, receipt=?, backfill=?, updated_at=? WHERE id=?').run(...v, t, had.id);
    else db.prepare('INSERT INTO ledger_items (via, due, due_src, paid_on, on_time, method, receipt, backfill, updated_at, id, user_id, kind, period, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...v, t, crypto.randomUUID(), userId, it.kind, it.period, t);
  };
  // 宽限天数（展示规则用），由 configureListing 设
  const listing = { graceDays: 7 };
  const log = (userId, action, detail) => db.prepare('INSERT INTO audit (at,user_id,action,detail) VALUES (?,?,?,?)').run(now(), userId || null, action, detail ? JSON.stringify(detail) : null);
  // 限流记录里按这个值（账号、邮箱）记的全部删掉。bucket 是“前缀:哈希”或“前缀:哈希:哈希”
  // 原邮箱的确认（见 createProof）。findProof 只查，useProof 查到就用掉（要在事务里调）。
  const findProof = (userId, action, token, email) => {
    if (typeof token !== 'string' || !token || token.length > 100 || !['change', 'remove'].includes(action)) return null;
    return db.prepare('SELECT id FROM email_challenges WHERE code_hash=? AND purpose=? AND user_id=? AND email=? AND used_at IS NULL AND expires_at>?')
      .get(hash('proof:' + token), 'ok-' + action, userId, email, isoOf(clock())) || null;
  };
  const useProof = (userId, action, token, email) => {
    const r = findProof(userId, action, token, email);
    return !!r && db.prepare('UPDATE email_challenges SET used_at=? WHERE id=? AND used_at IS NULL').run(now(), r.id).changes === 1;
  };
  // 删号、换绑和解除邮箱时：限流记录里按这个值（账号、邮箱）记的全部删掉（按行数的 rate_events 和按分钟累计的 rate_minutes 两张表，
  // 按分钟的现在只有全站的 chat-all，key 是 hash('all')，不会删到；机制是通用的，以后有按账号按分钟记的规则也一起删）。
  // 按 key 里第一个或第二个哈希等于 hash(v) 找（两个表达式索引，lateSql 的 rate_hash1、rate_hash2 等；和原来的 LIKE '%:哈希%' 删的是同样的行，见 src/store-common.js 的 rateKeyOf）
  const dropRate = (v) => {
    for (const t of ['rate_events', 'rate_minutes']) db.prepare('DELETE FROM ' + t + ' WHERE ' + rateHashWhere('instr', '?1')).run(hash(v));
  };
  // 按账号写一行之前先查账号还在（和 PostgreSQL 的外键 ON DELETE CASCADE 对应）：调用方两次 await 之间账号可能被删掉，
  // 这里和写入在同一个方法里同步执行，删号之后不会再写进没有主人的行，两种存储都抛同一个 goneError
  const mustUser = (userId) => { if (userId && !db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) throw goneError(); };
  const touchInquiry = (id) => db.prepare('UPDATE inquiries SET last_at=? WHERE id=?').run(now(), id);
  const inqUser = (id) => { const r = db.prepare('SELECT user_id FROM inquiries WHERE id=?').get(id); return r ? r.user_id : null; };

  const impl = {
    EMPTY_PROFILE,
    // ---- 事务：fn 里的几次写入要么都成，要么都不成 ----
    // 可以套用：已经在 tx 里时直接执行（日语考试的“记结果并改我的情况”在外层开事务，里面的增删改也各自用 tx）
    // 只在本文件和 src/store/sqlite/ 的业务块里用（this.tx，不对外）。回调必须完全同步：返回了 Promise（async 函数、里面有 await）就回滚并抛错，见文件开头第 3 条。
    tx(fn) {
      const notAsync = (r) => { if (r && typeof r.then === 'function') throw new Error('store.tx：事务回调不能是异步的（不能 await、不能返回 Promise）'); return r; };
      if (txDepth > 0) { txDepth++; try { return notAsync(fn()); } finally { txDepth--; } }
      db.exec('BEGIN IMMEDIATE'); txDepth = 1;
      if (trace) trace('begin');
      try { const r = notAsync(fn()); txDepth = 0; db.exec('COMMIT'); if (trace) trace('commit'); return r; } catch (e) {
        txDepth = 0;
        try { db.exec('ROLLBACK'); } catch (e2) { /* 事务已经不在了 */ }
        if (trace) trace('rollback');
        throw e;
      }
    },
    // 就绪检查（GET /api/ready）：readable 读得了表结构；migrations 建表和补列都做过了（每张表、每个索引都在，users 有 version 列，inquiries 有 form_draft_id、form_snapshot，form_reviews 有 attested_at）；writable 库能写
    // （开一个写事务、写一行再回滚，库文件或所在目录只读、磁盘挂成只读、被别的进程一直占着写锁时都不过）。什么都不留下。
    readiness() {
      const failed = [];
      try {
        const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all().map((r) => r.name));
        if (!SCHEMA_NAMES.every((n) => have.has(n)) || !migrated()) failed.push('migrations');
      } catch (e) { failed.push('readable'); } // 读不了（库坏了、被别的进程排他地锁着），不算没迁移
      if (!db.isTransaction) {
        try {
          db.exec('BEGIN IMMEDIATE');
          try { db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)').run('ready-probe', 0); } finally { db.exec('ROLLBACK'); }
        } catch (e) { failed.push('writable'); }
      }
      return { ok: !failed.length, failed };
    },
    // 等库打开好（命令行的定时任务先调它，打不开时说清楚原因后退出）。SQLite 在 createStore 时已经同步打开，打不开当场就抛错，这里什么都不做；
    // store-pg 的同名方法等连上数据库、迁移做完
    ready() {},
    close() { db.close(); }
  };
  // 各业务块的方法拼进 impl（块的清单在文件开头）。c 是各块共用的东西；方法里的 this 是拼好的 impl。同名的方法直接报错，不会悄悄盖掉
  const c = { db, clock, now, log, mustUser, dropRate, findProof, useProof, ledgerWrite, listing, touchInquiry, inqUser, cols, SCHEMA_NAMES };
  for (const area of AREAS) {
    const m = area(c);
    for (const k of Object.keys(m)) if (Object.hasOwn(impl, k)) throw new Error('store 的方法重名：' + k);
    Object.assign(impl, m);
  }

  // ---- 对外的接口（见文件开头的规则） ----
  // 每个方法同步执行 impl 里的同名方法，把结果包成 Promise（出错时是被拒绝的 Promise）。tx 不对外。
  // 事务回调（同步的）里调用对外的接口直接抛错，不返回 Promise：回调里本来就不能 await，这样写错了马上就会发现（事务回滚）。
  const INTERNAL = new Set(['tx']);
  const api = {};
  for (const [k, v] of Object.entries(impl)) {
    if (INTERNAL.has(k)) continue;
    if (typeof v !== 'function') { api[k] = v; continue; }
    if (SYNC_METHODS.has(k)) { api[k] = v.bind(impl); continue; }
    api[k] = function () {
      if (txDepth > 0) throw new Error(IN_TX_MSG(k));
      if (trace) trace('call', k);
      try { return Promise.resolve(impl[k].apply(impl, arguments)); } catch (e) { return Promise.reject(e); }
    };
  }
  if (opts && opts.testTx) api._testTx = (fn) => { try { return Promise.resolve(impl.tx(() => fn(impl))); } catch (e) { return Promise.reject(e); } };
  api.backend = 'sqlite';
  return api;
}

// ---- 选存储（唯一的入口：服务器、定时任务、工具、eval、测试都调它） ----
// - 没设 DATABASE_URL（env 或 opts.databaseUrl）：SQLite。file 为空或 ':memory:' 时是内存里的临时库。
// - 设了 DATABASE_URL：PostgreSQL（src/store-pg.js）。库由 DATABASE_URL 定，file 不用；表放在 PG_SCHEMA（默认 public）。
//   例外：file 为空或 ':memory:'（eval 每题一个临时库、备份核对拿表名）仍是 SQLite 的内存库，不会写进 PostgreSQL 里的正式数据。
// - PG_TEST_SCHEMAS=1（只给测试用，npm run test:pg 设）：每次 createStore 用自己的 schema，测试之间互不影响：
//   file 为空或 ':memory:' 时新建一个随机名字的；给了 file 时按 file 的路径算一个固定的名字（同一个文件再打开是同一份数据，和 SQLite 一样）。
// - opts.backend：'sqlite' 或 'pg'，强制用哪一种（测试和 tools 用）。
function storeKind(file, opts, env) {
  opts = opts || {}; env = env || process.env;
  if (opts.backend === 'sqlite' || opts.backend === 'pg') return opts.backend;
  if (opts.backend != null) throw new Error('opts.backend 只能是 sqlite 或 pg');
  const url = opts.databaseUrl || env.DATABASE_URL;
  if (!url) return 'sqlite';
  if ((!file || file === ':memory:') && env.PG_TEST_SCHEMAS !== '1') return 'sqlite';
  return 'pg';
}
function createStore(file, opts) {
  if (storeKind(file, opts) === 'pg') return require('./store-pg').createPgStore(file, opts);
  return createSqliteStore(file, opts);
}
module.exports = { createStore, createSqliteStore, storeKind, EMPTY_PROFILE, LEDGER_MAX, KB_GAP_DAYS, RETENTION, monthsBefore, MAX_ATTEMPTS, CODE_TTL_MS, PROOF_TTL_MS, addDays, jstToday, safeCode, UNAUTH_PURPOSES };
