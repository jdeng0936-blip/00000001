// 定时任务（第 0 阶段第 ②③⑦ 项；PostgreSQL 时见 src/queue.js）。数据库经 src/store.js。
// - maintain(store)：定期清理（过期的验证码、限流记录、发件箱的正文和地址等，store.purgeExpired）和按保存期限分批删除（store.applyRetention）。
//   不在网页请求里做：由 npm start 的每分钟一轮做，或者 JOBS_IN_WEB=0 时由单独的进程做（见下）。
// - jobsConfig(env)：JOBS_IN_WEB=1（默认，开发时和以前一样）网页进程自己跑定时任务（新咨询通知、展示费、发件箱重试、清理）；
//   JOBS_IN_WEB=0 网页进程一个都不跑，交给单独的进程。网页进程只在请求里排了验证码等邮件时马上发一次（不然要等下一分钟），不跑定时的那几样。
//   · SQLite（没设 DATABASE_URL）：JOBS_IN_WEB=1 时网页进程用进程里的定时器；JOBS_IN_WEB=0 时主机的 cron 每分钟跑 npm run jobs、
//     每小时跑 npm run remind（提醒邮件），这时 REMINDERS_ENABLED 要设 0（不然两边都在发提醒，写错了不启动）。
//   · PostgreSQL（设了 DATABASE_URL）：不用定时器和 cron，交给 pg-boss（src/queue.js）。JOBS_IN_WEB=1 时网页进程同时是 pg-boss 的工作者；
//     JOBS_IN_WEB=0 时网页进程不当工作者，由单独的 npm run jobs（常驻）领任务。提醒邮件也是一个队列，REMINDERS_ENABLED=1 就排，
//     和 JOBS_IN_WEB 怎么设无关。几台网页机、几个工作进程同时在跑时每一轮只跑一次（src/queue.js 开头）。
// - npm run jobs：
//   · SQLite：跑一轮“新咨询通知、展示费、清理和保存期限、发件箱”，然后退出（给 cron）。可以和网页进程、npm run remind 同时跑，不会重复发（去重和占位都在库里）。
//   · PostgreSQL：常驻的 pg-boss 工作者，收到 SIGTERM（docker stop）时做完手上的那一轮再退出。npm run jobs -- --once 照旧只跑一轮就退出（手动补跑用）。
const path = require('node:path');

async function maintain(store, o) {
  return { purge: await store.purgeExpired(), retention: await store.applyRetention(o) };
}

function jobsConfig(env) {
  env = env || {};
  if (env.JOBS_IN_WEB != null && !['', '0', '1'].includes(env.JOBS_IN_WEB)) throw new Error('JOBS_IN_WEB 须是 1 或 0');
  const inWeb = env.JOBS_IN_WEB !== '0';
  // SQLite 时提醒由 cron 跑 npm run remind；PostgreSQL 时提醒是 pg-boss 的一个队列，由工作者领，不会两边都发
  if (!inWeb && env.REMINDERS_ENABLED === '1' && !env.DATABASE_URL) throw new Error('JOBS_IN_WEB=0 时提醒邮件由 cron 跑 npm run remind，REMINDERS_ENABLED 要设 0 或不设');
  return { inWeb };
}

// 保存期限删了的行数，写日志用（只有数量）
const retentionText = (r) => Object.keys(r).filter((k) => r[k]).map((k) => k + ' ' + r[k]).join('，');

// pg-boss 的五个任务（src/queue.js 的 tasks）。o：{ store, sender, scheduler, billing, notifier, rem, clock, outboxBudgetMs, mail, signal }。
// mail：mailConfig 的结果（同时发几封、每秒最多几封；不给就一封一封、不限速）；signal：停机时 abort，正在发的那一轮不再占新的、占下还没发的放回去。
// 每个返回一轮的结果（只用到里面的数字）。出错就抛出去，由 pg-boss 按退避重试。
// 发件箱一轮最多发 BUDGET.outbox 秒（outboxBudgetMs 测试用）：没发完时结果里有 more，src/queue.js 马上再排一轮。
function taskSet(o) {
  const { deliverOutbox } = require('./mailer');
  const { BUDGET } = require('./queue');
  const outboxBudgetMs = o.outboxBudgetMs || BUDGET.outbox * 1000;
  const { prepareFor } = require('./billing');
  const { jstHour } = require('./scheduler');
  const clock = o.clock || (() => Date.now());
  // 今天、明天到期的提醒过了日本时间半夜就不发了（scheduler.prepare）。一轮没发完时按这一轮实际的快慢算一下：半夜之前发不完就写一行 mail.behind，
  // 当天还来得及调（docs/ops.md 12.10）。等到半夜才知道的是 mail.late（src/mailer.js）
  const behind = async (r, ms) => {
    const n = await o.store.mailDueBacklog(), leftSec = (24 * 3600 * 1000 - (clock() + 9 * 3600 * 1000) % (24 * 3600 * 1000)) / 1000;
    const perSec = r.sent * 1000 / Math.max(1, ms);
    if (n > perSec * leftSec) (o.log || ((l) => console.log(JSON.stringify(l))))({ t: new Date().toISOString(), msg: 'mail.behind', n, perSec: Math.round(perSec * 10) / 10, canSend: Math.floor(perSec * leftSec) });
  };
  return {
    notify: () => o.notifier.runOnce(),
    billing: () => o.billing.runOnce(),
    maintain: () => maintain(o.store),
    outbox: async () => {
      const t0 = clock();
      const r = await deliverOutbox(o.store, o.sender, { budgetMs: outboxBudgetMs, concurrency: (o.mail || {}).concurrency, ratePerSec: (o.mail || {}).ratePerSec, signal: o.signal, log: o.log, prepare: prepareFor({ scheduler: o.scheduler, billing: o.billing, notifier: o.notifier }) });
      if (r.more && !o.sender.dev) await behind(r, clock() - t0);
      return r;
    },
    // 提醒：cron 已经是日本时间 REMINDER_HOUR 点以后；任务排着等到过了半夜（重试、积压）时，和 SQLite 的定时器一样，没到点不跑
    remind: async () => (jstHour(clock()) < o.rem.hour ? { users: 0, mails: 0, items: 0, errors: 0, early: 1 } : o.scheduler.runOnce())
  };
}

module.exports = { maintain, jobsConfig, retentionText, taskSet };

if (require.main === module) {
  const { createStore } = require('./store');
  const { createSender, mailConfig, deliverOutbox, scrub } = require('./mailer');
  const { reminderConfig } = require('./server');
  const { createScheduler } = require('./scheduler');
  const { createBilling, billingConfig, prepareFor } = require('./billing');
  const { createNotifier, notifyConfig } = require('./notifier');
  const once = process.argv.slice(2).includes('--once');
  const fail = (msg, e) => { console.error(msg + scrub(e).slice(0, 200)); process.exit(1); };
  let sender, mc, rem, bc, nc, store, qcfg;
  try {
    sender = createSender(process.env); mc = mailConfig(process.env, sender); rem = reminderConfig(process.env, sender); bc = billingConfig(process.env, sender); nc = notifyConfig(process.env); jobsConfig(process.env);
    if (process.env.DATABASE_URL && !once) qcfg = require('./queue').queueConfig(process.env);
  } catch (e) { fail('定时任务没有配置好：', e); }
  try { store = createStore(process.env.DB_FILE || path.join(__dirname, '..', 'zairyu.db')); } catch (e) { fail('定时任务：数据库打不开：', e); }
  const billing = createBilling({ store, config: bc, appUrl: rem.appUrl });
  const notifier = createNotifier({ store, config: nc, appUrl: rem.appUrl });
  const scheduler = createScheduler({ store, appUrl: rem.appUrl });
  (async () => {
    // PostgreSQL 在第一次用的时候才连：连不上时在这里说清楚原因后退出
    try { await store.ready(); } catch (e) { fail('定时任务：数据库打不开：', e); }
    if (qcfg) {
      // PostgreSQL：常驻的 pg-boss 工作者
      let runner;
      const mailStop = new AbortController();
      try {
        await billing.migrate();
        runner = await require('./queue').startJobRunner({ cfg: qcfg, rem, tasks: taskSet({ store, sender, scheduler, billing, notifier, rem, mail: mc, signal: mailStop.signal }), instanceName: 'zairyu-navi-jobs', attempts: 5 });
      } catch (e) { fail('定时任务：任务队列起不来：', e); }
      console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'jobs.worker', queues: runner.queues }));
      // 不管 pg-boss 的定时器是不是 unref 的，进程都一直在，直到收到信号
      const keep = setInterval(() => {}, 1 << 30);
      let stopping = false;
      const stop = (sig) => {
        if (stopping) { console.error('又收到 ' + sig + '，不等了'); process.exit(1); }
        stopping = true;
        console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'jobs.shutdown', signal: sig }));
        clearInterval(keep); mailStop.abort();
        runner.stop({ timeoutMs: +process.env.SHUTDOWN_TIMEOUT_MS || 25000 }).then(() => store.close()).then(() => process.exit(0), (e) => fail('定时任务：停的时候出错：', e));
      };
      process.on('SIGTERM', () => stop('SIGTERM'));
      process.on('SIGINT', () => stop('SIGINT'));
      return;
    }
    let b, n, mt;
    try { await billing.migrate(); b = await billing.runOnce(); n = await notifier.runOnce(); mt = await maintain(store); } catch (e) { fail('定时任务：这一轮出错：', e); }
    // cron 每分钟起一个：真实发信时一轮最多发 55 秒，没发完的留给下一分钟的那个，高峰日不会攒下几十个进程一起发
    let d;
    try { d = await deliverOutbox(store, sender, Object.assign({ prepare: prepareFor({ billing, notifier, scheduler }) }, mc, !sender.dev && store.backend !== 'pg' ? { budgetMs: 55000 } : {})); } catch (e) { console.error('定时任务：发送时出错：' + scrub(e).slice(0, 200)); process.exit(1); }
    // 日志只有数量
    console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'jobs', billing: { issued: b.issued, reminders: b.reminders, hidden: b.hidden }, notify: n.mails, outbox: { sent: d.sent, failed: d.failed, dropped: d.dropped }, retention: mt.retention }));
    await store.close(); process.exit(0);
  })();
}
