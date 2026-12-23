// 定时提醒按页处理（docs/loadtest-2026-12.md：100 万用户、约 40 万人开着提醒时，原来逐个账号读 6 次库，一轮要几十分钟）：
// - store.remindablePage 按账号编号翻页，开着提醒的账号一个不漏、一个不重；store.reminderStates 和逐个读的结果一模一样（排序、同一天的先后也一样）；
// - scheduler.runOnce 每页的读库次数是固定的几次，不随账号数涨；一页一个账号、一个一个排信，和一页很多、几个同时排，排出来的邮件一样。
// 两种存储都跑（npm test 是 SQLite，npm run test:pg 是 PostgreSQL）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../src/store');
const { createScheduler, STAGES } = require('../src/scheduler');
const { engineState, engineStates } = require('../src/state');

const T0 = Date.parse('2026-11-27T03:00:00Z');
const DIRS = [];
const tmpDb = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-rb-')); DIRS.push(d); return path.join(d, 'z.db'); };
test.after(() => { for (const d of DIRS) fs.rmSync(d, { recursive: true, force: true }); });

// n 个账号：一半绑邮箱开提醒；在留期限有的在 7 天内（会有提醒），有的很远；同一天的事件两条、考试成绩两条同一天（看先后）
async function fill(s, n) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const u = await s.createUser('v');
    ids.push(u.id);
    u.profile = Object.assign({}, u.profile, { status: 'work', entry: '2025-04-01', addr: '2025-04-05', exp: i % 3 === 0 ? '2026-12-01' : '2028-04-01', ins: true, ledgerOn: '2026-01-01', city: 'osaka-shi', jumin: 'normal' });
    u.done = { '1-1': true };
    await s.saveUser(u, 'state.sync', null, null, { set: [{ nodeId: '1-1', doneOn: '2026-11-01' }] });
    if (i % 2 === 0) { await s.bindEmail(u.id, 'rb' + i + '@example.invalid', 'v', null, null); await s.setRemindOptIn(u.id, true); }
    await s.addEvent(u.id, { type: 'move', date: '2026-11-25' });
    await s.addEvent(u.id, { type: 'move', date: '2026-11-25', note: '第二条' });
    if (i % 4 === 0) await s.addEvent(u.id, { type: 'job_change', date: '2026-10-01' });
    await s.upsertLedger(u.id, { kind: 'pension', period: '2026-10', via: 'self', due: '2026-11-30', dueSrc: 'rule', paidOn: '2026-11-20', onTime: 'yes', method: 'conbini' });
    if (i % 4 === 2) await s.setReminderMute(u.id, { topic: 'kakutei', due: '2027-03-15', rkey: 'x' }, true);
    if (i % 3 === 1) {
      await s.addExamPlan(u.id, { examId: 'jlpt', sessionId: '2026-12', target: 'N2' });
      await s.addExamResult(u.id, { examId: 'jlpt', takenOn: '2026-07-05', level: 'N3', passed: 'yes' });
      await s.addExamResult(u.id, { examId: 'jlpt', takenOn: '2026-07-05', level: 'N2', passed: 'no' });
    }
  }
  return ids;
}

test('提醒按页：remindablePage 不漏不重；reminderStates 和逐个读的一样；账号不在的是 null', async () => {
  const s = createStore(tmpDb(), { clock: () => T0 });
  try {
    const ids = await fill(s, 9);
    const all = (await s.remindableUsers()).slice().sort();
    const paged = [];
    for (let after = ''; ;) { const p = await s.remindablePage(after, 2); if (!p.length) break; assert.ok(p.length <= 2); paged.push(...p); after = p[p.length - 1]; }
    assert.deepEqual(paged, all, '按编号翻页，和一次取全部的是同一批账号');
    assert.equal(all.length, 5);
    await s.deleteUser(ids[4]);
    const st = await s.reminderStates(ids);
    assert.equal(st.length, ids.length);
    assert.equal(st[4], null, '删掉的账号是 null');
    const dup = await s.reminderStates([ids[0], ids[0]]);
    assert.equal(dup.length, 2, '和传进去的编号一一对应（重复的也是）'); assert.deepEqual(dup[1], dup[0]);
    for (let k = 0; k < ids.length; k++) {
      if (k === 4) continue;
      const u = await s.getUser(ids[k]);
      assert.deepEqual(st[k].user, u);
      assert.deepEqual({ events: st[k].events, doneLog: st[k].doneLog, ledger: st[k].ledger, examPlans: st[k].examPlans, examResults: st[k].examResults, mutes: st[k].mutes },
        { events: await s.listEvents(ids[k]), doneLog: await s.listDoneLog(ids[k]), ledger: await s.listLedger(ids[k]), examPlans: await s.listExamPlans(ids[k]), examResults: await s.listExamResults(ids[k]), mutes: await s.listReminderMutes(ids[k]) }, '第 ' + k + ' 个账号');
    }
    // 引擎的输入也一样（src/state.js 的两条路）
    const es = await engineStates(s, [ids[0], ids[1], ids[2]], T0);
    for (const [k, id] of [[0, ids[0]], [1, ids[1]], [2, ids[2]]]) {
      const one = await engineState(s, await s.getUser(id), T0);
      assert.deepEqual(es[k].engine().reminders(), require('../src/engine')(one).reminders());
      assert.equal(es[k].engine().reminders().some((r) => r.topic === 'kakutei'), k !== 2, '说过今年不用的没有确定申告');
    }
  } finally { await s.close(); }
});

test('提醒按页：一轮的读库次数不随账号数涨（每页固定几次）；一页一个、一个一个排，和一页很多、几个同时排，结果一样', async () => {
  const mk = async () => { const calls = []; const s = createStore(tmpDb(), { clock: () => T0, trace: (k, m) => { if (k === 'call') calls.push(m); } }); await fill(s, 12); calls.length = 0; return { s, calls }; };
  const a = await mk(), b = await mk();
  try {
    const ra = await createScheduler({ store: a.s, appUrl: 'https://example.invalid', now: '2026-11-27', batch: 1, concurrency: 1 }).runOnce(T0);
    const rb = await createScheduler({ store: b.s, appUrl: 'https://example.invalid', now: '2026-11-27', batch: 500, concurrency: 3 }).runOnce(T0);
    assert.deepEqual(rb, ra, '看了几个账号、排了几封、几条一样');
    assert.equal(ra.users, 6); assert.ok(ra.mails >= 1, '有到期的账号排了信');
    const callsA = a.calls.slice(), callsB = b.calls.slice();
    const mails = async (s) => (await s.listOutbox({})).filter((m) => m.kind === 'reminder').map((m) => [m.to, m.subject, m.body.replace(/t=[\w-]+/g, 't=（退订令牌每个库不同）')]).sort();
    assert.deepEqual(await mails(b.s), await mails(a.s), '排出来的邮件一样');
    const reads = (calls) => calls.filter((m) => m !== 'queueReminderMail');
    assert.equal(reads(callsA).length, 2 * 6 + 1, '一页一个：每页 2 次，加最后一次空页');
    // 一页 500：取一页 + 读这一页 + 再取一页（空的）= 3 次，和账号数无关；以前是 1 + 每个账号 6 次（getUser 和引擎的 5 张表）
    assert.deepEqual(reads(callsB), ['remindablePage', 'reminderStates', 'remindablePage']);
    assert.equal(callsB.filter((m) => m === 'queueReminderMail').length, ra.mails, '只给有到期提醒的账号排信');
    assert.ok(!('fallbackPages' in ra) && !('fallbackPages' in rb), '正常的一轮没有退回逐个读的页');
    // 第二轮：都已经排过了，不再排（去重照旧在 reminder_sends）
    const again = await createScheduler({ store: b.s, appUrl: 'https://example.invalid', now: '2026-11-27' }).runOnce(T0);
    assert.equal(again.mails, 0);
    assert.deepEqual(STAGES, [7, 1, 0]);
  } finally { await a.s.close(); await b.s.close(); }
});

test('提醒按页：一页读不出来时这一页退回逐个读，结果照样对；退回了几页记在返回值里（fallbackPages），一轮只写一行日志', async (t) => {
  const mk = async () => { const s = createStore(tmpDb(), { clock: () => T0 }); await fill(s, 12); return s; };
  const a = await mk(), b = await mk();
  const errs = [];
  t.mock.method(console, 'error', (...m) => { errs.push(m.join(' ')); });
  try {
    const ra = await createScheduler({ store: a, appUrl: 'https://example.invalid', now: '2026-11-27', batch: 2 }).runOnce(T0);
    assert.equal(errs.length, 0);
    // 一直读不出来（例如大页的语句超时、新查询有毛病）：每页都退回逐个读
    let tried = 0;
    const broken = Object.assign({}, b, { reminderStates: async () => { tried++; throw new Error('模拟：canceling statement due to statement timeout'); } });
    const rb = await createScheduler({ store: broken, appUrl: 'https://example.invalid', now: '2026-11-27', batch: 2 }).runOnce(T0);
    assert.equal(tried, 3, '6 个开着提醒的账号，一页 2 个，3 页');
    assert.equal(rb.fallbackPages, 3, '退回了几页记在返回值里');
    const { fallbackPages, ...rest } = rb;
    assert.deepEqual(rest, ra, '看了几个账号、排了几封、几条和正常的一样，没有算成出错');
    assert.equal(errs.length, 1, '一轮只写一行日志：' + errs.join(' | '));
    assert.match(errs[0], /逐个读/); assert.match(errs[0], /statement timeout/);
    const mails = async (s) => (await s.listOutbox({})).filter((m) => m.kind === 'reminder').map((m) => [m.to, m.subject, m.body.replace(/t=[\w-]+/g, 't=（退订令牌每个库不同）')]).sort();
    assert.deepEqual(await mails(b), await mails(a), '排出来的邮件一样');
  } finally { await a.close(); await b.close(); }
});
