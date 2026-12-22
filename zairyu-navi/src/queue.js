// PostgreSQL 时的定时任务：交给 pg-boss（负责人 2026-12-08 决定引入，版本固定在 package.json；docs/tech-stack-options.md 第四节 1a 第 ⑤ 项、“四之三”E2）。
// SQLite（单机部署、开发、npm test）不用这个文件：网页进程照旧用进程里的定时器，或 cron 跑 npm run jobs、npm run remind（src/jobs.js）。
//
// ==== 做什么 ====
// - 五个队列，各有一个 pg-boss 的定时（cron），由 pg-boss 在库里排成“任务”，几个进程里的工作者去领：
//     zn-notify   每分钟    新咨询通知（notifier.runOnce）
//     zn-billing  每小时    展示费：开账单、付款提醒、过了宽限期不再展示（billing.runOnce）
//     zn-maintain 每分钟    清理过期的验证码、限流记录、发件箱的正文和地址等，按保存期限分批删除（jobs.maintain）
//     zn-outbox   每分钟    发件箱：发到时间的邮件、失败的重试（mailer.deliverOutbox）；上面几样排了邮件时另外马上排一次。
//                         一轮最多发 BUDGET.outbox 秒，没发完（结果里有 more）就马上再排一轮：积压几万封时也是一轮一轮地做完，
//                         每轮都有 job.done，不会被当成卡住，也不会跑过 EXPIRE 被 pg-boss 算成超时。对方限流、还要停很久时（paused）这一轮就结束，等下一分钟
//     zn-remind   按 REMINDER_INTERVAL_MIN 换算的 cron，日本时间 REMINDER_HOUR 点到 23 点（scheduler.runOnce；REMINDERS_ENABLED=1 才有）
// - N 台网页机（JOBS_IN_WEB=1 时也当工作者）加 M 个单独的工作进程（npm run jobs）同时在跑时，每一次只跑一次：
//   ① 定时由 pg-boss 在库里抢一个“这一分钟由谁排”的租约，只排一个任务（同一分钟、同一个定时只有一个）；
//   ② 任务由工作者用 FOR UPDATE SKIP LOCKED 领，一个任务只有一个工作者拿到；
//   ③ 队列的策略：zn-outbox 是 stately（最多一个在跑、一个在排），其余是 exclusive（同一时间最多一个在排或在跑：上一轮还没做完时，
//      这一分钟的就不排了，不会越积越多，也不会两轮叠在一起跑）。
//   就算某一轮跑了两次也不会重复发：去重和占位本来就在库里（src/store-pg.js 开头的编号、src/store/pg/ 各块开头的清单），这里的“只跑一次”是为了省事、不是靠它保证正确。
// - 失败：重试 RETRY.limit 次，间隔按指数退避（RETRY.delay 秒起，最多 RETRY.max 秒）。工作者进程崩了，任务在 expireInSeconds 之后算超时，再交给别人。
// - 日志：每一轮只写数量（runOnce 等返回的对象里的数字），出错只写去掉邮箱、去掉数据库密码的错误说明，不写账号编号、邮箱和内容。
//   另外三种只有队列名和毫秒数的行，给“工作者还活着但卡住了”的告警用（docs/ops.md 11.3、12.7；AWS 上按 worker 的日志数）：
//     job.done        每做完一轮写一行（有没有数量都写）。zn-notify、zn-outbox、zn-maintain 10 分钟没有一行就告警
//     job.slow        一轮跑了 SLOW 秒还没完（只写一次，不打断它；到了 EXPIRE 由 pg-boss 算超时、交给别人）
//     eventloop.stall 事件循环被堵住了 LOOP.stallMs 以上（堵住期间什么都写不出来，放开以后补一行；一直堵着时靠 job.done 没有了来发现）
//   交给 pg-boss 记在库里的结果（output）也只有数量；出错时记的是同样处理过的说明，不带调用栈。
// - 任务的数据（payload）一律是空对象 {}：不带账号编号、邮箱、内容。所以删号、保存期限都不用管 pg-boss 的表（test/pg-jobs.test.js 核对）。
//   pg-boss 自己按 KEEP 删掉旧任务：做完的 3 天后删，排着一直没人领的 1 天后删。
//
// ==== 库里放在哪 ====
// pg-boss 用自己的 schema（PGBOSS_SCHEMA，默认 pgboss；和应用的表分开），由 pg-boss 自己的迁移建表、升级（带 advisory lock，几个进程同时启动也只做一次）。
// 这个 schema 要归应用的数据库账号（pg-boss 维护时要建按天的分区表、重建索引），所以 pg-boss 的迁移和 PG_MIGRATE 分开：
// PG_MIGRATE=0（应用的表由部署时的 npm run db:migrate 用迁移账号建）时 pg-boss 照样在启动时迁移自己的 schema；
// PGBOSS_MIGRATE=0 时连这个也不做（要先跑 npm run db:migrate，它也建 pg-boss 的表），docs/ops.md“PostgreSQL”。
// 连接：自己的一个小连接池（PGBOSS_POOL_MAX，默认 3），连接字符串和 TLS 设置跟 DATABASE_URL 一样（sslmode=verify-full、sslrootcert）。
// 每个进程占的连接最多是 PG_POOL_MAX + PGBOSS_POOL_MAX（docs/ops.md“PostgreSQL”有按 max_connections 算的表）。
// 测试（PG_TEST_SCHEMAS=1）没有指定 PGBOSS_SCHEMA 时，每个进程用一个新的 zt_ 开头的 schema，停的时候删掉。
const crypto = require('node:crypto');
const { scrub } = require('./mailer');
const { redactText, secretsOf, assertTls } = require('./store-pg');

// 队列名（库里的名字，改了就是新队列：旧的定时要 unschedule）
const Q = { notify: 'zn-notify', billing: 'zn-billing', maintain: 'zn-maintain', outbox: 'zn-outbox', remind: 'zn-remind' };
// 重试：次数、第一次的间隔（秒）、最长间隔（秒）
const RETRY = { limit: 3, delay: 30, max: 600 };
// 做完的任务留几秒、排着没人领的留几秒（pg-boss 到时自己删）
const KEEP = { done: 3 * 24 * 3600, queued: 24 * 3600 };
// 一轮最多跑多久（秒）：超过算这个工作者丢了，交给别人重做
const EXPIRE = { notify: 300, billing: 1800, maintain: 900, outbox: 600, remind: 1800 };
// 一轮跑了多久还没完就写一行 job.slow（秒）。平时每分钟的几样几秒就做完，这里取“已经误了一两轮”的长度，都比 EXPIRE 短。
// outbox 的一轮最长是 BUDGET.outbox 加手上几封（同时发的，MAIL_CONCURRENCY）里最慢的一封（MAIL_TIMEOUT_MS，默认 15 秒），所以 180 秒还没完就是有一封卡住了
const SLOW = { notify: 120, billing: 600, maintain: 300, outbox: 180, remind: 600 };
// 发件箱一轮最多发多久（秒）：到了就停下，剩下的马上再排一轮（mailer.deliverOutbox 的 budgetMs）。
// 轮与轮之间只隔一次领任务（pollingIntervalSeconds，2 秒），发信速度几乎不受影响
const BUDGET = { outbox: 120 };
// 事件循环的看门狗：每 tickMs 看一次，比预定的晚了 stallMs 以上就写一行 eventloop.stall
const LOOP = { tickMs: 1000, stallMs: 5000 };

const intEnv = (env, name, def, min, max) => {
  const v = env[name];
  if (v == null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(name + ' 须是 ' + min + ' 到 ' + max + ' 的整数');
  return n;
};
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

// 队列的设置（写错了不启动）
function queueConfig(env) {
  env = env || process.env;
  const testSchemas = env.PG_TEST_SCHEMAS === '1' && !env.PGBOSS_SCHEMA;
  const schema = env.PGBOSS_SCHEMA || 'pgboss';
  if (!IDENT.test(schema)) throw new Error('PGBOSS_SCHEMA 只能是小写字母、数字和下划线');
  if (env.PG_SCHEMA && env.PG_SCHEMA === schema) throw new Error('PGBOSS_SCHEMA 不能和 PG_SCHEMA 一样（pg-boss 的表要单独放）');
  if (env.PGBOSS_MIGRATE != null && !['', '0', '1'].includes(env.PGBOSS_MIGRATE)) throw new Error('PGBOSS_MIGRATE 须是 1 或 0');
  return {
    schema: testSchemas ? 'zt_' + crypto.randomBytes(8).toString('hex') : schema,
    dropOnStop: testSchemas,
    poolMax: intEnv(env, 'PGBOSS_POOL_MAX', 3, 1, 50),
    migrate: env.PGBOSS_MIGRATE !== '0' || testSchemas
  };
}

// 提醒的 cron（日本时间）：每隔 intervalMin 分钟、hour 点到 23 点。cron 只能写整除的间隔：
// 不到 60 分钟的取不大于它、能整除 60 的分钟数；60 分钟以上的按整小时（1440 是每天 hour 点一次）。只会比设的更勤，
// 提醒本来按“每档只发一次”去重（reminder_sends），多看几次不会多发。hour 点整那一次就是 SQLite 定时器“到点补跑”的那一次。
function remindCron(rem) {
  const n = rem.intervalMin, h = rem.hour;
  const hours = h === 23 ? '23' : h + '-23';
  if (n < 60) { let step = n; while (60 % step) step--; return (step === 1 ? '*' : '*/' + step) + ' ' + hours + ' * * *'; }
  const k = Math.min(24, Math.floor(n / 60)), list = [];
  for (let x = h; x <= 23; x += k) list.push(x);
  return '0 ' + list.join(',') + ' * * *';
}

// 要排的定时：[{ task, queue, cron, tz }]。rem 是 reminderConfig 的结果；提醒没开时不排（启动时把旧的定时撤掉）
function jobPlan(rem) {
  const plan = [
    { task: 'notify', queue: Q.notify, cron: '* * * * *', tz: 'UTC' },
    { task: 'billing', queue: Q.billing, cron: '7 * * * *', tz: 'UTC' },
    { task: 'maintain', queue: Q.maintain, cron: '* * * * *', tz: 'UTC' },
    { task: 'outbox', queue: Q.outbox, cron: '* * * * *', tz: 'UTC' }
  ];
  if (rem && rem.enabled) plan.push({ task: 'remind', queue: Q.remind, cron: remindCron(rem), tz: 'Asia/Tokyo' });
  return plan;
}

// 一轮的结果里只留数字（日志和 pg-boss 记的结果都用它：保证不会带出邮箱、编号、内容）
function countsOf(r) {
  const out = {};
  if (!r || typeof r !== 'object') return out;
  for (const [k, v] of Object.entries(r)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (v && typeof v === 'object' && !Array.isArray(v)) { const c = countsOf(v); if (Object.keys(c).length) out[k] = c; }
  }
  return out;
}
const anyCount = (c) => Object.values(c).some((v) => (typeof v === 'number' ? v > 0 : anyCount(v)));

// 启动工作者。o：
//   url（DATABASE_URL）、env、cfg（queueConfig 的结果，不给就按 env 算）、rem（reminderConfig 的结果）
//   tasks：{ notify, billing, maintain, outbox, remind }，每个是返回一轮结果（数量）的 async 函数
//   log(line 对象)、logError(文字)：默认写到标准输出、标准错误
//   测试用：plan（换掉 jobPlan）、retry（换掉 RETRY）、bossOptions（加给 PgBoss 的设置，例如 cron 检查的间隔）、pollingIntervalSeconds、
//   slowSeconds（按任务换掉 SLOW，例如 { maintain: 0.3 }）、loop（看门狗的 { tickMs, stallMs }）
// 返回 { boss, schema, queues, stop({ timeoutMs }) }。启动失败（连不上库、PGBOSS_MIGRATE=0 但没建表）时 reject，说明里不带密码。
async function startJobRunner(o) {
  const env = o.env || process.env;
  const url = o.url || env.DATABASE_URL;
  if (!url) throw new Error('没有设 DATABASE_URL（pg-boss 只用于 PostgreSQL）');
  assertTls(url, env); // 和 store 一样：连的不是本机时必须 sslmode=verify-full（src/store-pg.js 的 tlsProblem）
  const cfg = o.cfg || queueConfig(env);
  const secrets = secretsOf(url);
  const clean = (e) => scrub(redactText(String(e && e.message ? e.message : e), secrets)).slice(0, 200) + ownerHint(e);
  const log = o.log || ((x) => console.log(JSON.stringify(x)));
  const logError = o.logError || ((s) => console.error(s));
  const retry = Object.assign({}, RETRY, o.retry || {});
  const plan = o.plan || jobPlan(o.rem);
  const tasks = o.tasks || {};
  for (const p of plan) if (typeof tasks[p.task] !== 'function') throw new Error('没有给任务 ' + p.task + ' 的函数');

  const { PgBoss } = require('pg-boss');
  // schema 已经在了（两个账号时由管理员先建好、归 app，docs/ops.md 11.1）就不让 pg-boss 再 CREATE SCHEMA IF NOT EXISTS：
  // 那一句不管在不在都要“在库上建 schema”的权限，app 账号没有，会 permission denied for database
  let exists = true;
  if (cfg.migrate) { try { exists = await schemaExists(url, cfg.schema); } catch (e) { throw new Error(clean(e)); } }
  const boss = new PgBoss(Object.assign({
    connectionString: url,
    schema: cfg.schema,
    max: cfg.poolMax,
    application_name: 'zairyu-navi-jobs',
    connectionTimeoutMillis: 10000,
    migrate: cfg.migrate,
    createSchema: cfg.migrate && !exists,
    openTelemetry: { enabled: false },
    instanceName: o.instanceName || 'zairyu-navi'
  }, o.bossOptions || {}));
  // pg-boss 自己的错误（连接断了、维护时出错）和警告：只写去掉密码和邮箱的说明，进程不退出（pg-boss 会自己重连）
  boss.on('error', (e) => logError('任务队列出错：' + clean(e)));
  boss.on('warning', (w) => logError('任务队列提醒：' + clean(w && w.message ? w.message : w)));
  try { await boss.start({ attempts: o.attempts || 1 }); } catch (e) {
    try { await boss.stop({ graceful: false, close: true }); } catch (e2) { /* 没起来 */ }
    throw new Error(clean(e));
  }

  const queueOpts = (task) => ({
    policy: task === 'outbox' ? 'stately' : 'exclusive',
    retryLimit: retry.limit, retryDelay: retry.delay, retryBackoff: true, retryDelayMax: retry.max,
    expireInSeconds: EXPIRE[task] || 600, deleteAfterSeconds: KEEP.done, retentionSeconds: KEEP.queued
  });
  // 队列、定时：每个进程启动时都写一遍（同样的设置写多次没关系），所以所有进程的环境变量要一样（docs/ops.md）
  const all = Object.keys(Q);
  for (const task of all) {
    const name = Q[task], qo = queueOpts(task);
    await boss.createQueue(name, qo);
    const { policy, ...rest } = qo; // 策略建好以后不能改
    await boss.updateQueue(name, rest);
  }
  const inPlan = new Set(plan.map((p) => p.queue));
  for (const task of all) if (!inPlan.has(Q[task])) await boss.unschedule(Q[task]);
  for (const p of plan) await boss.schedule(p.queue, p.cron, {}, Object.assign({ tz: p.tz || 'UTC', missed: 'once' }, p.precision ? { precision: p.precision } : {}));

  const kickOutbox = () => boss.send(Q.outbox, {}).catch((e) => logError('任务队列：排发件箱时出错：' + clean(e)));
  const slow = Object.assign({}, SLOW, o.slowSeconds || {});
  for (const p of plan) {
    const run = runJob({ queue: p.queue, fn: tasks[p.task], slowMs: (slow[p.task] || 600) * 1000, log, logError, clean });
    // 每次领一个任务（batchSize 默认 1）
    await boss.work(p.queue, { pollingIntervalSeconds: o.pollingIntervalSeconds || 2 }, async ([job]) => {
      const c = await run(job);
      // 排了邮件的：马上排一次发件箱（zn-outbox 是 stately：已经有一个在排就不再排）。发件箱这一轮到了 BUDGET 没发完的，也马上再排一轮
      const again = p.task === 'outbox' ? (c.more || 0) > 0 : (c.mails || 0) > 0 || (c.issued || 0) + (c.reminders || 0) + (c.hidden || 0) > 0;
      if (again) await kickOutbox();
      return c;
    });
  }
  const watchdog = startLoopWatchdog(Object.assign({ log }, o.loop || {}));

  let stopped = null;
  async function stop(so) {
    if (stopped) return stopped;
    watchdog.stop();
    stopped = (async () => {
      try { await boss.stop({ graceful: true, close: true, timeout: (so && so.timeoutMs) || 20000 }); } catch (e) { logError('任务队列：停的时候出错：' + clean(e)); }
      if (cfg.dropOnStop && /^zt_[a-f0-9]+$/.test(cfg.schema)) {
        const pg = require('pg');
        const c = new pg.Client({ connectionString: url });
        try { await c.connect(); await c.query('DROP SCHEMA IF EXISTS "' + cfg.schema + '" CASCADE'); } catch (e) { /* 库已经不在了 */ } finally { try { await c.end(); } catch (e) { /* 已经关了 */ } }
      }
    })();
    return stopped;
  }
  return { boss, schema: cfg.schema, queues: plan.map((p) => p.queue), stop };
}

// 跑一轮（pg-boss 的处理函数里调）：o 是 { queue, fn, slowMs, log, logError, clean }。返回只有数字的结果（countsOf）。
// 做完写 job.done（只有队列名和毫秒数；有数量时照旧另写一行 job）；失败写 job.failed 并抛出去，由 pg-boss 按退避重试。
// 跑了 slowMs 还没完时写一行 job.slow（不打断它）。
function runJob(o) {
  const clean = o.clean || ((e) => String(e && e.message ? e.message : e));
  const now = () => new Date().toISOString();
  return async (job) => {
    const t0 = Date.now();
    const timer = setTimeout(() => o.log({ t: now(), msg: 'job.slow', queue: o.queue, ms: Date.now() - t0 }), o.slowMs);
    timer.unref();
    let r;
    try { r = await o.fn(job); } catch (e) {
      const why = clean(e);
      o.logError(JSON.stringify({ t: now(), msg: 'job.failed', queue: o.queue, retry: job && job.retryCount, error: why }));
      // 交给 pg-boss 记下并按退避重试：说明已经去掉邮箱和密码，不带调用栈
      const err = new Error(why); err.stack = 'Error: ' + why;
      throw err;
    } finally { clearTimeout(timer); }
    const c = countsOf(r), ms = Date.now() - t0;
    if (anyCount(c)) o.log(Object.assign({ t: now(), msg: 'job', queue: o.queue, ms }, c));
    o.log({ t: now(), msg: 'job.done', queue: o.queue, ms });
    return c;
  };
}

// 事件循环的看门狗：每 tickMs 一次，比预定的晚了 stallMs 以上（同步的代码、超大的 JSON 一类把进程堵住了）就写一行 eventloop.stall。
// 定时器是 unref 的，不让进程多活。返回 { stop }。
function startLoopWatchdog(o) {
  const tickMs = o.tickMs || LOOP.tickMs, stallMs = o.stallMs || LOOP.stallMs;
  const clock = o.clock || (() => performance.now());
  let last = clock();
  const timer = setInterval(() => {
    const t = clock(), late = Math.round(t - last - tickMs);
    last = t;
    if (late >= stallMs) o.log({ t: new Date().toISOString(), msg: 'eventloop.stall', ms: late });
  }, tickMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

// 没有 pgboss schema 的权限时（42501，例如 schema 被迁移账号建了、归它）补一句该怎么办
function ownerHint(e) {
  const m = typeof e === 'string' ? e : String((e && e.message) || '');
  return (e && e.code === '42501') || /permission denied for schema/.test(m) ? '（pg-boss 的 schema 要归应用的数据库账号：CREATE SCHEMA … AUTHORIZATION app，见 docs/ops.md 11.1）' : '';
}

// 这个 schema 在不在
async function schemaExists(url, schema) {
  const pg = require('pg');
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10000, application_name: 'zairyu-navi-jobs' });
  c.on('error', () => { /* 查完就关 */ });
  await c.connect();
  try { return (await c.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount > 0; } finally { await c.end().catch(() => {}); }
}

// 只建（或升级）pg-boss 的表，不排定时、不领任务（npm run db:migrate 用）。返回 pg-boss 的 schema 版本号
async function migrateQueue(url, cfg, env) {
  assertTls(url, env);
  const { PgBoss } = require('pg-boss');
  const boss = new PgBoss({ connectionString: url, schema: cfg.schema, max: 1, migrate: true, createSchema: !await schemaExists(url, cfg.schema), supervise: false, schedule: false, registerInstance: false, openTelemetry: { enabled: false }, application_name: 'zairyu-navi-migrate' });
  boss.on('error', () => { /* 出错时 start 本身会 reject */ });
  await boss.start();
  try { return await boss.schemaVersion(); } finally { await boss.stop({ graceful: false, close: true }); }
}

module.exports = { Q, RETRY, KEEP, EXPIRE, SLOW, BUDGET, LOOP, queueConfig, remindCron, jobPlan, countsOf, runJob, startLoopWatchdog, startJobRunner, migrateQueue };
