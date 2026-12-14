// “工作者还活着但卡住了”用的日志行（src/queue.js 的 runJob、startLoopWatchdog；docs/ops.md 11.3、12.7）：
// job.done（每做完一轮一行）、job.slow（跑太久，只写一次、不打断）、eventloop.stall（事件循环被堵住）。
// 都只有队列名和毫秒数，没有邮箱、编号、内容。不连库，两种存储都跑；连库的那一条在 test/pg-jobs.test.js。
// AWS 上按这几行数次数告警（deploy/aws/modules/zairyu/alarms.tf 的 job_queues），名字和这里的一字不差（最后一条查）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Q, SLOW, EXPIRE, BUDGET, LOOP, jobPlan, runJob, startLoopWatchdog } = require('../src/queue');
const { deliverOutbox, createSender } = require('../src/mailer');
const { createStore } = require('../src/store');

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const rig = (fn, slowMs) => {
  const logs = [], errors = [];
  const run = runJob({ queue: Q.maintain, fn, slowMs: slowMs || 60000, log: (x) => logs.push(x), logError: (s) => errors.push(s) });
  return { run, logs, errors };
};

test('job.done：每做完一轮写一行（没有数量也写），有数量时照旧另有 job 那一行；只有数字', async () => {
  const a = rig(async () => ({ sent: 0 }));
  assert.deepEqual(await a.run({ id: 'x' }), { sent: 0 });
  assert.deepEqual(a.logs.map((x) => x.msg), ['job.done']);
  assert.deepEqual(Object.keys(a.logs[0]).sort(), ['ms', 'msg', 'queue', 't']);
  assert.equal(a.logs[0].queue, 'zn-maintain'); assert.ok(a.logs[0].ms >= 0);
  const b = rig(async () => ({ sent: 2, to: 'someone@example.com', retention: { audit: 3 } }));
  assert.deepEqual(await b.run({ id: 'y' }), { sent: 2, retention: { audit: 3 } });
  assert.deepEqual(b.logs.map((x) => x.msg), ['job', 'job.done']);
  assert.ok(!JSON.stringify(b.logs).includes('@'));
  assert.deepEqual(b.errors, []);
});

test('失败的一轮：写 job.failed（去掉邮箱以后的说明）、抛出去交给 pg-boss 重试，不写 job.done', async () => {
  const logs = [], errors = [];
  const run = runJob({ queue: Q.notify, fn: async () => { throw new Error('给 a@example.com 的没发成'); }, slowMs: 60000, log: (x) => logs.push(x), logError: (s) => errors.push(s), clean: (e) => String(e.message).replace(/\S+@\S+/g, '［邮箱］') });
  await assert.rejects(run({ retryCount: 1 }), (e) => e.message.includes('［邮箱］') && !e.stack.includes('at '));
  assert.deepEqual(logs, []);
  const e = JSON.parse(errors[0]);
  assert.equal(e.msg, 'job.failed'); assert.equal(e.queue, 'zn-notify'); assert.equal(e.retry, 1); assert.ok(!errors[0].includes('a@example'));
});

test('job.slow：跑过了 slowMs 写一行（只写一次、不打断），做完照样写 job.done；快的不写；失败的也清掉计时', async () => {
  const a = rig(async () => { await sleep(700); return { purged: 1 }; }, 60);
  const p = a.run({});
  await sleep(300);
  assert.deepEqual(a.logs.map((x) => x.msg), ['job.slow'], '还在跑的时候就写了：' + JSON.stringify(a.logs));
  assert.equal(a.logs[0].queue, 'zn-maintain'); assert.ok(a.logs[0].ms >= 50, String(a.logs[0].ms)); // 计时器可能比 Date.now 早一两毫秒到
  await p;
  assert.deepEqual(a.logs.map((x) => x.msg), ['job.slow', 'job', 'job.done']);
  assert.ok(a.logs[2].ms >= 650, String(a.logs[2].ms));
  const b = rig(async () => ({}), 100);
  await b.run({}); await sleep(200);
  assert.deepEqual(b.logs.map((x) => x.msg), ['job.done']);
  const c = rig(async () => { throw new Error('x'); }, 100);
  await assert.rejects(c.run({})); await sleep(200);
  assert.deepEqual(c.logs, [], '失败以后不再冒出 job.slow');
});

test('每个队列的 SLOW 都比 pg-boss 算超时的 EXPIRE 短（先提醒、后交给别人），看门狗的默认值', () => {
  for (const p of jobPlan({ enabled: true, intervalMin: 60, hour: 9 })) {
    assert.ok(SLOW[p.task] > 0 && SLOW[p.task] < EXPIRE[p.task], p.task);
  }
  assert.deepEqual(LOOP, { tickMs: 1000, stallMs: 5000 });
});

test('发件箱一轮有时间上限（budgetMs）：到了就停下、结果里有 more，下一轮接着发；不给时照旧发到空（SQLite 的定时器、npm run jobs --once）', async () => {
  const store = createStore();
  try {
    for (let i = 0; i < 5; i++) await store.enqueueMail({ kind: 'notice', to: 'w' + i + '@example.com', subject: 's', body: 'b' });
    let t = 0;
    const sender = { name: 'test', dev: true, timeoutMs: 1000, async send() { t += 50; return {}; } };
    // 每封 50 毫秒、一轮 120 毫秒：0、50、100 时各开始一封，150 时停下
    assert.deepEqual(await deliverOutbox(store, sender, { budgetMs: 120, now: () => t }), { sent: 3, failed: 0, dropped: 0, more: 1 });
    // 剩下两封在 120 毫秒以内发完：没有 more
    t = 0; assert.deepEqual(await deliverOutbox(store, sender, { budgetMs: 120, now: () => t }), { sent: 2, failed: 0, dropped: 0 });
    // 时间早就过了也至少发一封（不会一封不发地空转）
    await store.enqueueMail({ kind: 'notice', to: 'x@example.com', subject: 's', body: 'b' });
    await store.enqueueMail({ kind: 'notice', to: 'y@example.com', subject: 's', body: 'b' });
    let n = 0; assert.deepEqual(await deliverOutbox(store, sender, { budgetMs: 1, now: () => (n++ ? 1e9 : 0) }), { sent: 1, failed: 0, dropped: 0, more: 1 });
    // 不给 budgetMs：照旧一直发到空
    for (let i = 0; i < 3; i++) await store.enqueueMail({ kind: 'notice', to: 'z' + i + '@example.com', subject: 's', body: 'b' });
    assert.deepEqual(await deliverOutbox(store, createSender({})), { sent: 4, failed: 0, dropped: 0 });
  } finally { await store.close(); }
});

test('发件箱的时间上限、job.slow、告警的窗口一环套一环：没卡住的一轮一定在 job.slow 之前做完，job.slow 又在“多久没做完”之前', () => {
  const lastMail = 15; // MAIL_TIMEOUT_MS 的默认值（src/mailer.js）：到了上限时手上那一封最多再等这么久
  assert.ok(BUDGET.outbox > 0 && BUDGET.outbox + lastMail < SLOW.outbox && SLOW.outbox < EXPIRE.outbox);
  const alarms = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'aws', 'modules', 'zairyu', 'alarms.tf'), 'utf8');
  const m = alarms.match(/"zn-outbox"\s*=\s*\[(\d+),\s*(\d+),/);
  assert.ok(m, 'alarms.tf 里有 zn-outbox 的告警');
  assert.ok(+m[1] * +m[2] > SLOW.outbox, '告警窗口 ' + (+m[1] * +m[2]) + ' 秒比 SLOW.outbox 长');
});

test('eventloop.stall：事件循环被堵住 stallMs 以上时写一行（放开以后），平时不写；stop 以后不再看', async () => {
  const logs = [];
  const w = startLoopWatchdog({ tickMs: 50, stallMs: 1000, log: (x) => logs.push(x) });
  await sleep(200);
  assert.deepEqual(logs, []);
  const end = Date.now() + 1500; while (Date.now() < end) { /* 堵住事件循环 */ }
  await sleep(150);
  w.stop();
  assert.equal(logs.length, 1, JSON.stringify(logs));
  assert.equal(logs[0].msg, 'eventloop.stall'); assert.ok(logs[0].ms >= 1000 && logs[0].ms < 3000, String(logs[0].ms));
  assert.deepEqual(Object.keys(logs[0]).sort(), ['ms', 'msg', 't']);
  const end2 = Date.now() + 1200; while (Date.now() < end2) { /* 停了以后再堵 */ }
  await sleep(120);
  assert.equal(logs.length, 1);
});

test('AWS 的告警按这几行的名字数：alarms.tf 里的过滤条件和这里写的一字不差，每个定时的队列都有', () => {
  const alarms = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'aws', 'modules', 'zairyu', 'alarms.tf'), 'utf8');
  for (const msg of ['job.done', 'job.slow', 'eventloop.stall', 'job.failed']) assert.ok(alarms.includes('$.msg = \\"' + msg + '\\"'), msg);
  for (const p of jobPlan({ enabled: true, intervalMin: 60, hour: 9 })) assert.ok(alarms.includes('"' + p.queue + '"') || alarms.includes('\\"' + p.queue + '\\"'), p.queue + ' 有“多久没做完”的告警');
});
