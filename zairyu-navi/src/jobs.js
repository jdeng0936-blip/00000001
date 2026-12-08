// 定时任务（第 0 阶段第 ②③⑦ 项）。零依赖。
// - maintain(store)：定期清理（过期的验证码、限流记录、发件箱的正文和地址等，store.purgeExpired）和按保存期限分批删除（store.applyRetention）。
//   不在网页请求里做：由 npm start 的每分钟一轮做，或者 JOBS_IN_WEB=0 时由 cron 跑 npm run jobs 做。
// - jobsConfig(env)：JOBS_IN_WEB=1（默认，开发时和以前一样）网页进程自己跑每分钟一轮（新咨询通知、展示费、发件箱重试、清理）；
//   JOBS_IN_WEB=0 网页进程一个都不跑，交给单独的进程：cron 每分钟跑 npm run jobs，每小时跑 npm run remind（提醒邮件）。
//   网页进程只在请求里排了验证码等邮件时马上发一次（不然要等下一分钟），不跑定时的那几样。
// - npm run jobs：跑一轮“新咨询通知、展示费、清理和保存期限、发件箱”，然后退出。可以和网页进程、npm run remind 同时跑，不会重复发（去重和占位都在库里）。
const path = require('node:path');

async function maintain(store, o) {
  return { purge: await store.purgeExpired(), retention: await store.applyRetention(o) };
}

function jobsConfig(env) {
  env = env || {};
  if (env.JOBS_IN_WEB != null && !['', '0', '1'].includes(env.JOBS_IN_WEB)) throw new Error('JOBS_IN_WEB 须是 1 或 0');
  const inWeb = env.JOBS_IN_WEB !== '0';
  if (!inWeb && env.REMINDERS_ENABLED === '1') throw new Error('JOBS_IN_WEB=0 时提醒邮件由 cron 跑 npm run remind，REMINDERS_ENABLED 要设 0 或不设');
  return { inWeb };
}

// 保存期限删了的行数，写日志用（只有数量）
const retentionText = (r) => Object.keys(r).filter((k) => r[k]).map((k) => k + ' ' + r[k]).join('，');

module.exports = { maintain, jobsConfig, retentionText };

if (require.main === module) {
  const { createStore } = require('./store');
  const { createSender, deliverOutbox, scrub } = require('./mailer');
  const { reminderConfig } = require('./server');
  const { createScheduler } = require('./scheduler');
  const { createBilling, billingConfig, prepareFor } = require('./billing');
  const { createNotifier, notifyConfig } = require('./notifier');
  const fail = (msg, e) => { console.error(msg + String(e && e.message ? e.message : e).slice(0, 200)); process.exit(1); };
  let sender, rem, bc, nc, store;
  try { sender = createSender(process.env); rem = reminderConfig(process.env, sender); bc = billingConfig(process.env, sender); nc = notifyConfig(process.env); jobsConfig(process.env); } catch (e) { fail('定时任务没有配置好：', e); }
  try { store = createStore(process.env.DB_FILE || path.join(__dirname, '..', 'zairyu.db')); } catch (e) { fail('定时任务：数据库打不开：', e); }
  const billing = createBilling({ store, config: bc, appUrl: rem.appUrl });
  const notifier = createNotifier({ store, config: nc, appUrl: rem.appUrl });
  const scheduler = createScheduler({ store, appUrl: rem.appUrl });
  (async () => {
    let b, n, mt;
    try { await billing.migrate(); b = await billing.runOnce(); n = await notifier.runOnce(); mt = await maintain(store); } catch (e) { fail('定时任务：这一轮出错：', e); }
    let d;
    try { d = await deliverOutbox(store, sender, { prepare: prepareFor({ billing, notifier, scheduler }) }); } catch (e) { console.error('定时任务：发送时出错：' + scrub(e).slice(0, 200)); process.exit(1); }
    // 日志只有数量
    console.log(JSON.stringify({ t: new Date().toISOString(), msg: 'jobs', billing: { issued: b.issued, reminders: b.reminders, hidden: b.hidden }, notify: n.mails, outbox: { sent: d.sent, failed: d.failed, dropped: d.dropped }, retention: mt.retention }));
    await store.close(); process.exit(0);
  })();
}
