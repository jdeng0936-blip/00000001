// PostgreSQL 版的存储（docs/tech-stack-options.md 第四节 1a 第 ③ 项）。接口和 src/store.js（SQLite）一样：同样的方法、参数、返回值和错误
// （test/store-parity.test.js 两边跑同一套操作逐个比对）。设了 DATABASE_URL 时由 src/store.js 的 createStore 选它，调用方不用改。
// 本文件是 PostgreSQL 版的入口：连接、事务和先查再写的规则写在这里；方法按业务拆在 src/store/pg/ 下（和 src/store/sqlite/ 同样的文件名，清单在下面）。
//
// ==== 连接 ====
// - pg 的连接池（PG_POOL_MAX，默认 10）。每个连接设 statement_timeout（PG_STATEMENT_TIMEOUT_MS，默认 15000）、
//   idle_in_transaction_session_timeout（PG_IDLE_TX_TIMEOUT_MS，默认 30000）、lock_timeout（PG_LOCK_TIMEOUT_MS，默认 10000，对应 SQLite 的 busy_timeout），
//   search_path 设成表所在的 schema（PG_SCHEMA，默认 public；在连接池的 onConnect 里设，设好才把连接交出去）。
// - 事务、迁移、就绪检查借出去的连接都听着 error 事件（checkout）：借着的时候被数据库断开（事务里空闲超时、数据库重启）不会让进程崩，
//   这个连接还回去时被丢掉，下一次换新连接。
// - TLS 按 DATABASE_URL 里的参数：托管 PG 用 sslmode=verify-full 加 sslrootcert=云厂商的 CA 文件（README“数据库”）。
//   连的不是本机时不是 verify-full 就不启动（tlsProblem；本地开发确实不加密时 PG_ALLOW_INSECURE=1），pg-boss 和两个工具用同一个检查。
// - DATABASE_URL 里可能有密码（user:密码@ 或 ?password=）：不写进日志；出错的说明里出现密码时换成 ***（secretsOf、redactText）。
// - 文字里的空字符（U+0000）text 存不了：服务器收请求时就 422；万一到了这里，clean 把 22021 换成同样的 422（textError），不变成 500。
// - 打开时先迁移表结构（src/pg/migrate.js，带 advisory lock，多个进程同时启动也只建一次）；PG_MIGRATE=0 时不迁移，由部署先跑 npm run db:migrate。
//   每个方法都先等它做完；没做成的话正在等的调用报那个错，之后的调用再试一次（启动时数据库还没起来也不会一直坏下去）。
//
// ==== 事务 ====
// 内部的 tx(fn) 从连接池拿一个连接：BEGIN … COMMIT（出错 ROLLBACK），fn 收到绑在这个连接上的一套方法（可以 await）。套用时（已经在 tx 里）直接执行。
// 序列化失败和死锁（40001、40P01）整个事务重做，最多 3 次。生成邮件的回调（mailFor、mail、render）照旧必须是纯函数：
// 事务里调用对外的接口直接抛错（AsyncLocalStorage 记着“现在在事务里”），和 SQLite 那边一样。
//
// ==== 几个进程同时写同一个库时的先查再写（1a 第 ④ 项：几台应用机、单独的 npm run jobs 共用一个 PostgreSQL） ====
// SQLite 靠“一个方法同步执行完”（单机部署），这里每一处都要用库的办法：
// ① SELECT … FOR UPDATE / FOR SHARE / FOR NO KEY UPDATE 锁住那一行；② 条件 UPDATE（WHERE 里带上原来的状态）看 rowCount 或 RETURNING；
// ③ INSERT … ON CONFLICT（DO NOTHING 看 rowCount，DO UPDATE 合并计数）；④ pg_advisory_xact_lock（按“schema:种类:键”的哈希，事务结束自动放开）；
// ⑤ 外键 ON DELETE CASCADE（按账号的表指向 users，删号和写入同时发生时不留下没有主人的行）。
// 多台机器的测试在 test/pg-concurrency.test.js（两个连接池各接一个 createApp，同时打；助手的占位、花费上限、发件箱、事件上限另有故意改坏的版本，证明测得出来）。
// 每一处用的是哪一种办法，写在那一块的文件开头（src/store/pg/<块>.js，块的清单在下面），代码旁边另有注释。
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
// 入口文件（src/store.js 和本文件）只留：打开库或连接池、内部的 tx、readiness / ready / close、几个各块共用的小工具（log、mustUser…）、
// 把各块拼成一个对象、对外的包装。每块是一个函数 (c) => ({ 方法… })，c 是入口文件给的共用的东西；同名的方法拼的时候直接报错。
// 2026-12-09 从一个文件拆开，只搬代码：方法的原文、SQL、事务的范围和加锁的先后都没改（PG 那边整体少缩进两格）。
//
// ==== 和 SQLite 的写法对应（docs/TODO.md 第 20 条的清单） ====
// INSERT OR IGNORE → ON CONFLICT DO NOTHING（rowCount）；INSERT OR REPLACE → ON CONFLICT (…) DO UPDATE；rowid 排序 → seq 列（见 src/pg/001_init.sql）；
// 按批删用主键；AUTOINCREMENT → identity；.changes → rowCount；多参数 MAX → GREATEST（只在 SQLite 打开旧库时用，PG 没有旧库）；
// PRAGMA table_info、sqlite_master → pg_catalog；? → $1、$2…；instr → strpos（限流 key 的表达式索引，src/store-common.js 的 rateHashExprs）；布尔值照旧是 0/1 整数，接口的返回一样。
const crypto = require('node:crypto');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const pg = require('pg');
const { migrate, SCHEMA_NAMES, LATEST, quoteIdent, IDENT } = require('./pg/migrate');
const {
  EMPTY_PROFILE, isoOf, hash, ledgerVals, goneError, textError, SYNC_METHODS, IN_TX_MSG, rateHashWhere
} = require('./store-common');
// 按业务分的块（文件开头的清单；顺序就是拼进去的顺序）
const AREAS = [
  require('./store/pg/schema'), require('./store/pg/users'), require('./store/pg/email'), require('./store/pg/maintenance'),
  require('./store/pg/mail'), require('./store/pg/chat'), require('./store/pg/plan'), require('./store/pg/exams'),
  require('./store/pg/inquiries'), require('./store/pg/forms'), require('./store/pg/providers'), require('./store/pg/billing')
];

// int8（COUNT、BIGINT 列）和 numeric（SUM）在 pg 里默认是字符串：这里转成 Number（都远小于 2^53），接口返回的和 SQLite 一样是数字。
// 只给这个连接池用（不改 pg 全局的设置）。
const TYPES = {
  getTypeParser(oid, format) {
    if (oid === 20 || oid === 1700) return (v) => (v === null ? null : Number(v));
    return pg.types.getTypeParser(oid, format);
  }
};
// 重做的错误：序列化失败、死锁
const RETRY = new Set(['40001', '40P01']);
const TX_TRIES = 3;

// 环境变量里的整数设置：没设用默认，写错了不启动（报一行原因）
function intEnv(env, name, def, min, max) {
  const v = env[name];
  if (v == null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(name + ' 须是 ' + min + ' 到 ' + max + ' 的整数');
  return n;
}
// 连接池的设置（数字设置写错了在这里报）
function pgConfig(env) {
  env = env || process.env;
  return {
    poolMax: intEnv(env, 'PG_POOL_MAX', 10, 1, 200),
    statementTimeoutMs: intEnv(env, 'PG_STATEMENT_TIMEOUT_MS', 15000, 100, 600000),
    idleTxTimeoutMs: intEnv(env, 'PG_IDLE_TX_TIMEOUT_MS', 30000, 1000, 3600000),
    lockTimeoutMs: intEnv(env, 'PG_LOCK_TIMEOUT_MS', 10000, 10, 600000),
    connectTimeoutMs: intEnv(env, 'PG_CONNECT_TIMEOUT_MS', 10000, 100, 120000),
    migrate: env.PG_MIGRATE !== '0'
  };
}

// 连接字符串里的密码（有的话），出错的说明里遇到就换成 ***。pg 认两种写法：user:密码@host，和查询参数 ?password=…（两种都收）
function secretsOf(url) {
  const out = [];
  const add = (v) => { if (!v) return; out.push(v); try { out.push(decodeURIComponent(v)); } catch (e) { /* 不是合法的转义 */ } };
  try {
    const u = new URL(url);
    add(u.password);
    for (const v of u.searchParams.getAll('password')) { out.push(v); add(encodeURIComponent(v)); }
    // 原样的查询串里的写法（URLSearchParams 已经解过码；没解码的那一份也要收）
    for (const m of String(url).matchAll(/[?&]password=([^&#\s]*)/gi)) add(m[1]);
  } catch (e) { /* 不是 URL */ }
  return [...new Set(out.filter((x) => x && x.length >= 1))].sort((a, b) => b.length - a.length);
}
function redactText(t, secrets) {
  let s = String(t);
  for (const x of secrets || []) if (x) s = s.split(x).join('***');
  return s.replace(/(postgres(?:ql)?:\/\/[^:/@\s]*:)[^@\s]*@/gi, '$1***@').replace(/([?&]password=)[^&#\s]*/gi, '$1***');
}
// 给人看的连接说明（不带密码）
function redactUrl(url) { return redactText(url, secretsOf(url)); }

// ==== TLS：连的不是本机时必须 sslmode=verify-full ====
// 托管 PG 的连接带着密码和全部个人信息：不加密（没写 sslmode）、只加密不校验对方（no-verify、require 等）都不启动，报一行原因（不带连接串）。
// 本机（127.0.0.1、::1、localhost、unix socket）和 compose 内部网络里的开发库（主机名 postgres，--profile pg）不要求。
// 本地开发确实要连别的机器又不加密时：PG_ALLOW_INSECURE=1（正式环境不设）。
// sslrootcert 给了的话，文件要存在、不是空的（compose 没设 DB_CA_FILE 时挂进来的是空文件 /dev/null，见 compose.yaml）。
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres']);
function tlsProblem(url, env) {
  env = env || process.env;
  let u;
  try { u = new URL(url); } catch (e) { return 'DATABASE_URL 不是 postgres://… 形式的连接串'; }
  if (!/^postgres(ql)?:$/i.test(u.protocol)) return 'DATABASE_URL 要以 postgres:// 或 postgresql:// 开头';
  const sp = u.searchParams;
  const mode = sp.get('sslmode') || '';
  const root = sp.get('sslrootcert');
  if (root) {
    let st = null;
    try { st = require('node:fs').statSync(root); } catch (e) { return 'sslrootcert 指的 CA 文件不存在：' + root + '（容器里要把云厂商的 CA 文件挂到这里，见 docs/ops.md“PostgreSQL”）'; }
    if (st.isCharacterDevice() || (st.isFile() && st.size === 0)) return 'sslrootcert 指的 CA 文件是空的：' + root + '（compose 里没设 DB_CA_FILE？见 docs/ops.md“PostgreSQL”）';
    if (!st.isFile()) return 'sslrootcert 指的不是文件：' + root;
  }
  if (env.PG_ALLOW_INSECURE === '1') return null;
  const host = (sp.get('host') || decodeURIComponent(u.hostname || '') || env.PGHOST || 'localhost').toLowerCase();
  // unix socket（路径）和本机
  if (host.startsWith('/') || host.split(',').every((h) => LOCAL_HOSTS.has(h.replace(/:\d+$/, '')))) return null;
  if (mode !== 'verify-full') {
    return 'DATABASE_URL 连的不是本机，要加 sslmode=verify-full（校验证书和主机名；云厂商的 CA 用 sslrootcert 指到文件），现在是 ' +
      (mode ? 'sslmode=' + mode : '没写 sslmode（不加密）') + '。本地开发确实不加密时设 PG_ALLOW_INSECURE=1';
  }
  // 连接串写着 verify-full，但 NODE_TLS_REJECT_UNAUTHORIZED=0 会让 Node 不再校验对方的证书（pg 只把 CA 交给 Node，校验不校验由 Node 的默认值定）
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    return '设了 NODE_TLS_REJECT_UNAUTHORIZED=0：Node 不再校验数据库的证书，sslmode=verify-full 就不起作用了。去掉这个环境变量';
  }
  return null;
}
function assertTls(url, env) { const why = tlsProblem(url, env); if (why) throw new Error(why); }

// 表放在哪个 schema：PG_TEST_SCHEMAS=1（测试）时每个库一个（见 src/store.js 的 createStore），否则 opts.schema、PG_SCHEMA 或 public
function schemaFor(file, opts, env) {
  if (env.PG_TEST_SCHEMAS === '1' && !opts.schema) {
    if (!file || file === ':memory:') return 'zt_' + crypto.randomBytes(10).toString('hex');
    return 'zt_' + hash(path.resolve(String(file))).slice(0, 20);
  }
  const s = opts.schema || env.PG_SCHEMA || 'public';
  if (!IDENT.test(s)) throw new Error('PG_SCHEMA 只能是小写字母、数字和下划线');
  return s;
}

function createPgStore(file, opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const url = opts.databaseUrl || env.DATABASE_URL;
  if (!url) throw new Error('没有设 DATABASE_URL');
  assertTls(url, env);
  const cfg = pgConfig(env);
  const secrets = secretsOf(url);
  const clock = opts.clock || (() => Date.now());
  const trace = typeof opts.trace === 'function' ? opts.trace : null;
  const schema = schemaFor(file, opts, env);
  const dropOnClose = env.PG_TEST_SCHEMAS === '1' && !opts.schema && (!file || file === ':memory:');
  const als = new AsyncLocalStorage();
  const pool = new pg.Pool({
    connectionString: url,
    max: opts.poolMax || cfg.poolMax,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: cfg.connectTimeoutMs,
    // 连接都空着时不挡住进程退出（npm run jobs、测试跑完就退出）
    allowExitOnIdle: true,
    statement_timeout: cfg.statementTimeoutMs,
    lock_timeout: cfg.lockTimeoutMs,
    idle_in_transaction_session_timeout: cfg.idleTxTimeoutMs,
    application_name: 'zairyu-navi',
    types: TYPES,
    // 新连接先设 search_path，做完才交给调用方；设不上（schema 名不对、权限）这次取连接就报错，不会悄悄落到别的 schema 里
    onConnect: (c) => c.query('SET search_path TO ' + quoteIdent(schema))
  });
  // 空闲的连接断了（数据库重启、网络）：连接池会丢掉它，下一次用时重连；这里只记一行，不让进程退出
  pool.on('error', (e) => { console.error('数据库连接出错：' + redactText(e && e.message ? e.message : e, secrets).slice(0, 200)); });

  // 出错时：说明里去掉密码；按账号的外键没过（账号刚被删掉）换成 404 的说明
  const clean = (e) => {
    if (!e || typeof e !== 'object') return e;
    if (e.code === '23503' && /users/.test(String(e.constraint || '') + String(e.detail || ''))) return goneError();
    // 文字里有 U+0000（PostgreSQL 的 text 存不了）：服务器在收请求时已经拦下（422），这里兜底，不让它变成 500
    if (e.code === '22021') return textError();
    if (typeof e.message === 'string' && secrets.length) e.message = redactText(e.message, secrets);
    return e;
  };

  // 从连接池借一个连接自己用（事务、迁移、就绪检查）。借着的时候连接被服务器断开（事务里空闲超时、数据库重启、网络），
  // pg 会在这个连接上发 error 事件：没人听的话整个进程会崩。这里听着，记下“坏了”，还回去时让连接池丢掉它（release(true)）。
  async function checkout() {
    const client = await pool.connect();
    const h = { client, broken: false };
    const onErr = (e) => { h.broken = true; console.error('数据库连接断开：' + redactText(e && e.message ? e.message : e, secrets).slice(0, 200)); };
    client.on('error', onErr);
    h.done = () => { client.off('error', onErr); client.release(h.broken || undefined); };
    return h;
  }

  // 打开时：建 schema（不存在时）、迁移表结构。PG_MIGRATE=0 时只检查连得上。
  // 没做成（例如启动时数据库还没起来、网络断了一下）不会一直坏下去：正在等它的调用报那个错，之后的调用再试一次。
  let readyP = null;
  const startReady = () => {
    const p = (async () => {
      const h = await checkout();
      try {
        if (cfg.migrate || env.PG_TEST_SCHEMAS === '1') await migrate(h.client, schema);
        else await h.client.query('SELECT 1');
      } catch (e) { h.broken = true; throw e; } finally { h.done(); }
    })();
    p.catch(() => { if (readyP === p) readyP = null; });
    return p;
  };
  const whenReady = () => { if (closed) return Promise.reject(new Error('store 已经关了')); if (!readyP) readyP = startReady(); return readyP; };

  const now = () => new Date(clock()).toISOString();
  const listing = { graceDays: 7 };
  let closed = null;

  // 在一个连接上跑一个事务；fn(t) 的 t 是绑在这个连接上的一套方法
  async function runTx(fn) {
    for (let attempt = 1; ; attempt++) {
      const h = await checkout(), client = h.client;
      try {
        await client.query('BEGIN');
        if (trace) trace('begin');
        const t = ops((sql, args) => client.query(sql, args), true);
        const r = await als.run({ tx: true }, () => fn(t));
        await client.query('COMMIT');
        if (trace) trace('commit');
        return r;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (e2) { h.broken = true; }
        if (trace) trace('rollback');
        if (RETRY.has(e && e.code) && attempt < TX_TRIES) { await new Promise((ok) => setTimeout(ok, 5 + Math.floor(Math.random() * 20) * attempt)); continue; }
        throw e;
      } finally { h.done(); }
    }
  }

  // 一套方法：q(sql, args) 是在连接池上（每条语句自己提交）或在事务的那个连接上执行。inTx：是不是已经在事务里
  function ops(q, inTx) {
    const one = async (sql, args) => (await q(sql, args)).rows[0];
    const all = async (sql, args) => (await q(sql, args)).rows;
    const run = async (sql, args) => (await q(sql, args)).rowCount;
    const log = (userId, action, detail) => q('INSERT INTO audit (at,user_id,action,detail) VALUES ($1,$2,$3,$4)', [now(), userId || null, action, detail ? JSON.stringify(detail) : null]);
    // advisory lock：事务结束自动放开。键带上 schema（测试时每个库一个 schema，互不影响）
    const lock = (kind, key) => q('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [schema + ':' + kind + ':' + key]);
    // 原邮箱的确认（见 createProof）。findProof 只查，useProof 查到就用掉（要在事务里调）
    const findProof = async (userId, action, token, email) => {
      if (typeof token !== 'string' || !token || token.length > 100 || !['change', 'remove'].includes(action)) return null;
      return (await one('SELECT id FROM email_challenges WHERE code_hash=$1 AND purpose=$2 AND user_id=$3 AND email=$4 AND used_at IS NULL AND expires_at>$5', [hash('proof:' + token), 'ok-' + action, userId, email, isoOf(clock())])) || null;
    };
    const useProof = async (userId, action, token, email) => {
      const r = await findProof(userId, action, token, email);
      return !!r && (await run('UPDATE email_challenges SET used_at=$1 WHERE id=$2 AND used_at IS NULL', [now(), r.id])) === 1;
    };
    // 限流记录里按这个值（账号、邮箱）记的全部删掉。bucket 是“前缀:哈希”或“前缀:哈希:哈希”
    // 按账号写一行、但写的表没有指向 users 的外键（email_challenges、audit）时，先在事务里锁住 users 那一行（FOR SHARE，和 deleteUser 的 FOR UPDATE 互斥）：
    // 账号已经删了就抛 goneError（和有外键的表、SQLite 的 mustUser 一样），删号之后不会再写进带着这个账号编号或邮箱的行
    const mustUser = async (userId) => { if (!await one('SELECT 1 FROM users WHERE id=$1 FOR SHARE', [userId])) throw goneError(); };
    // 限流记录里按这个值记的全部删掉：rate_events 和按分钟累计的 rate_minutes 两张表，按 key 里第一个或第二个哈希的表达式索引找
    // （src/pg/007_rate_hash_idx.sql；PostgreSQL 没有 instr，式子用 strpos，和建索引的一模一样。见 src/store.js 的 dropRate）
    const dropRate = async (v) => {
      for (const t of ['rate_events', 'rate_minutes']) await q('DELETE FROM ' + t + ' WHERE ' + rateHashWhere('strpos', '$1'), [hash(v)]);
    };
    const touchInquiry = (id) => q('UPDATE inquiries SET last_at=$1 WHERE id=$2', [now(), id]);
    const inqUser = async (id) => { const r = await one('SELECT user_id FROM inquiries WHERE id=$1', [id]); return r ? r.user_id : null; };
    const ledgerWrite = (userId, it, had) => {
      const t = now(), v = ledgerVals(it);
      if (had) return q('UPDATE ledger_items SET via=$1, due=$2, due_src=$3, paid_on=$4, on_time=$5, method=$6, receipt=$7, backfill=$8, updated_at=$9 WHERE id=$10', [...v, t, had.id]);
      return q('INSERT INTO ledger_items (via, due, due_src, paid_on, on_time, method, receipt, backfill, updated_at, id, user_id, kind, period, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)', [...v, t, crypto.randomUUID(), userId, it.kind, it.period, t]);
    };
    // prio：先后（src/store-common.js 的 PRIO），不给就空着、按 kind 算
    const insertOutbox = (id, userId, kind, to, subject, body, headers, nextTry, prio) => q('INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at,prio) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,NULL,$10,NULL,$11)',
      [id, userId, kind, to, subject, body, headers, 'queued', nextTry, now(), prio == null ? null : prio]);
    const insertChallenge = (id, purpose, userId, email, codeHash, expires, created) => q('INSERT INTO email_challenges (id,purpose,user_id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES ($1,$2,$3,$4,$5,0,$6,NULL,$7)',
      [id, purpose, userId, email, codeHash, expires, created]);

    const o = {
      EMPTY_PROFILE,
      // 只在事务里用：已经在事务里时直接执行，否则开一个
      tx(fn) { return inTx ? fn(o) : runTx(fn); },
      // 就绪检查（GET /api/ready）：readable 连得上、读得了表结构；migrations 迁移都做过（每张表、每个索引都在，schema_migrations 到了最新的版本）；
      // writable 库能写（单独一个连接：开事务、写一行再回滚，只读的副本、只读的事务、锁等不到都不过）。什么都不留下。
      async readiness() {
        if (!closed) await whenReady().catch(() => {}); // 打开时的迁移还在做的话等它做完；没做成的话再试一次（还不行的话下面会查出来）
        const failed = [];
        try {
          const have = new Set((await all("SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','p','i','I')", [schema])).map((r) => r.name));
          let ver = null;
          if (have.has('schema_migrations')) ver = ((await one('SELECT MAX(version) AS v FROM ' + quoteIdent(schema) + '.schema_migrations')) || {}).v || null;
          // 库里的版本比代码新（滚动发布时先跑了下一版的迁移）仍算就绪：迁移按“先加后删”写，旧代码照常能用；比代码旧才算没迁移完
          if (!SCHEMA_NAMES.every((x) => have.has(x)) || ver == null || ver < LATEST) failed.push('migrations');
        } catch (e) { failed.push('readable'); }
        if (!failed.includes('readable')) {
          let h = null;
          try {
            h = await checkout();
            const c = h.client;
            await c.query('BEGIN');
            try { await c.query("SET LOCAL lock_timeout = '2s'"); await c.query('INSERT INTO ' + quoteIdent(schema) + '.rate_events (bucket, at) VALUES ($1, $2)', ['ready-probe', 0]); } finally { try { await c.query('ROLLBACK'); } catch (e) { h.broken = true; } }
          } catch (e) { failed.push('writable'); } finally { if (h) h.done(); }
        }
        return { ok: !failed.length, failed };
      },
      // 等连上数据库、打开时的迁移做完（对外的包装先等 whenReady；连不上、迁移失败时报那个错，说明里没有密码）。和 SQLite 的同名方法对应
      async ready() {},
      async close() {
        if (!closed) {
          const p = readyP;
          closed = (async () => {
            if (p) await p.catch(() => {});
            // 测试用的临时 schema（PG_TEST_SCHEMAS=1、没给文件）：和 SQLite 的内存库一样，关掉就没了
            if (dropOnClose) await pool.query('DROP SCHEMA IF EXISTS ' + quoteIdent(schema) + ' CASCADE').catch(() => {});
            await pool.end();
          })();
        }
        return closed;
      },
      // ---- 只在本文件和 src/store/pg/ 的业务块里用（t._q 等，不对外）：绑在同一个连接上的语句和几个小工具 ----
      _q: q, _one: one, _all: all, _run: run, _log: log, _lock(kind, key) { if (!inTx) throw new Error('advisory lock 只能在事务里加'); return lock(kind, key); },
      _useProof: useProof, _dropRate: dropRate, _insertOutbox: insertOutbox, _insertChallenge: insertChallenge, _ledgerWrite: ledgerWrite, _touchInquiry: touchInquiry, _inqUser: inqUser, _mustUser: mustUser
    };
    // 各业务块的方法拼进 o（块的清单在文件开头）。c 是各块共用的东西；块里的方法用 o 调别的方法。同名的方法直接报错，不会悄悄盖掉
    const c = { o, q, one, all, run, log, clock, now, schema, listing, findProof, insertOutbox, insertChallenge, ownClock: !!opts.clock };
    for (const area of AREAS) {
      const m = area(c);
      for (const k of Object.keys(m)) if (Object.hasOwn(o, k)) throw new Error('store 的方法重名：' + k);
      Object.assign(o, m);
    }
    return o;
  }

  // ---- 对外的接口（和 SQLite 那边一样：每个方法返回 Promise；事务回调里调用会直接抛错） ----
  const base = ops((sql, args) => pool.query(sql, args), false);
  const api = {};
  for (const [k, v] of Object.entries(base)) {
    if (k === 'tx' || k.startsWith('_')) continue;
    if (typeof v !== 'function') { api[k] = v; continue; }
    if (SYNC_METHODS.has(k)) { api[k] = v; continue; }
    if (k === 'close') { api[k] = v; continue; }
    api[k] = function (...args) {
      if (als.getStore()) throw new Error(IN_TX_MSG(k));
      if (trace) trace('call', k);
      // readiness 自己处理连不上和没迁移的情况，不等打开时的迁移
      const p = k === 'readiness' ? v(...args) : whenReady().then(() => v(...args));
      return p.catch((e) => { throw clean(e); });
    };
  }
  if (opts.testTx) api._testTx = (fn) => whenReady().then(() => runTx((t) => fn(t))).catch((e) => { throw clean(e); });
  whenReady().catch(() => {}); // 打开时就开始迁移（不等第一次调用）
  api.backend = 'pg';
  // 表所在的 schema（测试直接查表时用）。不可枚举：两种存储的方法名清单一样（test/store-pg.test.js）
  Object.defineProperty(api, 'schema', { value: schema, enumerable: false });
  return api;
}

module.exports = { createPgStore, pgConfig, redactUrl, redactText, secretsOf, tlsProblem, assertTls, schemaFor };
