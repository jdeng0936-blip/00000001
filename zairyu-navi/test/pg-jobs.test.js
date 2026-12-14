// PostgreSQL 时的定时任务（pg-boss，src/queue.js）：几个工作者同时在跑时每一轮只跑一次、失败按退避重试、任务里不带个人信息、
// 常驻的 npm run jobs 和网页进程的 JOBS_IN_WEB。前半是不连库的检查（两种存储都跑），后半要 PostgreSQL（没有时跳过并说明原因，见 test/pg-helper.js）。
// SQLite 的定时器和 cron 不变（test/phase0.test.js、test/reminders.test.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createStore } = require('../src/store');
const { Q, RETRY, queueConfig, remindCron, jobPlan, countsOf, startJobRunner } = require('../src/queue');
const { jobsConfig, taskSet } = require('../src/jobs');
const { createScheduler } = require('../src/scheduler');
const { createBilling, billingConfig } = require('../src/billing');
const { createNotifier, notifyConfig } = require('../src/notifier');
const { pgTarget, stopPg, newSchema, dropSchema, withClient } = require('./pg-helper');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
test.after(() => stopPg());
async function pgOr(t) { const pg = await pgTarget(); if (!pg.url) { t.skip(pg.why); return null; } return pg.url; }
// 等到 cond() 为真（最多 ms 毫秒）
async function until(cond, ms, what) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return; await sleep(100); } assert.fail('等不到：' + what); }

// ==== 不连库的部分 ====
test('提醒的 cron：日本时间 REMINDER_HOUR 点到 23 点，间隔按能写成 cron 的取（只会更勤）', () => {
  assert.equal(remindCron({ intervalMin: 60, hour: 9 }), '0 9,10,11,12,13,14,15,16,17,18,19,20,21,22,23 * * *');
  assert.equal(remindCron({ intervalMin: 1440, hour: 9 }), '0 9 * * *');
  assert.equal(remindCron({ intervalMin: 180, hour: 8 }), '0 8,11,14,17,20,23 * * *');
  assert.equal(remindCron({ intervalMin: 90, hour: 20 }), '0 20,21,22,23 * * *');
  assert.equal(remindCron({ intervalMin: 15, hour: 9 }), '*/15 9-23 * * *');
  assert.equal(remindCron({ intervalMin: 45, hour: 0 }), '*/30 0-23 * * *'); // 45 写不成 cron：取 30
  assert.equal(remindCron({ intervalMin: 7, hour: 23 }), '*/6 23 * * *');
  assert.equal(remindCron({ intervalMin: 1, hour: 9 }), '* 9-23 * * *');
  const plan = jobPlan({ enabled: true, intervalMin: 60, hour: 9 });
  assert.deepEqual(plan.map((p) => p.queue), [Q.notify, Q.billing, Q.maintain, Q.outbox, Q.remind]);
  assert.equal(plan.find((p) => p.task === 'remind').tz, 'Asia/Tokyo');
  assert.deepEqual(jobPlan({ enabled: false, intervalMin: 60, hour: 9 }).map((p) => p.task), ['notify', 'billing', 'maintain', 'outbox']);
});

test('JOBS_IN_WEB：SQLite 时 0 加 REMINDERS_ENABLED=1 不启动；PostgreSQL 时提醒是队列，可以这样设', () => {
  assert.throws(() => jobsConfig({ JOBS_IN_WEB: '0', REMINDERS_ENABLED: '1' }), /REMINDERS_ENABLED 要设 0/);
  assert.deepEqual(jobsConfig({ JOBS_IN_WEB: '0', REMINDERS_ENABLED: '1', DATABASE_URL: 'postgres://h/db' }), { inWeb: false });
  assert.deepEqual(jobsConfig({ DATABASE_URL: 'postgres://h/db' }), { inWeb: true });
});

test('队列的设置：schema、连接池大小写错了不启动；测试时每个进程一个 zt_ schema', () => {
  assert.deepEqual(queueConfig({}), { schema: 'pgboss', dropOnStop: false, poolMax: 3, migrate: true });
  // pg-boss 的 schema 归应用账号，PG_MIGRATE=0 时也自己迁移；PGBOSS_MIGRATE=0 才不迁移
  assert.equal(queueConfig({ PG_MIGRATE: '0' }).migrate, true);
  assert.equal(queueConfig({ PGBOSS_MIGRATE: '0' }).migrate, false);
  assert.throws(() => queueConfig({ PGBOSS_MIGRATE: 'no' }), /PGBOSS_MIGRATE 须是 1 或 0/);
  assert.equal(queueConfig({ PGBOSS_SCHEMA: 'jobs', PGBOSS_POOL_MAX: '5' }).poolMax, 5);
  assert.throws(() => queueConfig({ PGBOSS_SCHEMA: 'Bad-Name' }), /PGBOSS_SCHEMA 只能是/);
  assert.throws(() => queueConfig({ PGBOSS_SCHEMA: 'app', PG_SCHEMA: 'app' }), /不能和 PG_SCHEMA 一样/);
  assert.throws(() => queueConfig({ PGBOSS_POOL_MAX: '0' }), /PGBOSS_POOL_MAX 须是 1 到 50/);
  const t = queueConfig({ PG_TEST_SCHEMAS: '1' });
  assert.match(t.schema, /^zt_[a-f0-9]+$/); assert.equal(t.dropOnStop, true);
  assert.notEqual(queueConfig({ PG_TEST_SCHEMAS: '1' }).schema, t.schema);
});

test('一轮的结果只留数字（日志和 pg-boss 记的结果里不会有邮箱、编号、内容）', () => {
  assert.deepEqual(countsOf({ sent: 2, to: 'a@example.com', ids: ['x'], retention: { audit: 3, note: 'x' }, purge: undefined, nested: { s: 'y' } }), { sent: 2, retention: { audit: 3 } });
  assert.deepEqual(countsOf(null), {});
});

test('提醒任务：日本时间没到 REMINDER_HOUR 点不跑（和 SQLite 的定时器一样；和进程的 TZ 无关）', async () => {
  let ran = 0, t = Date.parse('2026-12-07T23:30:00Z'); // 日本时间 08:30
  const ts = taskSet({ rem: { hour: 9 }, clock: () => t, scheduler: { runOnce: async () => { ran++; return { users: 1, mails: 0, items: 0, errors: 0 }; } } });
  assert.equal((await ts.remind()).early, 1); assert.equal(ran, 0);
  t = Date.parse('2026-12-08T00:00:00Z'); // 日本时间 09:00
  assert.equal((await ts.remind()).users, 1); assert.equal(ran, 1);
});

// ==== 要 PostgreSQL 的部分 ====
// 两个“机器”：两个 store（两个连接池）指向同一个应用 schema，各接一个 pg-boss 工作者，指向同一个 pg-boss schema
async function rig(url, o) {
  o = o || {};
  const clk = { t: Date.parse(o.at || '2026-11-27T03:00:00Z') };
  const clock = () => clk.t;
  const appSchema = newSchema(), bossSchema = newSchema();
  const stores = [0, 1].map(() => createStore(null, { backend: 'pg', databaseUrl: url, schema: appSchema, clock, poolMax: 4 }));
  for (const s of stores) await s.ready();
  const sent = [], logs = [], errors = [], calls = [];
  const rem = { enabled: true, intervalMin: 60, hour: 9, appUrl: 'https://navi.example.jp' };
  const runners = [];
  const r = {
    clk, clock, stores, sent, logs, errors, calls, appSchema, bossSchema, runners, rem,
    cfg: { schema: bossSchema, dropOnStop: false, poolMax: 3, migrate: true },
    tasksFor(i) {
      const store = stores[i];
      const sender = { name: 'test', dev: true, timeoutMs: 1000, async send(m) { if (o.sendMs) await sleep(o.sendMs); sent.push({ via: i, id: m.id, to: m.to }); return {}; } };
      const ts = taskSet({
        store, sender, rem, clock, outboxBudgetMs: o.outboxBudgetMs,
        scheduler: createScheduler({ store, clock, appUrl: rem.appUrl }),
        billing: createBilling({ store, clock, config: billingConfig({}), appUrl: rem.appUrl }),
        notifier: createNotifier({ store, clock, config: notifyConfig({}), appUrl: rem.appUrl })
      });
      // 记下每一次是哪台机器、哪个任务（job.id）跑的
      return Object.fromEntries(Object.entries(ts).map(([k, fn]) => [k, async (job) => { calls.push({ via: i, task: k, id: job.id }); return (o.wrap ? o.wrap(k, fn, i) : fn)(job); }]));
    },
    async start(i, so) {
      const run = await startJobRunner(Object.assign({
        url, cfg: r.cfg, rem, tasks: r.tasksFor(i), instanceName: 'test-' + i, pollingIntervalSeconds: 0.5,
        log: (x) => logs.push(x), logError: (s) => errors.push(s),
        bossOptions: { cronWorkerIntervalSeconds: 1, cronMonitorIntervalSeconds: 1, supervise: false }
      }, so || {}));
      runners.push(run); return run;
    },
    raw: (sql, args) => withClient(url, async (c) => (await c.query(sql, args)).rows),
    async close() {
      for (const run of runners) await run.stop({ timeoutMs: 5000 });
      for (const s of stores) await s.close();
      await dropSchema(url, appSchema); await dropSchema(url, bossSchema);
    }
  };
  return r;
}
// 一个 cron 每 2 秒排一次（只给测试用：pg-boss 的秒级定时）
const every2s = (task) => ({ task, queue: Q[task], cron: '*/2 * * * * *', tz: 'UTC', precision: 'second' });
// 一年才排一次的定时（测试里手动 send）
const yearly = (task) => ({ task, queue: Q[task], cron: '0 0 1 1 *', tz: 'Asia/Tokyo' });

test('[pg] 两个工作者同时在跑：定时每到一次只排一个任务、只跑一次；发件箱的每封只发一次', { timeout: 60000 }, async (t) => {
  const url = await pgOr(t); if (!url) return;
  const r = await rig(url);
  try {
    // 发件箱里先排 6 封（两台机器都能领）
    for (let i = 0; i < 6; i++) await r.stores[0].enqueueMail({ kind: 'notice', to: 'm' + i + '@example.com', subject: 's', body: 'b' });
    const plan = [every2s('notify'), every2s('outbox'), every2s('maintain')];
    const t0 = Date.now();
    await Promise.all([r.start(0, { plan }), r.start(1, { plan })]);
    await sleep(9000);
    // 停掉定时，等已经排下的都做完（不然最后一个刚排下、还没人领的任务会被算成“没跑”）
    for (const q of plan.map((p) => p.queue)) await r.runners[0].boss.unschedule(q);
    const elapsed = (Date.now() - t0) / 1000;
    await until(async () => (await r.raw('SELECT count(*)::int AS n FROM "' + r.bossSchema + '".job WHERE name LIKE \'zn-%\' AND state IN (\'created\', \'retry\', \'active\')', []))[0].n === 0, 10000, '排下的任务都做完');
    for (const task of ['notify', 'outbox', 'maintain']) {
      const mine = r.calls.filter((c) => c.task === task);
      const jobs = await r.raw('SELECT id::text, state FROM "' + r.bossSchema + '".job WHERE name=$1', [Q[task]]);
      assert.ok(mine.length >= 3, task + ' 跑了 ' + mine.length + ' 次');
      assert.equal(new Set(mine.map((c) => c.id)).size, mine.length, task + '：同一个任务没有跑两次');
      // 排了几个任务就跑了几次（排几个不随工作者的个数翻倍）。outbox 另外有“排了邮件马上发一次”，这里没有排邮件的任务
      assert.equal(jobs.length, mine.length, task + '：任务 ' + jobs.length + ' 个、跑了 ' + mine.length + ' 次');
      assert.ok(jobs.length <= Math.floor(elapsed / 2) + 1, task + '：' + elapsed.toFixed(1) + ' 秒里排了 ' + jobs.length + ' 个（两个工作者也只排一份）');
    }
    assert.equal(r.sent.length, 6, '6 封各发一次：' + JSON.stringify(r.sent));
    assert.equal(new Set(r.sent.map((x) => x.id)).size, 6);
    assert.ok((await r.stores[0].listOutbox({})).every((m) => m.status === 'sent'));
    assert.deepEqual(r.errors, []);
    // 日志只有数量：发件箱那一轮的一行
    const line = r.logs.find((x) => x.queue === Q.outbox && x.sent);
    assert.ok(line, JSON.stringify(r.logs));
    // 每做完一轮一行 job.done（AWS 上按它告警“多久没做完”，docs/ops.md 11.3）：跑了几次就有几行，只有队列名和毫秒数
    for (const task of ['notify', 'outbox', 'maintain']) {
      const done = r.logs.filter((x) => x.msg === 'job.done' && x.queue === Q[task]);
      assert.equal(done.length, r.calls.filter((c) => c.task === task).length, task);
      assert.ok(done.every((x) => Object.keys(x).sort().join() === 'ms,msg,queue,t'));
    }
    assert.ok(!JSON.stringify(r.logs).includes('@'), '日志里没有邮箱');
  } finally { await r.close(); }
});

test('[pg] 任务失败按退避重试：第二次成功；记下的错误说明去掉了邮箱、没有调用栈；重试次数和间隔按队列的设置', { timeout: 60000 }, async (t) => {
  const url = await pgOr(t); if (!url) return;
  let n = 0;
  const r = await rig(url, { wrap: (k, fn) => async (job) => { if (k === 'maintain' && ++n === 1) throw new Error('库忙，给 someone@example.com 的那封没处理成'); return fn(job); } });
  try {
    const run = await r.start(0, { plan: [yearly('maintain')], retry: { limit: 2, delay: 1, max: 2 } });
    const q = await run.boss.getQueue(Q.maintain);
    assert.equal(q.policy, 'exclusive'); assert.equal(q.retryLimit, 2); assert.equal(q.retryBackoff, true);
    const id = await run.boss.send(Q.maintain, {});
    assert.ok(id);
    // 正在排着（或在等重试）时再排一个：exclusive，不排第二个
    assert.equal(await run.boss.send(Q.maintain, {}), null);
    const job = async () => (await r.raw('SELECT state, retry_count, output::text AS output FROM "' + r.bossSchema + '".job WHERE id=$1', [id]))[0];
    await until(async () => (await job()).state === 'retry' || n >= 2, 10000, '第一次失败');
    await until(async () => (await job()).state === 'completed', 15000, '重试成功');
    const j = await job();
    assert.equal(j.retry_count, 1);
    assert.equal(n, 2);
    assert.ok(!j.output.includes('@'), j.output);
    assert.equal(r.errors.length, 1);
    const e = JSON.parse(r.errors[0]);
    assert.equal(e.msg, 'job.failed'); assert.equal(e.queue, Q.maintain); assert.equal(e.retry, 0);
    assert.match(e.error, /［邮箱］/); assert.ok(!r.errors[0].includes('someone@'), '日志里没有邮箱');
    // 默认的重试设置
    const run2 = await r.start(1, { plan: [yearly('notify')] });
    const q2 = await run2.boss.getQueue(Q.billing);
    assert.equal(q2.retryLimit, RETRY.limit); assert.equal(q2.retryDelay, RETRY.delay); assert.equal(q2.retryDelayMax, RETRY.max); assert.equal(q2.retryBackoff, true);
    assert.equal((await run2.boss.getQueue(Q.outbox)).policy, 'stately');
    // 重试用完还失败：记成 failed，不会一直重试
    n = -100;
    const r3 = await rig(url, { wrap: (k) => async () => { throw new Error('总是失败'); } });
    try {
      const run3 = await r3.start(0, { plan: [yearly('notify')], retry: { limit: 1, delay: 1, max: 1 } });
      const id3 = await run3.boss.send(Q.notify, {});
      await until(async () => ((await r3.raw('SELECT state FROM "' + r3.bossSchema + '".job WHERE id=$1', [id3]))[0] || {}).state === 'failed', 15000, '重试用完记成 failed');
      assert.equal(r3.calls.length, 2);
    } finally { await r3.close(); }
  } finally { await r.close(); }
});

test('[pg] 卡住的一轮：跑过了 SLOW 写一行 job.slow（不打断它），做完写 job.done；别的队列照常；看门狗随工作者停', { timeout: 60000 }, async (t) => {
  const url = await pgOr(t); if (!url) return;
  const r = await rig(url, { wrap: (k, fn) => async (job) => { if (k === 'maintain') await sleep(3000); return fn(job); } });
  try {
    const run = await r.start(0, { plan: [yearly('maintain'), yearly('notify')], slowSeconds: { maintain: 0.4 }, loop: { tickMs: 100, stallMs: 400 } });
    await run.boss.send(Q.maintain, {}); await run.boss.send(Q.notify, {});
    await until(() => r.logs.some((x) => x.msg === 'job.slow'), 10000, 'job.slow');
    // notify 不受 maintain 卡住的影响（各自的工作循环）
    await until(() => r.logs.some((x) => x.msg === 'job.done' && x.queue === Q.notify), 10000, 'notify 做完');
    assert.ok(!r.logs.some((x) => x.msg === 'job.done' && x.queue === Q.maintain), 'maintain 还在跑');
    await until(() => r.logs.some((x) => x.msg === 'job.done' && x.queue === Q.maintain), 10000, 'maintain 做完');
    const slow = r.logs.filter((x) => x.msg === 'job.slow');
    assert.equal(slow.length, 1); assert.equal(slow[0].queue, Q.maintain);
    assert.ok(r.logs.find((x) => x.msg === 'job.done' && x.queue === Q.maintain).ms >= 3000);
    // 工作者的进程里事件循环被堵住时写 eventloop.stall
    const end = Date.now() + 700; while (Date.now() < end) { /* 堵住 */ }
    await until(() => r.logs.some((x) => x.msg === 'eventloop.stall'), 5000, 'eventloop.stall');
    assert.deepEqual(r.errors, []);
  } finally { await r.close(); }
});

test('[pg] 发件箱积压：一轮到了时间就停下（more），马上再排一轮接着发；每轮都有 job.done，每封只发一次（docs/ops.md 12.10 的 job-stalled）', { timeout: 60000 }, async (t) => {
  const url = await pgOr(t); if (!url) return;
  // 一轮最多发 300 毫秒，一封要 100 毫秒：12 封要分好几轮
  const r = await rig(url, { outboxBudgetMs: 300, sendMs: 100 });
  try {
    for (let i = 0; i < 12; i++) await r.stores[0].enqueueMail({ kind: 'notice', to: 'b' + i + '@example.com', subject: 's', body: 'b' });
    const run = await r.start(0, { plan: [yearly('outbox')] });
    await run.boss.send(Q.outbox, {}); // 只排这一次：后面几轮都是它自己接着排的
    await until(() => r.sent.length === 12, 20000, '12 封都发出去');
    await until(async () => (await r.raw('SELECT count(*)::int AS n FROM "' + r.bossSchema + '".job WHERE name=$1 AND state IN (\'created\', \'retry\', \'active\')', [Q.outbox]))[0].n === 0, 10000, '排下的都做完');
    assert.equal(new Set(r.sent.map((x) => x.id)).size, 12, '每封只发一次');
    const done = r.logs.filter((x) => x.msg === 'job.done' && x.queue === Q.outbox);
    assert.ok(done.length >= 3, '分了 ' + done.length + ' 轮');
    assert.ok(done.every((x) => x.ms < 2000), '每一轮都很快做完：' + done.map((x) => x.ms).join(','));
    assert.ok(r.logs.filter((x) => x.msg === 'job' && x.queue === Q.outbox && x.more === 1).length >= 2, '没发完的轮结果里有 more');
    assert.ok(!r.logs.some((x) => x.msg === 'job.slow'));
    assert.ok((await r.stores[0].listOutbox({})).every((m) => m.status === 'sent'));
    assert.deepEqual(r.errors, []);
  } finally { await r.close(); }
});

test('[pg] 任务里不带个人信息：五个队列各跑一轮以后，pg-boss 的每张表里都找不到邮箱、账号编号和内容；删号不用管 pg-boss 的表', { timeout: 60000 }, async (t) => {
  const url = await pgOr(t); if (!url) return;
  const r = await rig(url);
  try {
    // 提醒今天到期的账号（同 test/pg-concurrency.test.js 第 7 节）、发件箱里一封待发的
    const u = await r.stores[0].createUser('v');
    const user = await r.stores[0].getUser(u.id);
    Object.assign(user.profile, { status: 'work', entry: '2026-11-18', addr: '2026-11-20', exp: '2028-11-20', ins: true });
    await r.stores[0].saveUser(user, 'profile.update');
    await r.stores[0].bindEmail(u.id, 'secret-person@example.com', 'v'); await r.stores[0].setRemindOptIn(u.id, true);
    await r.stores[0].enqueueMail({ kind: 'notice', userId: u.id, to: 'secret-person@example.com', subject: '私人的主题', body: '私人的正文 4-9' });
    const plan = ['notify', 'billing', 'maintain', 'outbox', 'remind'].map(yearly);
    const run = await r.start(0, { plan });
    for (const p of plan) await run.boss.send(p.queue, {});
    await until(async () => (await r.raw('SELECT count(*)::int AS n FROM "' + r.bossSchema + '".job WHERE name LIKE \'zn-%\' AND state=\'completed\'', []))[0].n >= 6, 20000, '五个队列跑完（提醒排了邮件以后另排一次发件箱）');
    await until(async () => r.sent.length >= 2, 10000, '提醒邮件和那一封发出去');
    assert.ok(r.calls.some((c) => c.task === 'remind'));
    assert.ok(r.sent.every((x) => x.to === 'secret-person@example.com'));
    // 我们排的任务的数据都是 {}
    const jobs = await r.raw('SELECT name, data::text AS data FROM "' + r.bossSchema + '".job WHERE name LIKE \'zn-%\'', []);
    assert.ok(jobs.length >= 6);
    assert.ok(jobs.every((j) => j.data === '{}'), JSON.stringify(jobs));
    // pg-boss 的全部表、全部行（包括定时、实例、结果）
    const scan = async () => {
      const tables = await r.raw('SELECT table_name FROM information_schema.tables WHERE table_schema=$1 AND table_type=\'BASE TABLE\'', [r.bossSchema]);
      let text = '';
      for (const x of tables) for (const row of await r.raw('SELECT row_to_json(t)::text AS j FROM "' + r.bossSchema + '"."' + x.table_name + '" t', [])) text += row.j + '\n';
      return text;
    };
    let text = await scan();
    assert.ok(text.length > 100);
    for (const bad of ['secret-person', '@example.com', u.id, u.token, '私人的', '2026-11-20']) assert.ok(!text.includes(bad), 'pg-boss 的表里出现了 ' + bad);
    // 删号：store 只删自己 schema 里的；pg-boss 的表里本来就没有这个账号
    await r.stores[0].deleteUser(u.id);
    text = await scan();
    assert.ok(!text.includes(u.id));
  } finally { await r.close(); }
});

test('[pg] 定时的时区：提醒的 cron 按日本时间算（和进程的 TZ 无关）；PGBOSS_MIGRATE=0 且没建 pg-boss 的表时起不来，说明里没有密码', { timeout: 60000 }, async (t) => {
  const url = await pgOr(t); if (!url) return;
  const r = await rig(url);
  try {
    const run = await r.start(0, { plan: [yearly('notify')] });
    const next = run.boss.previewSchedule(remindCron({ intervalMin: 1440, hour: 9 }), { tz: 'Asia/Tokyo', count: 3 });
    assert.ok(next.length >= 2);
    for (const d of next) { assert.equal(d.getUTCHours(), 0); assert.equal(d.getUTCMinutes(), 0); } // 日本时间 9 点 = UTC 0 点
    const hourly = run.boss.previewSchedule(remindCron({ intervalMin: 60, hour: 9 }), { tz: 'Asia/Tokyo', count: 30 });
    assert.ok(hourly.every((d) => (d.getUTCHours() + 9) % 24 >= 9), '日本时间 9 点以前不排');
    const schedules = await run.boss.getSchedules();
    assert.deepEqual(schedules.map((s) => s.name), [Q.notify]);
  } finally { await r.close(); }
  // PGBOSS_MIGRATE=0：pg-boss 的表不在启动时建（部署时先跑 npm run db:migrate）
  const empty = newSchema();
  try {
    await assert.rejects(startJobRunner({ url, cfg: { schema: empty, dropOnStop: false, poolMax: 1, migrate: false }, plan: [], tasks: {}, logError: () => {} }));
  } finally { await dropSchema(url, empty); }
  const bad = 'postgres://zn:sekret-pw-123@127.0.0.1:1/x';
  await assert.rejects(startJobRunner({ url: bad, cfg: { schema: 'zt_00', dropOnStop: false, poolMax: 1, migrate: true }, plan: [], tasks: {}, logError: () => {} }), (e) => !String(e.message).includes('sekret') && !String(e.stack).includes('sekret'));
});

// 子进程跑完以前收集它的输出
function child(args, env) {
  const ch = spawn(process.execPath, args, { cwd: ROOT, env });
  const out = { stdout: '', stderr: '' };
  ch.stdout.on('data', (d) => { out.stdout += d; }); ch.stderr.on('data', (d) => { out.stderr += d; });
  const exited = new Promise((ok) => ch.on('exit', (code, sig) => ok({ code, sig })));
  return { ch, out, exited };
}
const childEnv = (url, extra) => Object.assign({}, process.env, { DATABASE_URL: url, PG_TEST_SCHEMAS: '', NODE_OPTIONS: '--no-warnings', LOG_REQUESTS: '0' }, extra);

test('[pg] npm run db:migrate 建好两个 schema；npm run jobs 是常驻的工作者，SIGTERM 时做完手上的再退出；--once 只跑一轮', { timeout: 60000 }, async (t) => {
  const url = await pgOr(t); if (!url) return;
  const appSchema = newSchema(), bossSchema = newSchema(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-jobs-'));
  try {
    const env = childEnv(url, { PG_SCHEMA: appSchema, PGBOSS_SCHEMA: bossSchema, PG_MIGRATE: '0', PGBOSS_MIGRATE: '0', REMINDERS_ENABLED: '1', DB_FILE: path.join(dir, 'x.db') });
    const m = spawnSync(process.execPath, ['tools/db-migrate.js'], { cwd: ROOT, env, encoding: 'utf8', timeout: 30000 });
    assert.equal(m.status, 0, m.stderr);
    const line = JSON.parse(m.stdout.trim());
    assert.equal(line.schema, appSchema); assert.equal(line.queue.schema, bossSchema); assert.ok(line.queue.version > 0);
    // 常驻：PG_MIGRATE=0、PGBOSS_MIGRATE=0 也起得来（两边的表都已经由 db:migrate 建好）
    const w = child(['src/jobs.js'], env);
    await until(() => w.out.stdout.includes('jobs.worker'), 20000, '工作者起来：' + w.out.stderr);
    const started = JSON.parse(w.out.stdout.split('\n').find((x) => x.includes('jobs.worker')));
    assert.deepEqual(started.queues, [Q.notify, Q.billing, Q.maintain, Q.outbox, Q.remind]);
    const sch = await withClient(url, async (c) => (await c.query('SELECT name, cron, timezone FROM "' + bossSchema + '".schedule ORDER BY name')).rows);
    assert.deepEqual(sch.map((s) => s.name), [Q.billing, Q.maintain, Q.notify, Q.outbox, Q.remind].sort());
    assert.equal(sch.find((s) => s.name === Q.remind).timezone, 'Asia/Tokyo');
    w.ch.kill('SIGTERM');
    const ex = await w.exited;
    assert.equal(ex.code, 0, w.out.stderr);
    assert.match(w.out.stdout, /jobs\.shutdown/);
    assert.ok(!w.out.stderr.trim(), w.out.stderr);
    // --once：照旧跑一轮就退出
    const once = spawnSync(process.execPath, ['src/jobs.js', '--once'], { cwd: ROOT, env, encoding: 'utf8', timeout: 30000 });
    assert.equal(once.status, 0, once.stderr);
    assert.equal(JSON.parse(once.stdout.trim().split('\n').pop()).msg, 'jobs');
    // 网页进程 JOBS_IN_WEB=0：不当工作者（不碰 pg-boss 的 schema）；PostgreSQL 时 REMINDERS_ENABLED=1 也能启动
    const bossSchema2 = newSchema();
    const s = child(['src/server.js'], Object.assign({}, env, { JOBS_IN_WEB: '0', PORT: '0', PGBOSS_SCHEMA: bossSchema2 }));
    await until(() => s.out.stdout.includes('后端已启动'), 20000, '服务器起来：' + s.out.stderr);
    assert.match(s.out.stdout, /由 npm run jobs 领任务（JOBS_IN_WEB=0）/);
    await sleep(500);
    assert.equal((await withClient(url, (c) => c.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [bossSchema2]))).rowCount, 0);
    s.ch.kill('SIGTERM');
    assert.equal((await s.exited).code, 0, s.out.stderr);
    // 网页进程 JOBS_IN_WEB=1（默认）：同时是工作者，停的时候先停 pg-boss 再关库
    const s2 = child(['src/server.js'], Object.assign({}, env, { PORT: '0', PG_MIGRATE: '1' }));
    await until(() => s2.out.stdout.includes('后端已启动'), 20000, '服务器起来：' + s2.out.stderr);
    assert.match(s2.out.stdout, /pg-boss，本进程也领任务/);
    await until(async () => (await withClient(url, (c) => c.query('SELECT 1 FROM "' + bossSchema + '".instance WHERE name=$1', ['zairyu-navi-web']))).rowCount > 0, 15000, '网页进程登记成工作者');
    s2.ch.kill('SIGTERM');
    assert.equal((await s2.exited).code, 0, s2.out.stderr);
    assert.match(s2.out.stdout, /"msg":"stopped"/);
  } finally {
    await dropSchema(url, appSchema); await dropSchema(url, bossSchema);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 审查 2026-12-08：docs/ops.md 11.1 的两个账号（应用的表归迁移账号 migrator，pgboss schema 归应用账号 app）和 11.4 的部署步骤以前对不上：
// 用 migrator 跑 db-migrate 时 pg-boss 那部分报 permission denied（应用的表已经迁移了，退出码 1）；不先建 pgboss 的话它归 migrator，app 的 worker 又起不来。
// 现在 db-migrate 看 pgboss 的属主：不是自己（也不是属主角色的成员）就跳过（queue.skipped），由 app 的进程启动时迁移；给了 PGBOSS_MIGRATE_URL 就用它迁移。
test('[pg] 两个数据库账号：migrator 跑 db-migrate（pgboss 归 app，跳过它），app 的 worker（PG_MIGRATE=0）起得来并自己迁移 pgboss；PGBOSS_MIGRATE_URL 时由 app 迁移', { timeout: 90000 }, async (t) => {
  const url = await pgOr(t); if (!url) return;
  const id = require('node:crypto').randomBytes(5).toString('hex');
  const mig = 'zt_mig_' + id, app = 'zt_app_' + id, db = 'zt_db_' + id;
  const as = (role, database) => { const u = new URL(url); u.username = role; u.password = ''; u.pathname = '/' + database; return u.toString(); };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-acct-'));
  let made = false;
  try {
    try {
      await withClient(url, async (c) => { await c.query('CREATE ROLE ' + mig + ' LOGIN'); await c.query('CREATE ROLE ' + app + ' LOGIN'); await c.query('CREATE DATABASE ' + db + ' OWNER ' + mig); });
      made = true;
      // 11.1：管理员账号建 pgboss schema，归 app
      await withClient(as(new URL(url).username || 'postgres', db), (c) => c.query('CREATE SCHEMA pgboss AUTHORIZATION ' + app));
      await withClient(as(mig, db), (c) => c.query('SELECT 1'));
    } catch (e) { if (made) throw e; t.skip('建不了测试用的账号和库（' + String(e.message).slice(0, 80) + '）'); return; }
    const env = (who, extra) => childEnv(as(who, db), Object.assign({ PG_SCHEMA: '', PGBOSS_SCHEMA: '', PGBOSS_MIGRATE: '', PG_MIGRATE: '0', REMINDERS_ENABLED: '1', DB_FILE: path.join(dir, 'x.db'), PG_POOL_MAX: '2' }, extra));
    // 11.4 第 1 步：migrator 跑 db-migrate
    const m = spawnSync(process.execPath, ['tools/db-migrate.js'], { cwd: ROOT, env: env(mig), encoding: 'utf8', timeout: 30000 });
    assert.equal(m.status, 0, m.stderr);
    const line = JSON.parse(m.stdout.trim());
    assert.equal(line.schema, 'public'); assert.ok(line.applied.length >= 3, JSON.stringify(line.applied));
    assert.deepEqual(line.queue, { schema: 'pgboss', version: null, skipped: 'not-owner' });
    assert.match(m.stderr, /pg-boss 的表没有迁移.*PGBOSS_MIGRATE_URL/);
    // 11.1 的授权（migrator 给 app）
    await withClient(as(mig, db), async (c) => {
      await c.query('GRANT USAGE ON SCHEMA public TO ' + app);
      await c.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ' + app);
      await c.query('GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ' + app);
    });
    // 11.4 第 2 步：app 账号的 worker（PG_MIGRATE=0）起来，自己迁移 pgboss，SIGTERM 正常退出
    const w = child(['src/jobs.js'], env(app));
    await until(() => w.out.stdout.includes('jobs.worker'), 30000, 'app 的 worker 起来：' + w.out.stderr);
    w.ch.kill('SIGTERM');
    assert.equal((await w.exited).code, 0, w.out.stderr);
    assert.ok(!/permission denied/.test(w.out.stderr), w.out.stderr);
    const owner = await withClient(as(mig, db), async (c) => (await c.query("SELECT pg_get_userbyid(nspowner) AS o FROM pg_namespace WHERE nspname='pgboss'")).rows[0].o);
    assert.equal(owner, app, 'pgboss 还是归 app');
    // 带 PGBOSS_MIGRATE_URL（app 的连接串）：pg-boss 的表由 app 迁移，不再跳过
    const m2 = spawnSync(process.execPath, ['tools/db-migrate.js'], { cwd: ROOT, env: env(mig, { PGBOSS_MIGRATE_URL: as(app, db) }), encoding: 'utf8', timeout: 30000 });
    assert.equal(m2.status, 0, m2.stderr);
    const line2 = JSON.parse(m2.stdout.trim());
    assert.deepEqual(line2.applied, []); assert.equal(line2.queue.skipped, undefined); assert.ok(line2.queue.version > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    // 建到一半失败时也删干净（IF EXISTS）
    await withClient(url, async (c) => {
      await c.query('DROP DATABASE IF EXISTS ' + db + ' WITH (FORCE)');
      for (const r of [mig, app]) await c.query('DROP ROLE IF EXISTS ' + r);
    }).catch(() => {});
  }
});
