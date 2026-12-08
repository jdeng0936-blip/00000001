// PostgreSQL 版的存储（docs/tech-stack-options.md 第四节 1a 第 ③ 项）。接口和 src/store.js（SQLite）一样：同样的方法、参数、返回值和错误
// （test/store-parity.test.js 两边跑同一套操作逐个比对）。设了 DATABASE_URL 时由 src/store.js 的 createStore 选它，调用方不用改。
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
//   - hit（限流：先数再记）：④ 按每个 key 加锁（排好序再加，不会互相等死），锁住之后再数、再记。
//   - addEvent、createFormDraft、addExamPlan、addExamResult、upsertLedger、backfillLedger 的条数上限：④ 按“账号 + 表”加锁，再数、再写。
//   - addInquiries（重复的摘要、同一份文书准备最多三家）：④ 按账号加锁，再查、再写。
//   - submitApplication（同一邮箱只能有一份在审核）：④ 按邮箱加锁；approveApplication 也按联系邮箱加同一把锁，再查 provider_contacts。
//   - bindEmail（这个邮箱是不是已经绑在别的账号上）：④ 按邮箱加锁，在事务里再查；user_emails.email 本来就是 UNIQUE。
//   - decideApplication、approveApplication：① 申请那一行 FOR UPDATE（只能从 pending 改），reviewKey 在锁住之后再算。
//     两位管理员同时审：只有一个成，其余 409，说明和事先检查拦下的一样（src/server.js）。
//   - queueProviderNotice：① provider_notices 那一行 FOR UPDATE，再看 pending_since 还是不是读到的那个值（一轮通知只排一封）。
//   - queueReminderMail：① user_emails 那一行 FOR SHARE（刚退订的不发）+ ③ claimReminder（同一档只排一封）。
//   - claimReminder、claimInvoiceReminder、migrateLegacyProviders 的补充资料、createInvoice（同一期一张、参考编号不重）：③ ON CONFLICT DO NOTHING + rowCount。
//     issueInvoice、sendInvoiceStage 在同一个事务里先占档再排邮件：几台机器同时跑展示费，每张账单的每一档只排一封。
//   - recordAiUsage、bumpKbGap、saveChat、logDone、addInquiry 的“要通知”：③ ON CONFLICT DO UPDATE（累计在一条语句里做）。
//   - saveFormReview：① 咨询那一行 FOR UPDATE（是这家服务商的、还在、没结束）+ ③ ON CONFLICT DO UPDATE … WHERE confirmed_at IS NULL（确认过的不改，看 rowCount）；
//     不行返回 null，服务器按此刻的原因答 404 / 409。confirmFormReview 也先锁咨询、结束了的不确认；unconfirmFormReview 先锁咨询（和 deleteUser 同一个先后）。
//   - 助手“同一个账号同一时间只答一句”（claimChat）：一条 INSERT INTO chat_leases … ON CONFLICT (user_id) DO UPDATE … WHERE 已过期，占到看 rowCount。
//     租约带过期时间（总时限 + 60 秒，进程崩了也会放开），放开（releaseChat）只删 holder 对得上的那一行。原来是网页进程内存里的集合，挡不住两台机器。
//   - 花费上限（admitChat）：④ 全站一把锁（ai-admit），锁住以后算“已经记下的 + 别的没过期的租约预留的”，判断通过才把这一句的预留记上。
//     全站最多超出一句（每句实际花费不超过预留时），每个账号最多超出一句；上界的推导写在 src/aicost.js 开头。
//   - claimNext（发件箱一封一封地占）：一条 UPDATE … WHERE id=(SELECT … FOR UPDATE SKIP LOCKED) RETURNING，几个进程同时发不会占到同一封。
//     “至少发一次”：占的时间过了还没 markSent 的会被别人接手再发；markFailed 只改还在排队的（① FOR UPDATE 后看 status），
//     晚到的失败不把别人已经发出的改回排队；重发的同一封带同样的编号（src/mailer.js：Message-ID、Idempotency-Key）。
//   - verifyChallenge（次数、用掉）：② 次数 +1 是一条带 attempts<上限 的条件 UPDATE，用掉是 used_at IS NULL 的条件 UPDATE：同一个码同时验只成一次，次数不超过上限。
//   - createSessionWithMail（找回登录）：传了 email 时 ① user_emails 那一行 FOR SHARE，邮箱此刻仍绑在这个账号上才发令牌（原来在调用方先查）。
//   - createSession：① users 那一行 FOR NO KEY UPDATE（同一个账号的找回一个一个来，最多留 MAX_SESSIONS 个；不挡外键检查）。
//   - saveUser 带 doneLog（完成日期和“已完成”一起写，原来在调用方分两步）；redateDone：① users 那一行 FOR SHARE，此刻仍是完成才改日期。
//   - addReply：② 先 UPDATE inquiries … WHERE status<>'closed'，改到了才写回复（同时点“结束”时不把结束的咨询改回“已回复”）；
//     setInquiryStatus 的 viewed 只从 sent 改。
//   - saveChat、recordAiUsage 的“账号还在不在”：① users 那一行 FOR SHARE（和 deleteUser 的 FOR UPDATE 互斥）+ ⑤。
//   - createProof、createChallenge（登录以后的几种）、clearLedger：写的表（email_challenges、audit）没有指向 users 的外键，先 ① users FOR SHARE（_mustUser），
//     账号不在抛 goneError；renewConsent 看 UPDATE users 改到没有。删号之后不再写进带着邮箱或账号编号的行。
//   - deleteUser：① users 那一行 FOR UPDATE，再把这个账号的咨询 FOR UPDATE（回复、核对没有 user_id，同时来的 addReply、saveFormReview 要么先提交、
//     这里看得见一起删，要么等这里提交后什么都不写；003 号迁移另加了 replies、form_reviews → inquiries 的外键 ON DELETE CASCADE 兜底），再逐表删；同时写进来的按账号的行要么等删完（外键检查要锁 users 那一行）后因外键失败
//     （clean 换成 goneError：404、code 'gone'，服务器答 401“需要登录”），要么先写完再被删掉。SQLite 那边在同一个方法里先查 users（mustUser），抛同一个错。
//   - saveUser、updateFormDraft（版本号）、useProof、resubmit/withdrawApplication、markInvoicePaid、voidInvoice、confirm/unconfirmFormReview、
//     setRemindOptIn：② 本来就是一条条件 UPDATE。
//   - revokeOtherSessions、unsubscribeByToken、takeFormPending：① 或在一个事务里先锁再改（takeFormPending 是 DELETE … RETURNING）。
//   - applyRetention 删对话里过期的几轮、过期的咨询：① FOR UPDATE SKIP LOCKED（正在被改的那一行这一轮先跳过，下一轮再删）。
// 还没有用库的办法、并发时只会多一点无害结果的（docs/TODO.md 第 20 条“还要做”）：限流记录里按账号哈希记的那几行在删号之后可能再写进一行
// （没有外键，24 小时后 purgeExpired 删掉）。
//
// ==== 和 SQLite 的写法对应（docs/TODO.md 第 20 条的清单） ====
// INSERT OR IGNORE → ON CONFLICT DO NOTHING（rowCount）；INSERT OR REPLACE → ON CONFLICT (…) DO UPDATE；rowid 排序 → seq 列（见 src/pg/001_init.sql）；
// 按批删用主键；AUTOINCREMENT → identity；.changes → rowCount；多参数 MAX → GREATEST（只在 SQLite 打开旧库时用，PG 没有旧库）；
// PRAGMA table_info、sqlite_master → pg_catalog；? → $1、$2…；布尔值照旧是 0/1 整数，接口的返回一样。
const crypto = require('node:crypto');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const pg = require('pg');
const { migrate, SCHEMA_NAMES, LATEST, quoteIdent, IDENT } = require('./pg/migrate');
const {
  EMPTY_PROFILE, MAX_ATTEMPTS, MAX_SESSIONS, BACKOFF_MIN, LEDGER_MAX, DAY, KB_GAP_KEEP_FROM, CODE_TTL_MS, UNAUTH_PURPOSES,
  jstToday, RETENTION, monthsBefore, safeCode, isoOf, hash, newToken, same, jsonOr,
  row, lrow, eprow, errow, reviewKeyOf, arow, irow, prow, pmeta, drow, rrow, draftSummary, aiUsageRow, ledgerVals, chatTimes, trimChat, listingOf,
  fullError, goneError, textError, CHAT_LEASE_MIN_MS, LIMIT_MSG, KB_GAP_OK, SYNC_METHODS, IN_TX_MSG
} = require('./store-common');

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
    const dropRate = (v) => q("DELETE FROM rate_events WHERE bucket LIKE '%:' || $1 || '%'", [hash(v)]);
    const repliesOf = (id) => all('SELECT text, created_at AS "createdAt" FROM replies WHERE inquiry_id=$1 ORDER BY created_at, seq', [id]);
    const touchInquiry = (id) => q('UPDATE inquiries SET last_at=$1 WHERE id=$2', [now(), id]);
    const inqUser = async (id) => { const r = await one('SELECT user_id FROM inquiries WHERE id=$1', [id]); return r ? r.user_id : null; };
    // 咨询列表里的 form（表格名）和 review（确认时间和名称）；快照本身不放进列表
    const formTag = async (x) => {
      const snap = x.snap ? JSON.parse(x.snap) : null; delete x.snap;
      const r = snap ? await one('SELECT confirmed_at, confirmed_by FROM form_reviews WHERE inquiry_id=$1', [x.id]) : null;
      return Object.assign(x, { form: snap ? { formId: snap.formId, ja: snap.ja, zh: snap.zh } : null, review: r && r.confirmed_at ? { confirmedAt: r.confirmed_at, by: { name: JSON.parse(r.confirmed_by).name } } : null });
    };
    const ledgerWrite = (userId, it, had) => {
      const t = now(), v = ledgerVals(it);
      if (had) return q('UPDATE ledger_items SET via=$1, due=$2, due_src=$3, paid_on=$4, on_time=$5, method=$6, receipt=$7, backfill=$8, updated_at=$9 WHERE id=$10', [...v, t, had.id]);
      return q('INSERT INTO ledger_items (via, due, due_src, paid_on, on_time, method, receipt, backfill, updated_at, id, user_id, kind, period, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)', [...v, t, crypto.randomUUID(), userId, it.kind, it.period, t]);
    };
    const insertOutbox = (id, userId, kind, to, subject, body, headers, nextTry) => q('INSERT INTO outbox (id,user_id,kind,to_addr,subject,body,headers,status,tries,next_try_at,last_error,created_at,sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,NULL,$10,NULL)',
      [id, userId, kind, to, subject, body, headers, 'queued', nextTry, now()]);
    const insertChallenge = (id, purpose, userId, email, codeHash, expires, created) => q('INSERT INTO email_challenges (id,purpose,user_id,email,code_hash,attempts,expires_at,used_at,created_at) VALUES ($1,$2,$3,$4,$5,0,$6,NULL,$7)',
      [id, purpose, userId, email, codeHash, expires, created]);

    const o = {
      EMPTY_PROFILE,
      // 只在事务里用：已经在事务里时直接执行，否则开一个
      tx(fn) { return inTx ? fn(o) : runTx(fn); },
      // ---- 用户 ----
      async createUser(consentVersion) {
        const id = crypto.randomUUID(), token = newToken();
        await o.tx(async (t) => {
          await t._q('INSERT INTO users (id,token_hash,created_at,consent_version,consent_at,profile,done,plan,auth) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [id, hash(token), now(), consentVersion || 'test', now(), JSON.stringify(EMPTY_PROFILE), '{}', '{}', JSON.stringify({ mail: false, cal: false, push: false })]);
          await t._log(id, 'user.create', { consentVersion: consentVersion || 'test' });
        });
        return Object.assign(await o.getUser(id), { token });
      },
      async getUser(id) { return row(await one('SELECT * FROM users WHERE id=$1', [id])); },
      async checkToken(id, token) {
        const u = await one('SELECT token_hash FROM users WHERE id=$1', [id]);
        if (!u || typeof token !== 'string') return false;
        const h = hash(token);
        if (same(u.token_hash, h)) return true;
        const s = await one('SELECT last_used_at FROM sessions WHERE token_hash=$1 AND user_id=$2', [h, id]);
        if (!s) return false;
        // 最后使用时间只用来给用户看“哪台设备还在用”，一分钟最多写一次
        if (!s.last_used_at || Date.parse(s.last_used_at) < clock() - 60 * 1000) await q('UPDATE sessions SET last_used_at=$1 WHERE token_hash=$2', [now(), h]);
        return true;
      },
      async renewConsent(id, version) {
        await o.tx(async (t) => {
          // 账号不在（删号和这次请求同时发生）：什么都不写（留痕也不写），抛 goneError
          if ((await t._run('UPDATE users SET consent_version=$1, consent_at=$2 WHERE id=$3', [version, now(), id])) !== 1) throw goneError();
          await t._log(id, 'consent.renew', { consentVersion: version });
        });
      },
      async saveUser(u, action, detail, expected, doneLog) {
        return o.tx(async (t) => {
          const vals = [JSON.stringify(u.profile), JSON.stringify(u.done), JSON.stringify(u.plan), JSON.stringify(u.auth), u.id];
          const r = expected == null ? await t._q('UPDATE users SET profile=$1, done=$2, plan=$3, auth=$4, version=version+1 WHERE id=$5 RETURNING version', vals)
            : await t._q('UPDATE users SET profile=$1, done=$2, plan=$3, auth=$4, version=version+1 WHERE id=$5 AND version=$6 RETURNING version', [...vals, expected]);
          if (r.rowCount !== 1) return null;
          u.version = r.rows[0].version;
          await t._log(u.id, action, detail);
          // 完成日期和概况在同一个事务里（users 那一行已经被这条 UPDATE 锁住，redateDone 的 FOR SHARE 要等它提交）
          if (doneLog) {
            for (const x of doneLog.set || []) {
              if (x.keep) await t._q('INSERT INTO done_log (user_id, node_id, done_on, due_on) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, node_id) DO NOTHING', [u.id, x.nodeId, x.doneOn, x.dueOn || null]);
              else await t.logDone(u.id, x.nodeId, x.dueOn, x.doneOn);
            }
            for (const k of doneLog.unset || []) await t.unlogDone(u.id, k);
          }
          return u.version;
        });
      },
      // ---- 助手的对话历史 ----
      async getChat(userId) {
        const r = await one('SELECT messages FROM chat_history WHERE user_id=$1', [userId]);
        if (!r) return [];
        try { const m = JSON.parse(r.messages); return Array.isArray(m) ? m : []; } catch (e) { return []; }
      },
      async saveChat(userId, messages, opts2) {
        if (!messages || !messages.length) { await q('DELETE FROM chat_history WHERE user_id=$1', [userId]); return true; }
        return o.tx(async (t) => {
          if (!await t._one('SELECT 1 FROM users WHERE id=$1 FOR SHARE', [userId])) return false;
          const r = await t._one('SELECT round_times, updated_at FROM chat_history WHERE user_id=$1 FOR UPDATE', [userId]);
          const ts = now(), times = chatTimes(r, messages, opts2, ts);
          await t._q('INSERT INTO chat_history (user_id, messages, updated_at, round_times, oldest_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id) DO UPDATE SET messages=excluded.messages, updated_at=excluded.updated_at, round_times=excluded.round_times, oldest_at=excluded.oldest_at',
            [userId, JSON.stringify(messages), ts, JSON.stringify(times), times[0]]);
          return undefined;
        });
      },
      async chatRoundTimes(userId) { const r = await one('SELECT round_times FROM chat_history WHERE user_id=$1', [userId]); return r ? jsonOr(r.round_times, []) : []; },
      async clearChat(userId) { return (await run('DELETE FROM chat_history WHERE user_id=$1', [userId])) > 0; },
      // 删除账号：一个事务里删掉全部数据，并把留痕表里这个用户的痕迹抹掉（和 SQLite 那边逐条一样；外键 ON DELETE CASCADE 只是兜底）
      async deleteUser(id) {
        await o.tx(async (t) => {
          await t._q('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', [id]);
          // 咨询那几行也先锁住（FOR UPDATE）：同时来的服务商回复（addReply）、核对和确认文书（saveFormReview、confirm/unconfirmFormReview）
          // 都先锁同一行，要么在这之前提交（它写的回复、核对、留痕下面看得见、一起删），要么等这里提交后发现咨询已经没了、什么都不写。
          // 不锁的话，这里删回复时还看不见对方没提交的那一行，删完咨询它才提交，留下没有主人的回复和没清掉详情的留痕。
          // 003 号迁移另给 replies、form_reviews 加了指向 inquiries 的外键（ON DELETE CASCADE）兜底
          for (const x of await t._all('SELECT id FROM inquiries WHERE user_id=$1 ORDER BY seq FOR UPDATE', [id])) {
            await t._q('DELETE FROM replies WHERE inquiry_id=$1', [x.id]);
            await t._q('DELETE FROM form_reviews WHERE inquiry_id=$1', [x.id]);
            await t._q("UPDATE audit SET detail=NULL WHERE action IN ('inquiry.reply','form.review.save','form.review.confirm','form.review.unconfirm') AND detail=$1", [JSON.stringify({ id: x.id })]);
          }
          for (const tb of ['form_drafts', 'form_pending', 'inquiries', 'events', 'done_log', 'ledger_items', 'exam_plans', 'exam_results', 'chat_history', 'ai_user_spend', 'chat_leases']) await t._q('DELETE FROM ' + tb + ' WHERE user_id=$1', [id]);
          const em = await t._one('SELECT email FROM user_emails WHERE user_id=$1', [id]);
          const addr = em ? em.email : '';
          await t._q('DELETE FROM sessions WHERE user_id=$1', [id]);
          await t._q('DELETE FROM email_challenges WHERE user_id=$1', [id]);
          await t._q('DELETE FROM outbox WHERE user_id=$1', [id]);
          if (addr) {
            await t._q('DELETE FROM email_challenges WHERE email=$1', [addr]);
            await t._q('DELETE FROM outbox WHERE to_addr=$1', [addr]);
          }
          await t._q('DELETE FROM user_emails WHERE user_id=$1', [id]);
          await t._q('DELETE FROM reminder_sends WHERE user_id=$1', [id]);
          for (const v of [id].concat(addr ? [addr] : [])) await t._dropRate(v);
          await t._q('DELETE FROM users WHERE id=$1', [id]);
          await t._q('UPDATE audit SET user_id=NULL, detail=NULL WHERE user_id=$1', [id]);
          await t._log(null, 'user.delete');
        });
      },
      // ---- 别的设备的登录 ----
      async createSession(userId, via) {
        const token = newToken();
        await o.tx(async (t) => {
          // 同一个账号的找回登录一个一个来（users 那一行 FOR NO KEY UPDATE：不挡按账号写入的外键检查，挡同时的 createSession 和 deleteUser），
          // 最多留 MAX_SESSIONS 个，几台机器同时找回也不会多出来
          await t._q('SELECT 1 FROM users WHERE id=$1 FOR NO KEY UPDATE', [userId]);
          await t._q('INSERT INTO sessions (token_hash, user_id, created_at, last_used_at, via) VALUES ($1,$2,$3,$4,$5)', [hash(token), userId, now(), null, via]);
          await t._q('DELETE FROM sessions WHERE user_id=$1 AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id=$1 ORDER BY created_at DESC, seq DESC LIMIT $2)', [userId, MAX_SESSIONS]);
          await t._log(userId, 'session.recover');
        });
        return token;
      },
      async sessionOf(userId, token) {
        const u = await one('SELECT token_hash, created_at FROM users WHERE id=$1', [userId]);
        if (!u || typeof token !== 'string') return null;
        const h = hash(token);
        if (same(u.token_hash, h)) return { via: 'signup', createdAt: u.created_at };
        const s = await one('SELECT via, created_at FROM sessions WHERE token_hash=$1 AND user_id=$2', [h, userId]);
        return s ? { via: s.via, createdAt: s.created_at } : null;
      },
      async listSessions(userId, token) {
        const u = await one('SELECT token_hash, created_at FROM users WHERE id=$1', [userId]);
        if (!u) return [];
        const h = typeof token === 'string' ? hash(token) : '';
        const out = u.token_hash.startsWith('revoked:') ? [] : [{ createdAt: u.created_at, lastUsedAt: null, via: 'signup', current: same(u.token_hash, h) }];
        for (const s of await all('SELECT token_hash, created_at, last_used_at, via FROM sessions WHERE user_id=$1 ORDER BY created_at, seq', [userId])) out.push({ createdAt: s.created_at, lastUsedAt: s.last_used_at, via: s.via, current: same(s.token_hash, h) });
        return out;
      },
      async revokeOtherSessions(userId, token) {
        if (typeof token !== 'string') return 0;
        const h = hash(token);
        return o.tx(async (t) => {
          const u = await t._one('SELECT token_hash FROM users WHERE id=$1 FOR UPDATE', [userId]);
          if (!u) return 0;
          let n = await t._run('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2', [userId, h]);
          if (!same(u.token_hash, h) && !u.token_hash.startsWith('revoked:')) { await t._q('UPDATE users SET token_hash=$1 WHERE id=$2', ['revoked:' + newToken(), userId]); n++; }
          await t._log(userId, 'session.revoke', { count: n });
          return n;
        });
      },
      // ---- 邮箱 ----
      async getEmail(userId) {
        const r = await one('SELECT email, verified_at, remind_opt_in_at FROM user_emails WHERE user_id=$1', [userId]);
        return r ? { email: r.email, verifiedAt: r.verified_at, remindOptIn: !!r.remind_opt_in_at } : null;
      },
      async userByEmail(email) { const r = await one('SELECT user_id FROM user_emails WHERE email=$1', [email]); return r ? r.user_id : null; },
      async bindEmail(userId, email, consentVersion, notice, proof) {
        return o.tx(async (t) => {
          await t._lock('email', email);
          const owner = await t.userByEmail(email);
          if (owner && owner !== userId) return false;
          const old = await t._one('SELECT email FROM user_emails WHERE user_id=$1 FOR UPDATE', [userId]);
          if (old && !await t._useProof(userId, 'change', proof, old.email)) return false;
          if (old && old.email !== email) await t.forgetAddress(userId, old.email, notice);
          if (old && old.email === email) await t._q('UPDATE user_emails SET verified_at=$1, consent_version=$2 WHERE user_id=$3', [now(), consentVersion, userId]);
          else {
            await t._q('DELETE FROM user_emails WHERE user_id=$1', [userId]);
            await t._q('INSERT INTO user_emails (user_id, email, verified_at, consent_version, remind_opt_in_at, unsub_token, bounced_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [userId, email, now(), consentVersion, null, newToken(), null]);
          }
          await t._log(userId, 'email.bind');
          return true;
        });
      },
      async forgetAddress(userId, addr, notice) {
        await o.tx(async (t) => {
          await t._q('DELETE FROM email_challenges WHERE email=$1', [addr]);
          await t.dropReminderMails(userId, '邮箱已更换或解除');
          await t._q("DELETE FROM outbox WHERE to_addr=$1 AND (status<>'queued' OR kind='code')", [addr]);
          await t._q("UPDATE outbox SET kind='last' WHERE to_addr=$1 AND status='queued'", [addr]);
          if (notice) await t._insertOutbox(crypto.randomUUID(), userId, 'last', addr, notice.subject, notice.body, null, now());
          await t._dropRate(addr);
        });
      },
      async removeEmail(userId, notice, proof) {
        return o.tx(async (t) => {
          const old = await t._one('SELECT email FROM user_emails WHERE user_id=$1 FOR UPDATE', [userId]);
          if (old && !await t._useProof(userId, 'remove', proof, old.email)) return false;
          await t._q('DELETE FROM email_challenges WHERE user_id=$1', [userId]);
          if (!old) return false;
          await t.forgetAddress(userId, old.email, notice);
          await t._q("DELETE FROM outbox WHERE user_id=$1 AND kind='code'", [userId]);
          await t._q('DELETE FROM user_emails WHERE user_id=$1', [userId]);
          await t._log(userId, 'email.remove');
          return true;
        });
      },
      // ---- 提醒邮件：开关、退订、去重账本 ----
      async setRemindOptIn(userId, on) {
        return o.tx(async (t) => {
          if ((await t._run('UPDATE user_emails SET remind_opt_in_at=$1 WHERE user_id=$2', [on ? now() : null, userId])) !== 1) return false;
          if (!on) await t.dropReminderMails(userId, '已关闭提醒');
          await t._log(userId, 'email.remind', { on: !!on });
          return true;
        });
      },
      async unsubscribeByToken(token) {
        if (!(typeof token === 'string' && token)) return false;
        return o.tx(async (t) => {
          const r = await t._one('SELECT user_id FROM user_emails WHERE unsub_token=$1 AND remind_opt_in_at IS NOT NULL FOR UPDATE', [token]);
          if (!r) return false;
          await t._q('UPDATE user_emails SET remind_opt_in_at=NULL WHERE user_id=$1', [r.user_id]);
          await t.dropReminderMails(r.user_id, '已退订');
          await t._log(r.user_id, 'email.unsubscribe');
          return true;
        });
      },
      async remindableUsers() { return (await all('SELECT user_id FROM user_emails WHERE remind_opt_in_at IS NOT NULL AND bounced_at IS NULL ORDER BY seq')).map((r) => r.user_id); },
      async remindTarget(userId) {
        const r = await one('SELECT email, unsub_token FROM user_emails WHERE user_id=$1 AND remind_opt_in_at IS NOT NULL AND bounced_at IS NULL', [userId]);
        return r ? { email: r.email, unsubToken: r.unsub_token } : null;
      },
      async claimReminder(userId, rkey, due, stage, status) {
        return (await run('INSERT INTO reminder_sends (user_id,rkey,due,stage,status,outbox_id,created_at) VALUES ($1,$2,$3,$4,$5,NULL,$6) ON CONFLICT DO NOTHING', [userId, rkey, due, stage, status, now()])) === 1;
      },
      async attachReminders(userId, items, outboxId) {
        for (const it of items) await q('UPDATE reminder_sends SET outbox_id=$1 WHERE user_id=$2 AND rkey=$3 AND due=$4 AND stage=$5', [outboxId, userId, it.rkey, it.due, it.stage]);
      },
      async remindersOfMail(outboxId) { return all('SELECT rkey, due, stage FROM reminder_sends WHERE outbox_id=$1 ORDER BY seq', [outboxId]); },
      async listReminderSends(userId) { return all('SELECT rkey, due, stage, status, outbox_id AS "outboxId" FROM reminder_sends WHERE user_id=$1 ORDER BY due, stage DESC, rkey', [userId]); },
      async dropReminderMails(userId, why) {
        for (const r of await all("SELECT id FROM outbox WHERE user_id=$1 AND kind='reminder' AND status='queued' ORDER BY seq", [userId])) {
          await q("DELETE FROM reminder_sends WHERE outbox_id=$1 AND status='queued'", [r.id]);
          await o.dropMail(r.id, why);
        }
      },
      // ---- 验证码 ----
      async createChallenge(c, ttlMs) {
        const id = crypto.randomUUID(), ts = clock();
        await o.tx(async (t) => {
          // 登录以后发的（绑定、验证原邮箱）：账号要还在（找回、服务商的那几种不登录，userId 可能是服务商，不查）
          if (!UNAUTH_PURPOSES.has(c.purpose) && c.userId) await t._mustUser(c.userId);
          if (!UNAUTH_PURPOSES.has(c.purpose) && c.userId) await t._q('UPDATE email_challenges SET used_at=$1 WHERE used_at IS NULL AND purpose=$2 AND user_id=$3', [isoOf(ts), c.purpose, c.userId]);
          await t._insertChallenge(id, c.purpose, c.userId || null, c.email, hash(id + ':' + (c.code || newToken())), isoOf(ts + ttlMs), isoOf(ts));
        });
        return id;
      },
      async verifyChallenge(id, purpose, code, userId) {
        const ts = isoOf(clock());
        const hit = (await run('UPDATE email_challenges SET attempts=attempts+1 WHERE id=$1 AND purpose=$2 AND used_at IS NULL AND expires_at>$3 AND attempts<$4', [String(id), purpose, ts, MAX_ATTEMPTS])) === 1;
        const c = await one('SELECT user_id, email, code_hash FROM email_challenges WHERE id=$1', [String(id)]);
        const ok = same(c ? c.code_hash : hash('none'), hash(String(id) + ':' + String(code)));
        if (!hit || !c || !ok) return null;
        if (!UNAUTH_PURPOSES.has(purpose) && c.user_id !== userId) return null;
        if ((await run('UPDATE email_challenges SET used_at=$1 WHERE id=$2 AND used_at IS NULL', [ts, String(id)])) !== 1) return null;
        await q("UPDATE email_challenges SET used_at=$1 WHERE used_at IS NULL AND purpose=$2 AND email=$3 AND (purpose IN ('recover','papply','pclaim') OR user_id=$4)", [ts, purpose, c.email, c.user_id || '']);
        return { userId: c.user_id, email: c.email };
      },
      async createProof(userId, email, action, ttlMs) {
        const token = newToken(), ts = clock();
        return o.tx(async (t) => {
          await t._mustUser(userId);
          await t._q('UPDATE email_challenges SET used_at=$1 WHERE used_at IS NULL AND purpose=$2 AND user_id=$3', [isoOf(ts), 'ok-' + action, userId]);
          await t._insertChallenge(crypto.randomUUID(), 'ok-' + action, userId, email, hash('proof:' + token), isoOf(ts + ttlMs), isoOf(ts));
          await t._log(userId, 'email.confirm', { action });
          return token;
        });
      },
      async proofOk(userId, action, token) {
        const cur = await one('SELECT email FROM user_emails WHERE user_id=$1', [userId]);
        return !!cur && !!await findProof(userId, action, token, cur.email);
      },
      async createApplyProof(appId, email, ttlMs) {
        const token = newToken(), ts = clock();
        await insertChallenge(crypto.randomUUID(), 'ok-papply', appId, email, hash('proof:' + token), isoOf(ts + ttlMs), isoOf(ts));
        return token;
      },
      async applyProofOk(appId, token) {
        if (typeof token !== 'string' || !token || token.length > 100) return false;
        const a = await one('SELECT email FROM provider_applications WHERE id=$1', [String(appId)]);
        return !!a && !!await one("SELECT 1 FROM email_challenges WHERE code_hash=$1 AND purpose='ok-papply' AND user_id=$2 AND email=$3 AND expires_at>$4", [hash('proof:' + token), String(appId), a.email, isoOf(clock())]);
      },
      // ---- 限流 ----
      async hit(rules) {
        const keys = [...new Set(rules.map((r) => r.key))];
        return o.tx(async (t) => {
          // 按排好序的 key 加锁（几个请求的 key 有重叠时不会互相等死），锁住以后再数，数完再记
          for (const k of keys.slice().sort()) await t._lock('rate', k);
          const wait = await t.peek(rules);
          if (wait) return wait;
          const ts = clock();
          for (const k of keys) await t._q('INSERT INTO rate_events (bucket, at) VALUES ($1,$2)', [k, ts]);
          return 0;
        });
      },
      async peek(rules) {
        const ts = clock(); let wait = 0;
        for (const r of rules) {
          const x = await one('SELECT COUNT(*) AS n, MIN(at) AS first FROM rate_events WHERE bucket=$1 AND at>$2', [r.key, ts - r.windowMs]);
          if (x.n >= r.max) wait = Math.max(wait, Math.max(1, Math.ceil((x.first + r.windowMs - ts) / 1000)));
        }
        return wait;
      },
      rateKey(prefix, ...values) { return prefix + ':' + values.map((v) => hash(String(v))).join(':'); },
      // ---- 发件箱 ----
      async enqueueMail(m) {
        const id = crypto.randomUUID();
        await insertOutbox(id, m.userId || null, m.kind, m.to, m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, now());
        return id;
      },
      async enqueuePad() {
        const id = crypto.randomUUID();
        await insertOutbox(id, null, 'pad', '', '', '', null, now());
        return id;
      },
      async finishPad(id) {
        await o.tx(async (t) => {
          await t._one('SELECT kind FROM outbox WHERE id=$1', [id]);
          await t._q("DELETE FROM outbox WHERE id=$1 AND kind='pad'", [id]);
          await t._q("UPDATE reminder_sends SET status='sent' WHERE outbox_id=$1", [id]);
        });
      },
      async dropStaleCodes() {
        await q("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error='验证码已过期' WHERE kind='code' AND status='queued' AND created_at<=$1", [isoOf(clock() - CODE_TTL_MS)]);
      },
      // 取出一封到时间该发的邮件并把下次重试时间推后 leaseMs。一条语句占下：别的进程正锁着的跳过（SKIP LOCKED），不会两个进程占到同一封
      async claimNext(leaseMs) {
        await o.dropStaleCodes();
        const ts = now(), later = isoOf(clock() + (leaseMs || 10 * 60 * 1000));
        const r = await one("UPDATE outbox o SET next_try_at=$2 WHERE o.id=(SELECT id FROM outbox WHERE status='queued' AND next_try_at<=$1 ORDER BY next_try_at, created_at, seq LIMIT 1 FOR UPDATE SKIP LOCKED) AND o.status='queued' AND o.next_try_at<=$1 " +
          'RETURNING o.id, o.user_id AS "userId", o.kind, o.to_addr AS "to", o.subject, o.body, o.headers', [ts, later]);
        return r ? Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null }) : null;
      },
      async markSent(id, blankCode) {
        await o.tx(async (t) => {
          const r = await t._one('SELECT kind FROM outbox WHERE id=$1 FOR UPDATE', [id]);
          const blank = r && (r.kind === 'last' || (blankCode && r.kind === 'code'));
          await t._q("UPDATE outbox SET status='sent', sent_at=$1, tries=tries+1, next_try_at=NULL, last_error=NULL" + (blank ? ", body='', to_addr=''" : '') + ' WHERE id=$2', [now(), id]);
          await t._q("UPDATE reminder_sends SET status='sent' WHERE outbox_id=$1", [id]);
        });
      },
      async dropMail(id, why) {
        await o.tx(async (t) => {
          await t._q("UPDATE outbox SET status='dropped', next_try_at=NULL, body='', to_addr='', headers=NULL, last_error=$1 WHERE id=$2 AND status='queued'", [String(why || '').slice(0, 300), id]);
          await t._q("UPDATE reminder_sends SET status='dropped' WHERE outbox_id=$1 AND status='queued'", [id]);
        });
      },
      async updateMail(id, m) { await q('UPDATE outbox SET subject=$1, body=$2, headers=$3 WHERE id=$4', [m.subject, m.body, m.headers ? JSON.stringify(m.headers) : null, id]); },
      async markFailed(id, err) {
        await o.tx(async (t) => {
          // 只改还在排队的：占的时间过了、另一个进程已经接手发出去（sent）的，这边晚到的失败不把它改回排队（不会多发一遍）
          const r = await t._one('SELECT tries, kind, status FROM outbox WHERE id=$1 FOR UPDATE', [id]); if (!r || r.status !== 'queued') return;
          const tries = r.tries + 1, giveUp = tries > BACKOFF_MIN.length;
          await t._q('UPDATE outbox SET status=$1, tries=$2, next_try_at=$3, last_error=$4 WHERE id=$5', [giveUp ? 'failed' : 'queued', tries, giveUp ? null : isoOf(clock() + BACKOFF_MIN[tries - 1] * 60 * 1000), String(err).slice(0, 300), id]);
          if (giveUp) await t._q("UPDATE reminder_sends SET status='failed' WHERE outbox_id=$1", [id]);
          if (giveUp && (r.kind === 'code' || r.kind === 'last')) await t._q("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE id=$1", [id]);
        });
      },
      async listOutbox(f) {
        f = f || {};
        return (await all('SELECT id, user_id AS "userId", kind, to_addr AS "to", subject, body, headers, status, tries, next_try_at AS "nextTryAt", last_error AS "lastError", created_at AS "createdAt", sent_at AS "sentAt" FROM outbox WHERE kind<>\'pad\' ORDER BY created_at, seq'))
          .filter((r) => (!f.status || r.status === f.status) && (!f.to || r.to === f.to)).map((r) => Object.assign(r, { headers: r.headers ? JSON.parse(r.headers) : null }));
      },
      async purgeExpired() {
        const ts = clock();
        await q('DELETE FROM email_challenges WHERE expires_at<$1', [isoOf(ts - DAY)]);
        await q('DELETE FROM rate_events WHERE at<$1', [ts - DAY]);
        await o.dropStaleCodes();
        await q("UPDATE outbox SET body='' WHERE kind='code' AND status<>'queued' AND body<>'' AND created_at<$1", [isoOf(ts - 60 * 60 * 1000)]);
        await q("UPDATE outbox SET body='', to_addr='', headers=NULL WHERE status<>'queued' AND to_addr<>'' AND created_at<$1", [isoOf(ts - 30 * DAY)]);
        await q('DELETE FROM form_pending WHERE created_at<$1', [isoOf(ts - DAY)]);
        await q("DELETE FROM provider_applications WHERE status IN ('rejected','withdrawn') AND updated_at<$1", [isoOf(ts - 90 * DAY)]);
        await q('DELETE FROM kb_gaps WHERE day<$1', [KB_GAP_KEEP_FROM(ts)]);
        await q('DELETE FROM chat_leases WHERE expires_at<=$1', [ts]);
      },
      // 保存期限（RETENTION）：按批删，每批一条语句（按主键选出最多 batch 行）
      async applyRetention(o2) {
        o2 = o2 || {};
        const batch = o2.batch || 500, maxBatches = o2.maxBatches || 20, ts = clock();
        const iso = (ms) => isoOf(ms), day = (ms) => jstToday(ms);
        const del = async (sql, ...args) => {
          let n = 0;
          for (let i = 0; i < maxBatches; i++) { const c = await run(sql, [...args, batch]); n += c; if (c < batch) break; }
          return n;
        };
        const chatCut = iso(monthsBefore(ts, RETENTION.chatMonths));
        const out = {
          audit: await del('DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at<$1 LIMIT $2)', iso(monthsBefore(ts, RETENTION.auditMonths))),
          outbox: await del("DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE created_at<$1 AND status<>'queued' LIMIT $2)", iso(monthsBefore(ts, RETENTION.outboxRowMonths))),
          reminderSends: await del('DELETE FROM reminder_sends WHERE (user_id, rkey, due, stage) IN (SELECT user_id, rkey, due, stage FROM reminder_sends WHERE due<$1 LIMIT $2)', day(monthsBefore(ts, RETENTION.reminderMonthsAfterDue))),
          chat: await del('DELETE FROM chat_history WHERE user_id IN (SELECT user_id FROM chat_history WHERE updated_at<$1 LIMIT $2)', chatCut),
          chatRounds: 0,
          aiUserSpend: await del('DELETE FROM ai_user_spend WHERE (user_id, day) IN (SELECT user_id, day FROM ai_user_spend WHERE day<$1 LIMIT $2)', day(ts - (RETENTION.aiUserSpendDays - 1) * DAY)),
          aiUsage: await del('DELETE FROM ai_usage WHERE (day, model) IN (SELECT day, model FROM ai_usage WHERE day<$1 LIMIT $2)', day(ts - (RETENTION.aiUsageDays - 1) * DAY)),
          inquiries: 0
        };
        const inqCut = iso(monthsBefore(ts, RETENTION.inquiryMonths));
        for (let i = 0; i < maxBatches; i++) {
          const n = await o.tx(async (t) => {
            const ids = (await t._all('SELECT id FROM inquiries WHERE last_at<$1 LIMIT $2 FOR UPDATE SKIP LOCKED', [inqCut, batch])).map((r) => r.id);
            for (const id of ids) {
              await t._q('DELETE FROM replies WHERE inquiry_id=$1', [id]);
              await t._q('DELETE FROM form_reviews WHERE inquiry_id=$1', [id]);
              await t._q('DELETE FROM inquiries WHERE id=$1', [id]);
            }
            return ids.length;
          });
          out.inquiries += n;
          if (n < batch) break;
        }
        for (let i = 0; i < maxBatches; i++) {
          const n = await o.tx(async (t) => {
            const rows = await t._all('SELECT user_id, messages, round_times FROM chat_history WHERE oldest_at<$1 LIMIT $2 FOR UPDATE SKIP LOCKED', [chatCut, batch]);
            for (const r of rows) {
              const k = trimChat(r, chatCut);
              if (!k) await t._q('DELETE FROM chat_history WHERE user_id=$1', [r.user_id]);
              else await t._q('UPDATE chat_history SET messages=$1, round_times=$2, oldest_at=$3 WHERE user_id=$4', [JSON.stringify(k.messages), JSON.stringify(k.times), k.times[0], r.user_id]);
            }
            return rows.length;
          });
          out.chatRounds += n;
          if (n < batch) break;
        }
        return out;
      },
      // ---- 助手的用量和花费 ----
      async recordAiUsage(userId, dayStr, model, u, costMicro, downgraded) {
        const n = (k) => (u && Number.isFinite(u[k]) ? Math.max(0, Math.round(u[k])) : 0), c = Math.max(0, Math.round(costMicro || 0)), ts = now();
        await o.tx(async (t) => {
          await t._q('INSERT INTO ai_usage (day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded, created_at) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10) ' +
            'ON CONFLICT (day, model) DO UPDATE SET chats=ai_usage.chats+1, requests=ai_usage.requests+excluded.requests, input_tokens=ai_usage.input_tokens+excluded.input_tokens, output_tokens=ai_usage.output_tokens+excluded.output_tokens, ' +
            'cache_write_tokens=ai_usage.cache_write_tokens+excluded.cache_write_tokens, cache_read_tokens=ai_usage.cache_read_tokens+excluded.cache_read_tokens, cost_micro=ai_usage.cost_micro+excluded.cost_micro, downgraded=ai_usage.downgraded+excluded.downgraded',
          [dayStr, String(model).slice(0, 80), n('requests'), n('input_tokens'), n('output_tokens'), n('cache_creation_input_tokens'), n('cache_read_input_tokens'), c, downgraded ? 1 : 0, ts]);
          if (userId && await t._one('SELECT 1 FROM users WHERE id=$1 FOR SHARE', [userId])) {
            await t._q('INSERT INTO ai_user_spend (user_id, day, cost_micro, chats, created_at) VALUES ($1,$2,$3,1,$4) ON CONFLICT (user_id, day) DO UPDATE SET cost_micro=ai_user_spend.cost_micro+excluded.cost_micro, chats=ai_user_spend.chats+1', [userId, dayStr, c, ts]);
          }
        });
      },
      async aiSpend(dayStr, monthStart, userId) {
        const sum = async (sql, a) => ((await one(sql, a)) || {}).n || 0;
        return {
          day: await sum('SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day=$1', [dayStr]),
          month: await sum('SELECT SUM(cost_micro) AS n FROM ai_usage WHERE day>=$1 AND day<=$2', [monthStart, dayStr]),
          user: userId ? await sum('SELECT cost_micro AS n FROM ai_user_spend WHERE user_id=$1 AND day=$2', [userId, dayStr]) : 0
        };
      },
      async listAiUsage(from, to) {
        return (await all('SELECT day, model, chats, requests, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micro, downgraded FROM ai_usage WHERE day>=$1 AND day<=$2 ORDER BY day DESC, model', [from, to])).map(aiUsageRow);
      },
      // ---- “资料库暂无”的按天统计 ----
      async bumpKbGap(dayStr, category, nodes) {
        if (!KB_GAP_OK(dayStr, category, nodes)) throw new Error('kb_gaps 的值不对');
        await q('INSERT INTO kb_gaps (day, category, nodes, n) VALUES ($1,$2,$3,1) ON CONFLICT (day, category, nodes) DO UPDATE SET n=kb_gaps.n+1', [dayStr, category, nodes]);
      },
      async listKbGaps(from, to) { return (await all('SELECT day, category, nodes, n FROM kb_gaps WHERE day>=$1 AND day<=$2 ORDER BY day DESC, category, nodes', [from, to])).map((r) => ({ day: r.day, category: r.category, nodes: r.nodes, n: r.n })); },
      async emailFootprint(userId, email) {
        const n = async (sql, a) => (await one(sql, a)).n;
        return {
          sessions: await n('SELECT COUNT(*) AS n FROM sessions WHERE user_id=$1', [userId]),
          emails: await n('SELECT COUNT(*) AS n FROM user_emails WHERE user_id=$1 OR email=$2', [userId, email || '']),
          challenges: await n('SELECT COUNT(*) AS n FROM email_challenges WHERE user_id=$1 OR email=$2', [userId, email || '']),
          outbox: await n('SELECT COUNT(*) AS n FROM outbox WHERE user_id=$1 OR to_addr=$2', [userId, email || '']),
          reminders: await n('SELECT COUNT(*) AS n FROM reminder_sends WHERE user_id=$1', [userId]),
          rate: await n("SELECT COUNT(*) AS n FROM rate_events WHERE bucket LIKE '%:' || $1 || '%' OR bucket LIKE '%:' || $2 || '%'", [hash(userId), hash(email || '\0')])
        };
      },
      // ---- 事件 ----
      async addEvent(userId, ev, max) {
        return o.tx(async (t) => {
          if (max) {
            await t._lock('events', userId);
            if (await t.countEvents(userId) >= max) throw fullError(LIMIT_MSG.events(max));
          }
          const id = crypto.randomUUID();
          await t._q('INSERT INTO events (id, user_id, type, date, note, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [id, userId, ev.type, ev.date, ev.note || null, now()]);
          await t._log(userId, 'event.create', { type: ev.type });
          return id;
        });
      },
      async countEvents(userId) { return (await one('SELECT COUNT(*) AS n FROM events WHERE user_id=$1', [userId])).n; },
      async listEvents(userId) { return all('SELECT id, type, date, note, done_on AS "doneOn" FROM events WHERE user_id=$1 ORDER BY date, seq', [userId]); },
      async deleteEvent(userId, id) { return (await run('DELETE FROM events WHERE user_id=$1 AND id=$2', [userId, id])) > 0; },
      async setEventDone(userId, id, doneOn) {
        return o.tx(async (t) => {
          const ok = (await t._run('UPDATE events SET done_on=$1 WHERE user_id=$2 AND id=$3', [doneOn || null, userId, id])) > 0;
          if (ok) await t._log(userId, 'event.done', { on: !!doneOn });
          return ok;
        });
      },
      // ---- 任务完成的日期（done_log） ----
      async logDone(userId, nodeId, dueOn, doneOn) {
        await q('INSERT INTO done_log (user_id, node_id, done_on, due_on) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, node_id) DO UPDATE SET done_on=excluded.done_on, due_on=excluded.due_on', [userId, nodeId, doneOn, dueOn || null]);
      },
      async unlogDone(userId, nodeId) { return (await run('DELETE FROM done_log WHERE user_id=$1 AND node_id=$2', [userId, nodeId])) > 0; },
      async listDoneLog(userId) { return all('SELECT node_id AS "nodeId", done_on AS "doneOn", due_on AS "dueOn" FROM done_log WHERE user_id=$1 ORDER BY node_id', [userId]); },
      async getDoneLog(userId, nodeId) { return (await one('SELECT node_id AS "nodeId", done_on AS "doneOn", due_on AS "dueOn" FROM done_log WHERE user_id=$1 AND node_id=$2', [userId, nodeId])) || null; },
      // ---- 缴费记录 ----
      LEDGER_MAX,
      async listLedger(userId) { return (await all('SELECT * FROM ledger_items WHERE user_id=$1 ORDER BY kind, period', [userId])).map(lrow); },
      async getLedger(userId, kind, period) { return lrow(await one('SELECT * FROM ledger_items WHERE user_id=$1 AND kind=$2 AND period=$3', [userId, kind, period])); },
      async countLedger(userId) { return (await one('SELECT COUNT(*) AS n FROM ledger_items WHERE user_id=$1', [userId])).n; },
      async upsertLedger(userId, item) {
        return o.tx(async (t) => {
          await t._lock('ledger', userId);
          const had = await t._one('SELECT id, created_at FROM ledger_items WHERE user_id=$1 AND kind=$2 AND period=$3', [userId, item.kind, item.period]);
          if (!had && await t.countLedger(userId) >= LEDGER_MAX) throw fullError(LIMIT_MSG.ledger());
          await t._ledgerWrite(userId, item, had);
          await t._log(userId, 'ledger.save', { n: 1 });
          return t.getLedger(userId, item.kind, item.period);
        });
      },
      async backfillLedger(userId, items, overwrite) {
        return o.tx(async (t) => {
          await t._lock('ledger', userId);
          let n = 0;
          for (const item of items) {
            const had = await t._one('SELECT id, created_at FROM ledger_items WHERE user_id=$1 AND kind=$2 AND period=$3', [userId, item.kind, item.period]);
            if (had && !overwrite) continue;
            if (!had && await t.countLedger(userId) >= LEDGER_MAX) throw fullError(LIMIT_MSG.ledger());
            await t._ledgerWrite(userId, Object.assign({}, item, { backfill: true }), had); n++;
          }
          await t._log(userId, 'ledger.backfill', { n });
          return n;
        });
      },
      async deleteLedger(userId, kind, period) {
        return o.tx(async (t) => {
          const ok = (await t._run('DELETE FROM ledger_items WHERE user_id=$1 AND kind=$2 AND period=$3', [userId, kind, period])) > 0;
          if (ok) await t._log(userId, 'ledger.delete');
          return ok;
        });
      },
      async clearLedger(userId) {
        return o.tx(async (t) => { await t._mustUser(userId); const n = await t._run('DELETE FROM ledger_items WHERE user_id=$1', [userId]); await t._log(userId, 'ledger.clear', { n }); return n; });
      },
      // ---- 日语考试的计划和成绩 ----
      async listExamPlans(userId) { return (await all('SELECT * FROM exam_plans WHERE user_id=$1 ORDER BY created_at, id', [userId])).map(eprow); },
      async getExamPlan(userId, id) { return eprow(await one('SELECT * FROM exam_plans WHERE user_id=$1 AND id=$2', [userId, String(id)])); },
      async addExamPlan(userId, p, max) {
        return o.tx(async (t) => {
          if (max) {
            await t._lock('exam_plans', userId);
            if ((await t._one('SELECT COUNT(*) AS n FROM exam_plans WHERE user_id=$1', [userId])).n >= max) throw fullError(LIMIT_MSG.examPlans(max));
          }
          const id = crypto.randomUUID(), ts = now();
          await t._q('INSERT INTO exam_plans (id, user_id, exam_id, session_id, target, dates, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [id, userId, p.examId, p.sessionId || null, p.target || null, JSON.stringify(p.dates || {}), ts, ts]);
          await t._log(userId, 'exam.plan.save');
          return t.getExamPlan(userId, id);
        });
      },
      async updateExamPlan(userId, id, p) {
        return o.tx(async (t) => {
          const ok = (await t._run('UPDATE exam_plans SET target=$1, dates=$2, updated_at=$3 WHERE user_id=$4 AND id=$5', [p.target || null, JSON.stringify(p.dates || {}), now(), userId, String(id)])) > 0;
          if (ok) await t._log(userId, 'exam.plan.save');
          return ok ? t.getExamPlan(userId, id) : null;
        });
      },
      async deleteExamPlan(userId, id) {
        return o.tx(async (t) => {
          const ok = (await t._run('DELETE FROM exam_plans WHERE user_id=$1 AND id=$2', [userId, String(id)])) > 0;
          if (ok) await t._log(userId, 'exam.plan.delete');
          return ok;
        });
      },
      async listExamResults(userId) { return (await all('SELECT * FROM exam_results WHERE user_id=$1 ORDER BY COALESCE(taken_on, substr(created_at,1,10)), created_at, seq', [userId])).map(errow); },
      async getExamResult(userId, id) { return errow(await one('SELECT * FROM exam_results WHERE user_id=$1 AND id=$2', [userId, String(id)])); },
      async addExamResult(userId, r, max) {
        return o.tx(async (t) => {
          if (max) {
            await t._lock('exam_results', userId);
            if ((await t._one('SELECT COUNT(*) AS n FROM exam_results WHERE user_id=$1', [userId])).n >= max) throw fullError(LIMIT_MSG.examResults(max));
          }
          const id = crypto.randomUUID(), ts = now();
          await t._q('INSERT INTO exam_results (id, user_id, exam_id, taken_on, session_id, level, score, passed, cert_on, note, applied, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11,$12)',
            [id, userId, r.examId, r.takenOn || null, r.sessionId || null, r.level || null, r.score == null ? null : r.score, r.passed, r.certOn || null, r.note || null, ts, ts]);
          await t._log(userId, 'exam.result.save');
          return t.getExamResult(userId, id);
        });
      },
      async updateExamResult(userId, id, r) {
        return o.tx(async (t) => {
          const ok = (await t._run('UPDATE exam_results SET exam_id=$1, taken_on=$2, session_id=$3, level=$4, score=$5, passed=$6, cert_on=$7, note=$8, updated_at=$9 WHERE user_id=$10 AND id=$11',
            [r.examId, r.takenOn || null, r.sessionId || null, r.level || null, r.score == null ? null : r.score, r.passed, r.certOn || null, r.note || null, now(), userId, String(id)])) > 0;
          if (ok) await t._log(userId, 'exam.result.save');
          return ok ? t.getExamResult(userId, id) : null;
        });
      },
      async markExamResultApplied(userId, id) { return (await run('UPDATE exam_results SET applied=1 WHERE user_id=$1 AND id=$2', [userId, String(id)])) > 0; },
      async deleteExamResult(userId, id) {
        return o.tx(async (t) => {
          const ok = (await t._run('DELETE FROM exam_results WHERE user_id=$1 AND id=$2', [userId, String(id)])) > 0;
          if (ok) await t._log(userId, 'exam.result.delete');
          return ok;
        });
      },
      // ---- 服务商 ----
      async createProvider(p) {
        const id = crypto.randomUUID(), token = newToken();
        await o.tx(async (t) => {
          await t._q('INSERT INTO providers (id, token_hash, name, category, area, langs, fee_note, license_no, fee_model, active, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [id, hash(token), p.name, p.category, p.area || null, p.langs || null, p.feeNote || null, p.licenseNo || null, p.feeModel, 1, now()]);
          await t._q('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, 'direct', null, p.address || null, p.licenseBody || null, null, now()]);
          await t._log(null, 'provider.create', { id, category: p.category });
        });
        return Object.assign(await o.getProvider(id), { token });
      },
      async getProvider(id) { return prow(await one('SELECT * FROM providers WHERE id=$1', [id])); },
      async providerByToken(token) { return typeof token === 'string' && token ? prow(await one('SELECT * FROM providers WHERE token_hash=$1 AND active=1', [hash(token)])) : null; },
      async providerMeta(id) { return pmeta(await one('SELECT * FROM provider_meta WHERE provider_id=$1', [id])); },
      configureListing(c) { if (c && Number.isInteger(c.graceDays)) listing.graceDays = c.graceDays; },
      async providerListing(id, today) {
        today = today || jstToday(clock());
        const p = await one('SELECT p.active, m.source, m.claimed_at FROM providers p LEFT JOIN provider_meta m ON m.provider_id=p.id WHERE p.id=$1', [id]);
        if (!p) return listingOf(null);
        return listingOf(p, await all("SELECT period_start, period_end, due_date, status, method FROM invoices WHERE provider_id=$1 AND status IN ('paid','issued') ORDER BY period_start, seq", [id]), today, listing.graceDays);
      },
      async listProviders(category, today) {
        const rows = category ? await all('SELECT * FROM providers WHERE active=1 AND category=$1 ORDER BY created_at, seq', [category]) : await all('SELECT * FROM providers WHERE active=1 ORDER BY created_at, seq');
        const out = [];
        for (const r of rows) {
          if (!(await o.providerListing(r.id, today)).listed) continue;
          const m = (await o.providerMeta(r.id)) || { address: '', licenseBody: '' };
          out.push(Object.assign(prow(r), { address: m.address, licenseBody: m.licenseBody }));
        }
        return out;
      },
      async listAllProviders() { return (await all('SELECT * FROM providers ORDER BY created_at, seq')).map(prow); },
      async setProviderActive(id, on) {
        await o.tx(async (t) => {
          await t._q('UPDATE providers SET active=$1 WHERE id=$2', [on ? 1 : 0, id]);
          if (!on) {
            await t._q('UPDATE providers SET token_hash=$1 WHERE id=$2', ['revoked:' + newToken(), id]);
            await t.dropProviderMails(id, '服务商已下架');
            await t._q('UPDATE provider_notices SET pending_since=NULL WHERE provider_id=$1', [id]);
            await t._log(null, 'provider.revoke', { id });
          }
          await t._log(null, 'provider.active', { id, on: !!on });
        });
      },
      async dropProviderMails(id, why) {
        const c = await one('SELECT email FROM provider_contacts WHERE provider_id=$1', [id]);
        if (!c) return;
        for (const r of await all("SELECT id FROM outbox WHERE to_addr=$1 AND kind IN ('pnotice','billing') AND status='queued' ORDER BY seq", [c.email])) await o.dropMail(r.id, why);
      },
      // ---- 入驻申请 ----
      async createApplication(a) {
        const id = crypto.randomUUID(), ref = 'A' + safeCode(7), ts = now();
        await o.tx(async (t) => {
          await t._q('INSERT INTO provider_applications (id,ref,status,category,name,address,license_no,license_body,fee_note,area,langs,fee_model,email,email_verified_at,terms_version,agreed_at,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)',
            [id, ref, 'pending', a.category, a.name, a.address, a.licenseNo || null, a.licenseBody || null, a.feeNote || null, a.area || null, a.langs || null, a.feeModel, a.email, ts, a.termsVersion, ts, ts, ts]);
          await t._log(null, 'papply.submit', { id, category: a.category });
        });
        return { id, ref };
      },
      async getApplication(id) { return arow(await one('SELECT * FROM provider_applications WHERE id=$1', [String(id)])); },
      async applicationByRef(ref) { return arow(await one('SELECT * FROM provider_applications WHERE ref=$1', [String(ref)])); },
      async latestApplicationByEmail(email) { return arow(await one('SELECT * FROM provider_applications WHERE email=$1 ORDER BY created_at DESC, seq DESC LIMIT 1', [email])); },
      async openApplicationByEmail(email) { return arow(await one("SELECT * FROM provider_applications WHERE email=$1 AND status IN ('pending','changes_requested') ORDER BY seq LIMIT 1", [email])); },
      async providerByContact(email) { const r = await one('SELECT provider_id FROM provider_contacts WHERE email=$1', [email]); return r ? r.provider_id : null; },
      async listApplications(status) {
        const rows = status ? await all('SELECT * FROM provider_applications WHERE status=$1 ORDER BY created_at, seq', [status]) : await all('SELECT * FROM provider_applications ORDER BY created_at, seq');
        return rows.map(arow);
      },
      async resubmitApplication(id, a, termsVersion) {
        return o.tx(async (t) => {
          const n = await t._run("UPDATE provider_applications SET status='pending', category=$1, name=$2, address=$3, license_no=$4, license_body=$5, fee_note=$6, area=$7, langs=$8, fee_model=$9, terms_version=$10, agreed_at=$11, updated_at=$12 WHERE id=$13 AND status='changes_requested'",
            [a.category, a.name, a.address, a.licenseNo || null, a.licenseBody || null, a.feeNote || null, a.area || null, a.langs || null, a.feeModel, termsVersion, now(), now(), id]);
          if (n === 1) await t._log(null, 'papply.resubmit', { id });
          return n === 1;
        });
      },
      async withdrawApplication(id) {
        return o.tx(async (t) => {
          const n = await t._run("UPDATE provider_applications SET status='withdrawn', updated_at=$1, decided_at=$2 WHERE id=$3 AND status IN ('pending','changes_requested')", [now(), now(), id]);
          if (n === 1) await t._log(null, 'papply.withdraw', { id });
          return n === 1;
        });
      },
      async decideApplication(id, status, by, msg, notice, key) {
        return o.tx(async (t) => {
          const a = await t._one("SELECT * FROM provider_applications WHERE id=$1 AND status='pending' FOR UPDATE", [id]);
          if (!a || reviewKeyOf(a) !== key) return false;
          if ((await t._run("UPDATE provider_applications SET status=$1, review_msg=$2, decided_by=$3, decided_at=$4, updated_at=$5 WHERE id=$6 AND status='pending'", [status, msg, by, now(), now(), id])) !== 1) return false;
          if (notice) await t.enqueueMail({ kind: 'notice', to: notice.to, subject: notice.subject, body: notice.body });
          await t._log(null, status === 'rejected' ? 'papply.reject' : 'papply.changes', { id, by });
          return true;
        });
      },
      async approveApplication(id, by, check, invoice, mail, key) {
        return o.tx(async (t) => {
          const a = await t._one("SELECT * FROM provider_applications WHERE id=$1 AND status='pending' FOR UPDATE", [id]);
          if (!a || reviewKeyOf(a) !== key) return null;
          await t._lock('contact', a.email);
          if (await t._one('SELECT 1 FROM provider_contacts WHERE email=$1', [a.email])) return null;
          const pid = crypto.randomUUID(), ts = now();
          await t._q('INSERT INTO providers (id, token_hash, name, category, area, langs, fee_note, license_no, fee_model, active, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [pid, 'unclaimed:' + newToken(), a.name, a.category, a.area, a.langs, a.fee_note, a.license_no, a.fee_model, 1, ts]);
          await t._q('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES ($1,$2,$3,$4,$5,$6,NULL)', [pid, 'apply', id, a.address, a.license_body, a.terms_version]);
          await t._q('INSERT INTO provider_contacts (provider_id,email,verified_at,notify_on,unsub_token,bounced_at) VALUES ($1,$2,$3,1,$4,NULL)', [pid, a.email, a.email_verified_at, newToken()]);
          await t._q("UPDATE provider_applications SET status='approved', provider_id=$1, license_check_method=$2, license_check_note=$3, license_checked_on=$4, license_checked_by=$5, decided_by=$6, decided_at=$7, updated_at=$8 WHERE id=$9",
            [pid, check ? check.method : null, check ? check.note || null : null, check ? check.checkedOn : null, check ? by : null, by, ts, ts, id]);
          const inv = await t.createInvoice(Object.assign({}, invoice, { providerId: pid }));
          const m = mail(await t.getInvoice(inv));
          await t.enqueueMail({ kind: 'notice', to: a.email, subject: m.subject, body: m.body });
          await t._log(null, 'papply.approve', { id, providerId: pid, by, method: check ? check.method : null });
          return { providerId: pid, freeUntil: invoice.periodEnd };
        });
      },
      // ---- 服务商的联系邮箱和令牌 ----
      async providerContact(id) {
        const c = await one('SELECT email, notify_on, unsub_token, bounced_at FROM provider_contacts WHERE provider_id=$1', [id]);
        return c ? { email: c.email, notify: !!c.notify_on, unsubToken: c.unsub_token, bounced: !!c.bounced_at } : null;
      },
      async claimableProviderByEmail(email) {
        const r = await one("SELECT p.id FROM provider_contacts c JOIN providers p ON p.id=c.provider_id JOIN provider_meta m ON m.provider_id=p.id WHERE c.email=$1 AND p.active=1 AND m.source='apply'", [email]);
        return r ? r.id : null;
      },
      async claimProviderToken(id, notice) {
        const token = newToken();
        await o.tx(async (t) => {
          await t._q('UPDATE providers SET token_hash=$1 WHERE id=$2', [hash(token), id]);
          await t._q('UPDATE provider_meta SET claimed_at=COALESCE(claimed_at, $1) WHERE provider_id=$2', [now(), id]);
          if (notice) await t.enqueueMail({ kind: 'notice', to: notice.to, subject: notice.subject, body: notice.body });
          await t._log(null, 'provider.claim', { id });
        });
        return token;
      },
      async setProviderNotify(id, on) {
        return o.tx(async (t) => {
          if ((await t._run('UPDATE provider_contacts SET notify_on=$1 WHERE provider_id=$2', [on ? 1 : 0, id])) !== 1) return false;
          if (!on) {
            const c = await t._one('SELECT email FROM provider_contacts WHERE provider_id=$1', [id]);
            for (const m of await t._all("SELECT id FROM outbox WHERE to_addr=$1 AND kind='pnotice' AND status='queued' ORDER BY seq", [c.email])) await t.dropMail(m.id, '已关闭新咨询通知');
            await t._q('UPDATE provider_notices SET pending_since=NULL WHERE provider_id=$1', [id]);
          }
          await t._log(null, 'provider.notify', { id, on: !!on });
          return true;
        });
      },
      async providerUnsubscribe(token) {
        const r = typeof token === 'string' && token ? await one('SELECT provider_id FROM provider_contacts WHERE unsub_token=$1 AND notify_on=1', [token]) : null;
        return r ? o.setProviderNotify(r.provider_id, false) : false;
      },
      // ---- 账单 ----
      // 同一家同一期只有一张有效的（invoice_period），参考编号不重（ref_code UNIQUE）：ON CONFLICT DO NOTHING 之后按 rowCount 判断
      async createInvoice(inv) {
        const id = crypto.randomUUID();
        return o.tx(async (t) => {
          for (let i = 0; ; i++) {
            const ref = 'ZN' + inv.period.slice(2, 4) + inv.period.slice(5, 7) + '-' + safeCode(6);
            const n = await t._run('INSERT INTO invoices (id,provider_id,period,period_start,period_end,plan,amount_yen,tax_yen,plan_version,method,ref_code,status,issued_at,due_date,paid_on,paid_by,paid_note,void_reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NULL,NULL) ON CONFLICT DO NOTHING',
              [id, inv.providerId, inv.period, inv.periodStart, inv.periodEnd, inv.plan, inv.amountYen, inv.taxYen, inv.planVersion, inv.method, ref, inv.status || 'issued', now(), inv.dueDate, inv.paidOn || null, inv.paidBy || null]);
            if (n !== 1) {
              if (await t._one("SELECT 1 FROM invoices WHERE provider_id=$1 AND period=$2 AND status<>'void'", [inv.providerId, inv.period])) return null;
              if (i < 5) continue;
              throw new Error('参考编号生成失败');
            }
            await t._log(null, 'invoice.issue', { id, providerId: inv.providerId, period: inv.period });
            return id;
          }
        });
      },
      async getInvoice(id) { return irow(await one('SELECT * FROM invoices WHERE id=$1', [String(id)])); },
      async invoiceFor(providerId, period) { return irow(await one("SELECT * FROM invoices WHERE provider_id=$1 AND period=$2 AND status<>'void'", [providerId, period])); },
      async listInvoices(f) {
        f = f || {};
        const where = [], args = [];
        if (f.status) { args.push(f.status); where.push('status=$' + args.length); }
        if (f.providerId) { args.push(f.providerId); where.push('provider_id=$' + args.length); }
        return (await all('SELECT * FROM invoices' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY period DESC, issued_at DESC, seq', args)).map(irow);
      },
      async markInvoicePaid(id, paidOn, by, note) {
        return o.tx(async (t) => {
          const n = await t._run("UPDATE invoices SET status='paid', paid_on=$1, paid_by=$2, paid_note=$3 WHERE id=$4 AND status='issued'", [paidOn, by, note || null, String(id)]);
          if (n === 1) { await t.dropInvoiceMails(id, '账单已付款'); await t._log(null, 'invoice.paid', { id, by }); }
          return n === 1;
        });
      },
      async voidInvoice(id, reason, by) {
        return o.tx(async (t) => {
          const n = await t._run("UPDATE invoices SET status='void', void_reason=$1 WHERE id=$2 AND status='issued'", [reason, String(id)]);
          if (n === 1) { await t.dropInvoiceMails(id, '账单已作废'); await t._log(null, 'invoice.void', { id, by }); }
          return n === 1;
        });
      },
      async dropInvoiceMails(id, why) {
        for (const r of await all("SELECT outbox_id FROM invoice_reminders WHERE invoice_id=$1 AND outbox_id IS NOT NULL AND stage<>'hidden' ORDER BY seq", [String(id)])) await o.dropMail(r.outbox_id, why);
      },
      async billableProviders() { return all("SELECT p.id, p.category FROM providers p JOIN provider_meta m ON m.provider_id=p.id WHERE p.active=1 AND (m.source='legacy' OR (m.source='apply' AND m.claimed_at IS NOT NULL)) ORDER BY p.created_at, p.seq"); },
      async claimInvoiceReminder(invoiceId, stage) { return (await run('INSERT INTO invoice_reminders (invoice_id,stage,outbox_id,created_at) VALUES ($1,$2,NULL,$3) ON CONFLICT DO NOTHING', [invoiceId, String(stage), now()])) === 1; },
      async attachInvoiceReminder(invoiceId, stage, outboxId) { await q('UPDATE invoice_reminders SET outbox_id=$1 WHERE invoice_id=$2 AND stage=$3', [outboxId, invoiceId, String(stage)]); },
      async invoiceReminderOfMail(outboxId) { return (await one('SELECT invoice_id AS "invoiceId", stage FROM invoice_reminders WHERE outbox_id=$1', [outboxId])) || null; },
      async listInvoiceReminders(invoiceId) { return all('SELECT stage, outbox_id AS "outboxId" FROM invoice_reminders WHERE invoice_id=$1 ORDER BY created_at, seq', [invoiceId]); },
      async migrateLegacyProviders(period, periodStart, periodEnd, check, feeModel) {
        const out = [];
        for (const p of await all('SELECT * FROM providers WHERE id NOT IN (SELECT provider_id FROM provider_meta) ORDER BY seq')) {
          const r = await o.tx(async (t) => {
            const issues = check ? check(prow(p)) : [];
            if (feeModel) await t._q('UPDATE providers SET fee_model=$1 WHERE id=$2', [feeModel(p.category), p.id]);
            if ((await t._run('INSERT INTO provider_meta (provider_id,source,application_id,address,license_body,terms_version,claimed_at) VALUES ($1,$2,NULL,NULL,NULL,NULL,NULL) ON CONFLICT DO NOTHING', [p.id, issues.length ? 'legacy-hold' : 'legacy'])) !== 1) return null;
            if (issues.length) {
              await t._log(null, 'provider.migrate', { id: p.id, held: issues });
              return { id: p.id, held: issues };
            }
            const inv = await t.createInvoice({ providerId: p.id, period, periodStart, periodEnd, plan: 'migration', amountYen: 0, taxYen: 0, planVersion: 'migration', method: 'migration', dueDate: periodStart, status: 'paid', paidOn: jstToday(clock()), paidBy: 'migration' });
            await t._log(null, 'provider.migrate', { id: p.id, invoiceId: inv });
            return { id: p.id, held: null };
          });
          if (r) out.push(r);
        }
        return out;
      },
      // ---- 新咨询通知 ----
      async dueNotices(delayMs, intervalMs) {
        const ts = clock();
        return all("SELECT n.provider_id AS \"providerId\", n.pending_since AS \"pendingSince\" FROM provider_notices n WHERE n.pending_since IS NOT NULL AND n.pending_since<=$1 AND (n.last_sent_at IS NULL OR n.last_sent_at<=$2) AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.id=n.outbox_id AND o.status='queued') ORDER BY n.seq",
          [isoOf(ts - delayMs), isoOf(ts - intervalMs)]);
      },
      async countInquiries(providerId, from, to) { return (await one('SELECT COUNT(*) AS n FROM inquiries WHERE provider_id=$1 AND created_at>=$2 AND created_at<=$3', [providerId, from, to])).n; },
      async noticeQueued(providerId, from, to, outboxId) {
        await q('UPDATE provider_notices SET pending_since=NULL, last_sent_at=CASE WHEN $1::text IS NULL THEN last_sent_at ELSE $2 END, outbox_id=COALESCE($1::text, outbox_id), win_start=$3, win_end=$4 WHERE provider_id=$5', [outboxId == null ? null : outboxId, now(), from, to, providerId]);
      },
      async noticeOfMail(outboxId) { return (await one('SELECT provider_id AS "providerId", win_start AS "winStart", win_end AS "winEnd" FROM provider_notices WHERE outbox_id=$1', [outboxId])) || null; },
      // ---- 咨询 ----
      async addInquiry(userId, x) {
        const id = crypto.randomUUID(), ts = now();
        await o.tx(async (t) => {
          await t._q('INSERT INTO inquiries (id,user_id,provider_id,node_id,category,summary,consent_at,status,created_at,form_draft_id,form_snapshot,last_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
            [id, userId, x.providerId, x.nodeId || null, x.category, x.summary, ts, 'sent', ts, x.formDraftId || null, x.formSnapshot ? JSON.stringify(x.formSnapshot) : null, ts]);
          if (await t._one('SELECT 1 FROM provider_contacts WHERE provider_id=$1 AND notify_on=1 AND bounced_at IS NULL', [x.providerId])) {
            await t._q('INSERT INTO provider_notices (provider_id,pending_since) VALUES ($1,$2) ON CONFLICT (provider_id) DO UPDATE SET pending_since=COALESCE(provider_notices.pending_since, excluded.pending_since)', [x.providerId, ts]);
          }
          await t._log(userId, 'inquiry.create', Object.assign({ id, category: x.category, providerId: x.providerId }, x.formSnapshot ? { form: true } : {}));
        });
        return id;
      },
      async hasOpenInquiry(userId, providerId, summary) { return !!await one("SELECT 1 FROM inquiries WHERE user_id=$1 AND provider_id=$2 AND summary=$3 AND status<>'closed'", [userId, providerId, summary]); },
      async listInquiries(userId) {
        const rows = await all('SELECT i.id, i.node_id AS "nodeId", i.category, i.summary, i.status, i.created_at AS "createdAt", i.form_draft_id AS "formDraftId", i.form_snapshot AS snap, p.name AS "providerName" FROM inquiries i JOIN providers p ON p.id=i.provider_id WHERE i.user_id=$1 ORDER BY i.created_at, i.seq', [userId]);
        const out = [];
        for (const x of rows) out.push(await formTag(Object.assign(x, { replies: await repliesOf(x.id) })));
        return out;
      },
      async listInquiriesFor(providerId) {
        const rows = await all('SELECT id, node_id AS "nodeId", category, summary, status, created_at AS "createdAt", form_snapshot AS snap FROM inquiries WHERE provider_id=$1 ORDER BY created_at DESC, seq DESC', [providerId]);
        const out = [];
        for (const x of rows) out.push(await formTag(Object.assign(x, { replies: await repliesOf(x.id) })));
        return out;
      },
      async inquiryOf(providerId, id) { return one('SELECT id, status FROM inquiries WHERE provider_id=$1 AND id=$2', [providerId, id]); },
      // ---- 文书准备 ----
      async createFormDraft(userId, formId, checkedOn, vals, max) {
        return o.tx(async (t) => {
          if (max) {
            await t._lock('form_drafts', userId);
            if (await t.countFormDrafts(userId) >= max) throw fullError(LIMIT_MSG.formDrafts(max));
          }
          const id = crypto.randomUUID(), ts = now();
          await t._q('INSERT INTO form_drafts (id,user_id,form_id,form_checked_on,vals,judgment,created_at,updated_at,version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0)', [id, userId, formId, checkedOn, JSON.stringify(vals || {}), '{}', ts, ts]);
          await t._log(userId, 'form.draft.create', {});
          return t.getFormDraft(userId, id);
        });
      },
      async countFormDrafts(userId) { return (await one('SELECT COUNT(*) AS n FROM form_drafts WHERE user_id=$1', [userId])).n; },
      async getFormDraft(userId, id) { return drow(await one('SELECT * FROM form_drafts WHERE id=$1 AND user_id=$2', [String(id), userId])); },
      async latestFormDraft(userId, formId) { return drow(await one('SELECT * FROM form_drafts WHERE user_id=$1 AND form_id=$2 ORDER BY updated_at DESC, seq DESC LIMIT 1', [userId, formId])); },
      async listFormDrafts(userId) { return (await all('SELECT * FROM form_drafts WHERE user_id=$1 ORDER BY updated_at DESC, seq DESC', [userId])).map(drow).map(draftSummary); },
      async judgmentsOf(userId) {
        const out = [];
        for (const r of await all('SELECT judgment FROM form_drafts WHERE user_id=$1 ORDER BY seq', [userId])) out.push(...Object.values(JSON.parse(r.judgment)));
        for (const r of await all('SELECT payload FROM form_pending WHERE user_id=$1 ORDER BY seq', [userId])) { const p = JSON.parse(r.payload); if (p.entry) out.push(p.entry); }
        return out;
      },
      async updateFormDraft(userId, id, patch, expected, action, detail) {
        return o.tx(async (t) => {
          const d = await t.getFormDraft(userId, id);
          if (!d || (expected != null && d.version !== expected)) return null;
          const n = await t._run('UPDATE form_drafts SET vals=$1, judgment=$2, updated_at=$3, version=version+1 WHERE id=$4 AND user_id=$5 AND version=$6',
            [JSON.stringify(patch.vals || d.vals), JSON.stringify(patch.judgment || d.judgment), now(), d.id, userId, d.version]);
          if (n !== 1) return null;
          if (action) await t._log(userId, action, detail || null);
          return t.getFormDraft(userId, id);
        });
      },
      async deleteFormDraft(userId, id) {
        return o.tx(async (t) => {
          const ok = (await t._run('DELETE FROM form_drafts WHERE id=$1 AND user_id=$2', [String(id), userId])) > 0;
          if (ok) { await t._q('DELETE FROM form_pending WHERE draft_id=$1 AND user_id=$2', [String(id), userId]); await t._log(userId, 'form.draft.delete'); }
          return ok;
        });
      },
      async addFormPending(userId, draftId, field, payload) {
        const id = crypto.randomUUID();
        await q('INSERT INTO form_pending (id,user_id,draft_id,field,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6)', [id, userId, draftId || null, field, JSON.stringify(payload), now()]);
        return id;
      },
      async getFormPending(userId, id) {
        const r = await one('SELECT * FROM form_pending WHERE id=$1 AND user_id=$2 AND created_at>=$3', [String(id), userId, isoOf(clock() - DAY)]);
        return r ? JSON.parse(r.payload) : null;
      },
      async dropFormPending(userId, id) { return (await run('DELETE FROM form_pending WHERE id=$1 AND user_id=$2', [String(id), userId])) > 0; },
      async listFormPending(userId) {
        return (await all('SELECT * FROM form_pending WHERE user_id=$1 AND created_at>=$2 ORDER BY created_at, seq', [userId, isoOf(clock() - DAY)]))
          .map((r) => ({ id: r.id, draftId: r.draft_id, field: r.field, payload: JSON.parse(r.payload) }));
      },
      // 取出并删掉（一条语句：同时来的两次确认只有一次拿到）。过期的不取、也不删（和 SQLite 那边一样）
      async takeFormPending(userId, id) {
        const r = await one('DELETE FROM form_pending WHERE id=$1 AND user_id=$2 AND created_at>=$3 RETURNING payload', [String(id), userId, isoOf(clock() - DAY)]);
        return r ? JSON.parse(r.payload) : null;
      },
      async formReviewsOfDraft(userId, draftId) {
        return (await all('SELECT i.id, i.status, i.form_snapshot AS snap, p.name AS "providerName", r.fields, r.judgment, r.note, r.confirmed_at, r.confirmed_by, r.attested_at FROM inquiries i JOIN providers p ON p.id=i.provider_id LEFT JOIN form_reviews r ON r.inquiry_id=i.id WHERE i.user_id=$1 AND i.form_draft_id=$2 ORDER BY i.created_at, i.seq', [userId, draftId]))
          .map((x) => ({ inquiryId: x.id, status: x.status, providerName: x.providerName, snapshot: x.snap ? JSON.parse(x.snap) : null, review: x.fields ? rrow(x) : null }));
      },
      async formInquiryProviders(userId, draftId) { return (await all('SELECT provider_id AS p, MIN(seq) AS s FROM inquiries WHERE user_id=$1 AND form_draft_id=$2 GROUP BY provider_id ORDER BY s', [userId, draftId])).map((r) => r.p); },
      async hasOpenFormInquiry(userId, providerId, draftId) { return !!await one("SELECT 1 FROM inquiries WHERE user_id=$1 AND provider_id=$2 AND form_draft_id=$3 AND status<>'closed'", [userId, providerId, draftId]); },
      async inquiryFormOf(providerId, inquiryId) {
        const r = await one('SELECT id, status, form_snapshot AS snap FROM inquiries WHERE provider_id=$1 AND id=$2', [providerId, String(inquiryId)]);
        return r && r.snap ? { id: r.id, status: r.status, snapshot: JSON.parse(r.snap) } : null;
      },
      async getFormReview(inquiryId) { const r = await one('SELECT * FROM form_reviews WHERE inquiry_id=$1', [inquiryId]); return r ? rrow(r) : null; },
      // 查和写在一个事务里：① 咨询那一行 FOR UPDATE（是这家服务商的、还在、没结束），② 已经确认过的不改（ON CONFLICT DO UPDATE … WHERE confirmed_at IS NULL，看 rowCount）。
      // 不行返回 null、什么都不写（服务器按原因答 404 或 409）。原来这些检查在调用方，和写入隔着几次 await：删号、结束咨询、另一个标签页的确认都可能插进来
      async saveFormReview(inquiryId, providerId, r) {
        const ok = await o.tx(async (t) => {
          const i = await t._one('SELECT user_id, status FROM inquiries WHERE id=$1 AND provider_id=$2 FOR UPDATE', [String(inquiryId), providerId]);
          if (!i || i.status === 'closed') return false;
          if ((await t._run('INSERT INTO form_reviews (inquiry_id,provider_id,fields,judgment,note,updated_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (inquiry_id) DO UPDATE SET fields=excluded.fields, judgment=excluded.judgment, note=excluded.note, updated_at=excluded.updated_at WHERE form_reviews.confirmed_at IS NULL',
            [String(inquiryId), providerId, JSON.stringify(r.fields), JSON.stringify(r.judgment), r.note || null, now()])) !== 1) return false;
          await t._touchInquiry(String(inquiryId));
          await t._log(i.user_id, 'form.review.save', { id: String(inquiryId) });
          return true;
        });
        return ok ? o.getFormReview(String(inquiryId)) : null;
      },
      // 确认：先锁咨询那一行（和 deleteUser、saveFormReview 同一个先后：先咨询、后核对），结束了的咨询不收确认
      async confirmFormReview(inquiryId, by) {
        const ts = now();
        return o.tx(async (t) => {
          const i = await t._one('SELECT status FROM inquiries WHERE id=$1 FOR UPDATE', [inquiryId]);
          if (!i || i.status === 'closed') return false;
          const ok = (await t._run('UPDATE form_reviews SET confirmed_at=$1, confirmed_by=$2, attested_at=$3, updated_at=$4 WHERE inquiry_id=$5 AND confirmed_at IS NULL', [ts, JSON.stringify(by), ts, ts, inquiryId])) === 1;
          if (ok) { await t._touchInquiry(inquiryId); await t._log(await t._inqUser(inquiryId), 'form.review.confirm', { id: inquiryId }); }
          return ok;
        });
      },
      async unconfirmFormReview(inquiryId) {
        return o.tx(async (t) => {
          if (!await t._one('SELECT 1 FROM inquiries WHERE id=$1 FOR UPDATE', [inquiryId])) return false;
          const ok = (await t._run('UPDATE form_reviews SET confirmed_at=NULL, confirmed_by=NULL, attested_at=NULL, updated_at=$1 WHERE inquiry_id=$2 AND confirmed_at IS NOT NULL', [now(), inquiryId])) === 1;
          if (ok) { await t._touchInquiry(inquiryId); await t._log(await t._inqUser(inquiryId), 'form.review.unconfirm', { id: inquiryId }); }
          return ok;
        });
      },
      async setInquiryStatus(id, status) { await q('UPDATE inquiries SET status=$1, last_at=$2 WHERE id=$3' + (status === 'viewed' ? " AND status='sent'" : ''), [status, now(), id]); },
      // 条件 UPDATE（②）先改状态：结束了的不收回复，改到了才写回复（UPDATE 锁住那一行，同时来的“结束”要等它提交）
      async addReply(inquiryId, text) {
        const ts = now();
        return o.tx(async (t) => {
          if ((await t._run("UPDATE inquiries SET status='replied', last_at=$1 WHERE id=$2 AND status<>'closed'", [ts, inquiryId])) !== 1) return false;
          await t._q('INSERT INTO replies (id, inquiry_id, text, created_at) VALUES ($1,$2,$3,$4)', [crypto.randomUUID(), inquiryId, text, ts]);
          await t._log(null, 'inquiry.reply', { id: inquiryId });
          return true;
        });
      },
      // ---- 有名字的事务方法（见 src/store.js 的同名方法） ----
      async createChallengeWithMail(c, ttlMs, mail) {
        return o.tx(async (t) => { const id = await t.createChallenge(c, ttlMs); if (mail) await t.enqueueMail(mail); else await t.enqueuePad(); return id; });
      },
      async createSessionWithMail(userId, via, mail, email) {
        return o.tx(async (t) => {
          // 邮箱此刻仍绑在这个账号上：锁住 user_emails 那一行（FOR SHARE），解除、换绑、删号要等这个事务提交，或者这里先看到它们的结果
          if (email != null) {
            const b = await t._one('SELECT user_id FROM user_emails WHERE email=$1 FOR SHARE', [email]);
            if (!b || b.user_id !== userId) return null;
          }
          const token = await t.createSession(userId, via); await t.enqueueMail(mail); return token;
        });
      },
      async submitApplication(a, mailFor) {
        return o.tx(async (t) => {
          await t._lock('contact', a.email);
          if (await t.openApplicationByEmail(a.email)) return { conflict: 'open' };
          if (await t.providerByContact(a.email)) return { conflict: 'provider' };
          const x = await t.createApplication(a), m = mailFor(x.ref);
          await t.enqueueMail({ kind: 'notice', to: a.email, subject: m.subject, body: m.body });
          return x;
        });
      },
      async issueInvoice(inv, mailFor) {
        return o.tx(async (t) => {
          const id = await t.createInvoice(inv);
          if (!id) return null;
          const c = await t.providerContact(inv.providerId);
          if (c && !c.bounced && await t.claimInvoiceReminder(id, 'issued')) {
            const m = mailFor(await t.getInvoice(id));
            await t.attachInvoiceReminder(id, 'issued', await t.enqueueMail({ kind: 'billing', to: c.email, subject: m.subject, body: m.body }));
          }
          return id;
        });
      },
      async sendInvoiceStage(invoiceId, x) {
        return o.tx(async (t) => {
          for (const s of x.missed || []) await t.claimInvoiceReminder(invoiceId, s);
          if (x.skipOnly) { await t.claimInvoiceReminder(invoiceId, x.stage); return false; }
          if (!await t.claimInvoiceReminder(invoiceId, x.stage)) return false;
          const m = x.mail();
          await t.attachInvoiceReminder(invoiceId, x.stage, await t.enqueueMail({ kind: 'billing', to: x.to, subject: m.subject, body: m.body }));
          if (x.audit) await t._log(null, x.audit[0], x.audit[1]);
          return true;
        });
      },
      async noticeTarget(providerId) {
        const p = await o.getProvider(providerId), c = p && p.active ? await o.providerContact(providerId) : null;
        return c && c.notify && !c.bounced ? { p, c } : null;
      },
      async queueProviderNotice(providerId, from, to, mailFor) {
        return o.tx(async (t) => {
          const cur = await t._one('SELECT pending_since AS p FROM provider_notices WHERE provider_id=$1 FOR UPDATE', [providerId]);
          if (!cur || cur.p !== from) return false;
          const n = await t.countInquiries(providerId, from, to), tg = await t.noticeTarget(providerId);
          if (!n || !tg) { await t.noticeQueued(providerId, from, to, null); return false; }
          const m = mailFor(n, tg.p.category, tg.c.unsubToken);
          await t.noticeQueued(providerId, from, to, await t.enqueueMail({ kind: 'pnotice', to: tg.c.email, subject: m.subject, body: m.body, headers: m.headers }));
          return true;
        });
      },
      async queueReminderMail(userId, items, stages, mailFor) {
        return o.tx(async (t) => {
          const r = await t._one('SELECT email, unsub_token FROM user_emails WHERE user_id=$1 AND remind_opt_in_at IS NOT NULL AND bounced_at IS NULL FOR SHARE', [userId]);
          if (!r) return 0;
          const target = { email: r.email, unsubToken: r.unsub_token };
          const fresh = [];
          for (const it of items) {
            if (await t.claimReminder(userId, it.rkey, it.due, it.stage, 'queued')) fresh.push(it);
            for (const s of stages) if (s > it.stage) await t.claimReminder(userId, it.rkey, it.due, s, 'skipped');
          }
          if (!fresh.length) return 0;
          const m = mailFor(fresh, target);
          await t.attachReminders(userId, fresh, await t.enqueueMail({ userId, kind: 'reminder', to: target.email, subject: m.subject, body: m.body, headers: m.headers }));
          return fresh.length;
        });
      },
      async recordExamResult(userId, x) {
        return o.tx(async (t) => {
          const saved = x.resultId ? await t.updateExamResult(userId, x.resultId, x.r) : await t.addExamResult(userId, x.r, x.max);
          if (!saved || !x.apply) return { saved, version: null };
          const v = await t.saveUser(x.apply.user, 'profile.update', x.apply.detail);
          await t.markExamResultApplied(userId, saved.id);
          return { saved: await t.getExamResult(userId, saved.id), version: v };
        });
      },
      async addInquiries(userId, items, guard) {
        return o.tx(async (t) => {
          await t._lock('inquiries', userId);
          const g = guard || {}, fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
          const pids = items.map((x) => x.providerId);
          if (g.formDraftId) {
            const had = await t.formInquiryProviders(userId, g.formDraftId);
            if (g.maxFormProviders && new Set(had.concat(pids)).size > g.maxFormProviders) fail(422, 'formMax');
            for (const pid of pids) if (await t.hasOpenFormInquiry(userId, pid, g.formDraftId)) fail(409, 'formDup');
          }
          if (g.summary != null) for (const pid of pids) if (await t.hasOpenInquiry(userId, pid, g.summary)) fail(409, 'dup');
          const ids = [];
          for (const x of items) ids.push(await t.addInquiry(userId, x));
          return ids;
        });
      },
      // 已经标完成的任务改日期：users 那一行 FOR SHARE（和 saveUser 的 UPDATE 互斥），此刻仍是完成才写
      async redateDone(userId, nodeId, doneOn) {
        return o.tx(async (t) => {
          const r = await t._one('SELECT done FROM users WHERE id=$1 FOR SHARE', [userId]);
          if (!r || !jsonOr(r.done, {})[nodeId]) return false;
          await t._q('INSERT INTO done_log (user_id, node_id, done_on, due_on) VALUES ($1,$2,$3,NULL) ON CONFLICT (user_id, node_id) DO UPDATE SET done_on=excluded.done_on', [userId, nodeId, doneOn]);
          return true;
        });
      },
      // ---- 助手的租约和预留的花费（chat_leases，见 src/store.js 的同名方法） ----
      // 一条 INSERT … ON CONFLICT DO UPDATE … WHERE 已过期：几台机器同时占同一个账号，只有一条语句占到（冲突的那一行被锁住、按最新的版本再判断 WHERE）
      async claimChat(userId, holder, ttlMs) {
        const ts = clock(), exp = ts + Math.max(CHAT_LEASE_MIN_MS, ttlMs | 0);
        return (await run('INSERT INTO chat_leases (user_id, holder, reserve_micro, expires_at, created_at) VALUES ($1,$2,0,$3,$4) ON CONFLICT (user_id) DO UPDATE SET holder=excluded.holder, reserve_micro=0, expires_at=excluded.expires_at, created_at=excluded.created_at WHERE chat_leases.expires_at<=$5',
          [userId, String(holder), exp, now(), ts])) === 1;
      },
      // 全站一把 advisory lock（④，ai-admit）：判断和预留一个一个来，两台机器不会都按“还没人预留”放行。只在开始回答前拿一下（一个短事务），不影响回答本身
      async admitChat(userId, holder, dayStr, monthStart, decide, reserveMicro) {
        return o.tx(async (t) => {
          await t._lock('ai-admit', 'all');
          const ts = clock();
          const reserved = (await t._one('SELECT COALESCE(SUM(reserve_micro), 0) AS n FROM chat_leases WHERE expires_at>$1 AND NOT (user_id=$2 AND holder=$3)', [ts, userId, String(holder)])).n;
          const dec = decide(Object.assign(await t.aiSpend(dayStr, monthStart, userId), { reserved }));
          if (dec && dec.ok) await t._q('UPDATE chat_leases SET reserve_micro=$1 WHERE user_id=$2 AND holder=$3', [Math.max(0, Math.round(reserveMicro || 0)), userId, String(holder)]);
          return dec;
        });
      },
      async releaseChat(userId, holder) { return (await run('DELETE FROM chat_leases WHERE user_id=$1 AND holder=$2', [userId, String(holder)])) === 1; },
      async audit(action, detail) { await log(null, action, detail); },
      async auditRows() { return all('SELECT at, user_id AS "userId", action, detail FROM audit ORDER BY id'); },
      async auditCount() { return (await one('SELECT COUNT(*) AS n FROM audit')).n; },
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
      // 测试用（删除账号的完整性）：带 user_id 列的表（留痕 audit 除外）和某个账号在一张表里的行数
      async userTables() {
        return (await all("SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='user_id' AND NOT a.attisdropped WHERE n.nspname=$1 AND c.relkind='r' AND c.relname<>'audit' AND c.relname<>'schema_migrations' ORDER BY c.oid", [schema])).map((r) => r.name);
      },
      async countRows(table, userId) {
        if (!/^\w+$/.test(table) || !(await o.userTables()).concat(['audit']).includes(table)) throw new Error('没有这张表或没有 user_id 列：' + table);
        return (await one('SELECT COUNT(*) AS n FROM ' + quoteIdent(table) + ' WHERE user_id=$1', [userId])).n;
      },
      schemaNames() { return SCHEMA_NAMES.slice(); },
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
      // ---- 只在本文件里用（不对外）：绑在同一个连接上的语句和几个小工具 ----
      _q: q, _one: one, _all: all, _run: run, _log: log, _lock(kind, key) { if (!inTx) throw new Error('advisory lock 只能在事务里加'); return lock(kind, key); },
      _useProof: useProof, _dropRate: dropRate, _insertOutbox: insertOutbox, _insertChallenge: insertChallenge, _ledgerWrite: ledgerWrite, _touchInquiry: touchInquiry, _inqUser: inqUser, _mustUser: mustUser
    };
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
