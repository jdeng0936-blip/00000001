// 确定申告的第一封在 2 月 16 日发（2026-12-23 负责人决定，docs/handoff/owner-inputs.md）：受理开始那天起、到期前 2 天为止发第一封，前一天、当天两封照旧，一共三封。离期限还有 7 天以上的单独一封，不和别的事合在一起。
// 账本里第一封仍记成 7 那一档：窗口里发布、滚动发布、退回旧版本都不会发两封。邮件不联网，从发件箱里读；时间用假的时钟拨。两种存储都跑（npm run test:pg）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');
const { createScheduler, itemsOf, rkeyOf, STAGES } = require('../src/scheduler');
const { createSender, deliverOutbox, TEXTS } = require('../src/mailer');
const { reminderPrio, mailLane, PRIO_LAST } = require('../src/store-common');
const createEngine = require('../src/engine');

const WIDE = { max: 100000, windowMs: 3600000 }, DAY = 24 * 3600e3, APP = 'https://navi.example.jp';
const at = (jst) => Date.parse(jst + (jst.includes('T') ? '' : 'T12:00') + ':00+09:00');
const FAR = { status: 'work', entry: '2025-01-10', addr: '2025-01-10', exp: '2032-01-10', ins: true, lifeGoal: 'work' };
async function start(t0) {
  let t = at(t0);
  const app = createApp({ adminToken: 'adm', clock: () => t, signupLimit: WIDE, appUrl: APP });
  await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, p, body, token, headers) => {
    const r = await fetch(base + p, { method, headers: Object.assign(body && typeof body === 'object' ? { 'content-type': 'application/json' } : {}, token ? { authorization: 'Bearer ' + token } : {}, headers || {}), body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
    const text = await r.text(); await app.settle();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch (e) { /* 网页 */ }
    return { status: r.status, body: json, text, headers: r.headers };
  };
  let n = 0;
  const s = {
    app, call, store: app.store, now: () => t, set: (x) => { t = at(x); },
    user: async (profile, noMail) => {
      const u = (await call('POST', '/api/users', { accept: app.termsVersion })).body;
      const r = await call('PATCH', `/api/users/${u.id}/profile`, Object.assign({}, FAR, profile), u.token); assert.equal(r.status, 200, r.text);
      u.mail = 'yt' + (++n) + '@example.com';
      if (!noMail) { await app.store.bindEmail(u.id, u.mail, 'v', null, null); await app.store.setRemindOptIn(u.id, true); u.unsub = (await app.store.remindTarget(u.id)).unsubToken; }
      return u;
    },
    mails: async (u) => (await app.store.listOutbox({})).filter((m) => m.kind === 'reminder' && m.userId === u.id),
    // 一天一天跑，返回 [日子, 这天发出的正文]
    days: async (u, from, to) => {
      const out = [];
      for (let d = at(from); d <= at(to); d += DAY) {
        t = d; const seen = new Set((await s.mails(u)).filter((m) => m.status === 'sent').map((m) => m.id));
        await app.remind(); await app.deliver();
        for (const m of await s.mails(u)) if (m.status === 'sent' && !seen.has(m.id)) out.push([new Date(d + 9 * 3600e3).toISOString().slice(0, 10), m.body]);
      }
      return out;
    },
    skip: (u, y, undo, method) => call(method || 'POST', '/api/tax-skip?t=' + (u.unsub || u) + '&y=' + y + (undo ? '&undo=1' : '')),
    stop: async () => { await app.deliver(); app.server.close(); app.server.closeAllConnections(); await app.store.close(); }
  };
  return s;
}
const TAX = /确定申告截止/;
const has = (list, re) => list.filter(([, b]) => re.test(b)).map(([d]) => d);
const left = (list, d) => +(/3月15日（还有 (\d+) 天）/.exec(list.find((x) => x[0] === d)[1]) || [])[1];
const eng = (now, x) => createEngine(Object.assign({ now, profile: FAR, done: {} }, x));
const taxOf = (when, x) => itemsOf(eng(at(when), x), at(when)).filter((it) => it.topic === 'kakutei').map((it) => [it.daysLeft, it.stage, !!it.first, !!it.early]);
const taxDone = (s, u, on) => s.call('PUT', `/api/users/${u.id}/tasks/4-5/done`, { done: on }, u.token);
const taxRows = async (s, u) => (await s.store.listReminderSends(u.id)).filter((r) => r.due.endsWith('-03-15')).map((r) => [r.stage, r.status]);

test('哪一天起算：日本时间 2 月 16 日零点起，2 月 15 日没有；3 月 13 日为止是第一封；闰年也是 16 日；只有确定申告带 first', () => {
  assert.deepEqual(taxOf('2027-02-15T23:59'), []); assert.deepEqual(taxOf('2027-02-16T00:00'), [[27, 7, true, true]]);
  assert.deepEqual(taxOf('2027-03-07T23:59'), [[8, 7, true, true]]); assert.deepEqual(taxOf('2027-03-08T00:00'), [[7, 7, true, false]]);
  assert.deepEqual(taxOf('2027-03-13T23:59'), [[2, 7, true, false]]); assert.deepEqual(taxOf('2027-03-14T00:00'), [[1, 1, false, false]]); assert.deepEqual(taxOf('2027-03-15T23:59'), [[0, 0, false, false]]);
  assert.deepEqual(taxOf('2027-03-16T00:00'), []);
  assert.deepEqual(taxOf('2028-02-15T23:59'), []); assert.deepEqual(taxOf('2028-02-16T00:00'), [[28, 7, true, true]]); assert.deepEqual(taxOf('2028-02-29'), [[15, 7, true, true]]);
  // 邮件里换了说法，去重用的仍是原来那句话（旧版本认得）
  const tx = itemsOf(eng(at('2027-02-16')), at('2027-02-16')).find((x) => x.topic === 'kakutei'); assert.equal(tx.rkey, rkeyOf('每年', '确定申告截止（需要申告的人）：2月16日起受理，纳税期限同日')); assert.match(tx.txt, /申告和纳税的期限都是3月15日/);
  const e = eng(at('2027-02-16'), { profile: Object.assign({}, FAR, { ins: false, exp: '2027-06-20' }), events: [{ id: 'a', type: 'move', date: '2027-02-10' }] });
  const l = e.reminders(); assert.ok(l.length >= 5); assert.deepEqual(l.filter((r) => r.first).map((r) => [r.topic, r.date, r.first]), [['kakutei', '2027-03-15', '2027-02-16']]);
});

test('一整季一天一天跑：2 月 16 日、3 月 14 日、3 月 15 日各一封，剩几天写得对；闰年一样；别的年份、别的提醒的日子不变', async () => {
  const s = await start('2027-01-20');
  try {
    const u = await s.user({ ins: false });
    await s.store.addEvent(u.id, { type: 'move', date: '2027-02-22' }); // 期限 3 月 8 日
    const y1 = await s.days(u, '2027-02-01', '2027-03-20');
    assert.deepEqual(has(y1, TAX), ['2027-02-16', '2027-03-14', '2027-03-15']); assert.equal(left(y1, '2027-02-16'), 27);
    assert.deepEqual(has(y1, /搬进新住址/), ['2027-03-01', '2027-03-07', '2027-03-08']);
    const b = y1.find((x) => x[0] === '2027-02-16')[1];
    assert.match(b, /后面还有两封邮件，3月14日和3月15日各一封。选了“我今年不用申告”/); assert.match(b, /tax-skip\?t=/); assert.match(b, /离期限还有一段时间/); assert.match(b, /2月16日起受理；申告和纳税的期限都是3月15日/); assert.doesNotMatch(b, /期限同日/, '2 月 16 日收到，会被看成当天要纳税'); assert.doesNotMatch(b, /快到期/);
    for (const d of ['2027-03-14', '2027-03-15']) assert.doesNotMatch(y1.find((x) => x[0] === d)[1], /后面还有两封/);
    assert.deepEqual((await taxRows(s, u)).sort(), [[0, 'sent'], [1, 'sent'], [7, 'sent']]);
    const rest = await s.days(u, '2027-03-21', '2028-03-20');
    assert.deepEqual(has(rest, /^   住民税：/m), ['2027-05-25']); assert.deepEqual(has(rest, /年末调整：/), ['2027-10-25']);
    assert.deepEqual(has(rest, TAX), ['2028-02-16', '2028-03-14', '2028-03-15']); assert.equal(left(rest, '2028-02-16'), 28);
    assert.match(rest.find((x) => x[0] === '2028-02-16')[1], /3月14日和3月15日各一封/);
  } finally { await s.stop(); }
});

test('窗口里才打开提醒的：马上补第一封，只一封，天数是当下的；3 月 14 日以后开的没有第一封', async () => {
  const s = await start('2027-02-15');
  try {
    for (const [on, want] of [['2027-02-15', ['2027-02-16', '2027-03-14', '2027-03-15']], ['2027-02-25', ['2027-02-25', '2027-03-14', '2027-03-15']], ['2027-03-08', ['2027-03-08', '2027-03-14', '2027-03-15']],
      ['2027-03-13', ['2027-03-13', '2027-03-14', '2027-03-15']], ['2027-03-14', ['2027-03-14', '2027-03-15']], ['2027-03-15', ['2027-03-15']]]) {
      s.set(on); const u = await s.user(), got = await s.days(u, on, '2027-03-16');
      assert.deepEqual(has(got, TAX), want, on);
      if (on === '2027-02-25') assert.equal(left(got, on), 18); if (on === '2027-03-13') assert.equal(left(got, on), 2);
    }
  } finally { await s.stop(); }
});

test('窗口里改回来：没收到过第一封的，取消“今年不用”、取消完成以后补一封；收到过的不再发第二封；一直不用的一封都没有', async () => {
  const s = await start('2027-02-01');
  try {
    for (const [off, on] of [[(u) => s.skip(u, 2027), (u) => s.skip(u, 2027, true)], [(u) => taxDone(s, u, true), (u) => taxDone(s, u, false)]]) {
      s.set('2027-02-01'); const a = await s.user(), b = await s.user(), c = await s.user(); await off(a); await off(c);
      const got = { a: [], b: [] }, go = async (f, t) => { for (let d = at(f); d <= at(t); d += DAY) { const day = new Date(d + 9 * 3600e3).toISOString().slice(0, 10); got.a.push(...await s.days(a, day, day)); got.b.push(...(await s.mails(b)).filter((m) => m.status === 'sent' && Date.parse(m.sentAt) === d).map((m) => [day, m.body])); } };
      await go('2027-02-14', '2027-02-20'); assert.deepEqual(has(got.a, TAX), []); assert.deepEqual(has(got.b, TAX), ['2027-02-16']);
      s.set('2027-02-20T20:00'); await off(b); await go('2027-02-21', '2027-02-28'); s.set('2027-02-28T20:00'); await on(a); await on(b);
      await go('2027-03-01', '2027-03-16');
      assert.deepEqual(has(got.a, TAX), ['2027-03-01', '2027-03-14', '2027-03-15']); assert.equal(left(got.a, '2027-03-01'), 14);
      assert.deepEqual(has(got.b, TAX), ['2027-02-16', '2027-03-14', '2027-03-15']); assert.equal((await s.mails(c)).length, 0);
    }
  } finally { await s.stop(); }
});

test('排久了：3 月 13 日 24 点以前都照发，天数是当下的；过了就不发这一封（记成来不及，还有 14 日那封）', async () => {
  const s = await start('2027-02-16T10:00');
  try {
    const u = await s.user(), sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }); assert.equal((await sch.runOnce()).mails, 1);
    const m = (await s.mails(u))[0], row = { id: m.id, kind: 'reminder', userId: u.id, to: u.mail };
    assert.equal(m.prio, PRIO_LAST);
    for (const [d, n, subj] of [['2027-02-16', 27, /有 1 件事要留意$/], ['2027-03-01', 14, /有 1 件事要留意$/], ['2027-03-07', 8, /有 1 件事要留意$/], ['2027-03-08', 7, /有 1 件事快到期限$/], ['2027-03-13T23:59', 2, /有 1 件事快到期限$/]]) {
      s.set(d); const p = await sch.prepare(row); assert.match(p.text, new RegExp('3月15日（还有 ' + n + ' 天）')); assert.match(p.subject, subj, d); assert.match(p.text, /3月14日和3月15日各一封/);
      assert.equal(p.keepUntil, at('2027-03-14T00:00')); assert.equal((await sch.runOnce()).mails, 0, '不另排一封');
    }
    s.set('2027-03-14T00:00'); assert.deepEqual(await sch.prepare(row), { late: true, last: false });
    s.set('2027-03-14T09:00'); assert.equal((await sch.runOnce()).mails, 1);
  } finally { await s.stop(); }
});

test('发信商坏了几天：恢复以后补上，只一封，天数对；别的事由它自己的那封来说', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    let down = true; const got = [];
    const sender = { name: 'fake', dev: true, send: async (m) => { if (down) throw new Error('连不上'); got.push([m.to, m.text]); } };
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), hour = async () => { await sch.runOnce(); await deliverOutbox(s.store, sender, { now: s.now, prepare: (r) => sch.prepare(r), log: () => {} }); };
    const a = await s.user(), b = await s.user(); await s.store.addEvent(b.id, { type: 'move', date: '2027-02-06' }); // 期限 2 月 20 日
    const T0 = at('2027-02-16T09:05'), iso = (t) => new Date(t + 9 * 3600e3).toISOString().slice(0, 16);
    for (let t = T0; t < T0 + 60 * 3600e3; t += 3600e3) { s.set(iso(t)); await hour(); }
    assert.deepEqual(await taxRows(s, a), [[7, 'queued']]); assert.deepEqual((await s.mails(b)).map((m) => m.status).sort(), ['failed', 'queued'], '搬家那封照旧试 5 次');
    s.set('2027-02-19T09:05'); down = false;
    for (let t = at('2027-02-19T09:05'); t < at('2027-02-21T09:05'); t += 3600e3) { s.set(iso(t)); await hour(); }
    const of = (u) => got.filter((x) => x[0] === u.mail).map((x) => x[1]);
    assert.equal(of(a).length, 1); assert.match(of(a)[0], /3月15日（还有 2[45] 天）/);
    assert.equal(of(b).filter((x) => TAX.test(x)).length, 1); for (const x of of(b)) if (TAX.test(x)) assert.doesNotMatch(x, /搬家/);
    assert.equal(of(b).filter((x) => /搬进新住址.*/.test(x)).length, 2, '前一天、当天各一封');
    // 一直坏到 3 月 13 日以后：第一封放弃，14 日的照排
    down = true; s.set('2027-02-22'); const c = await s.user();
    for (let t = at('2027-02-22T09:05'); t < at('2027-03-14T12:00'); t += 6 * 3600e3) { s.set(iso(t)); await hour(); }
    const st = Object.fromEntries(await taxRows(s, c)); assert.ok(['failed', 'dropped'].includes(st[7]), st[7]); assert.equal(st[1], 'queued');
  } finally { await s.stop(); }
});

test('离期限还早的单独一封：标题、开头、先后各写各的；说 7 天以内的事的邮件排在前面，占下又还回去也不掉到后面', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const mk = async (ev, p) => { const u = await s.user(p); if (ev) await s.store.addEvent(u.id, { type: 'move', date: ev }); return u; };
    const early = await mk(), today = await mk('2027-02-02'), week = await mk('2027-02-06'), soft = await mk(null, { exp: '2027-05-20' }); // soft：2 月 20 日“可以开始准备更新”，不是期限
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }); assert.deepEqual(await sch.runOnce(), { users: 4, mails: 7, items: 7, errors: 0 });
    const m = async (u) => (await s.mails(u)).map((x) => [x.subject, x.prio]).sort((a, b) => a[1] - b[1]), TAX1 = ['【在留导航】有 1 件事要留意', 7];
    assert.deepEqual(await m(early), [TAX1]);
    assert.deepEqual(await m(today), [['【在留导航】有 1 件事今天到期', 2], TAX1]);
    assert.deepEqual(await m(week), [['【在留导航】有 1 件事快到期限', 6], TAX1]);
    assert.deepEqual(await m(soft), [TAX1, TAX1]);
    for (const u of [today, week, soft]) for (const { body: b } of await s.mails(u)) if (TAX.test(b)) { assert.match(b, /下面这件事离期限还有一段时间，先提醒一次/); assert.match(b, /3月15日（还有 27 天）/); assert.match(b, /我今年不用申告/); assert.doesNotMatch(b, /^2\. /m); } else assert.doesNotMatch(b, /3月15日/);
    // 占下没发、还回去（一轮到时间了，积压时每一轮都有）：下一次占到的还是它，不排到早说的后面
    const kind = (x) => [x.to, TAX.test(x.body || x.text) ? '税' : '近'], first = []; for (let i = 0; i < 3; i++) first.push(await s.store.claimNext(600e3));
    assert.deepEqual(first.map(kind), [[today.mail, '近'], [week.mail, '近'], [soft.mail, '近']]);
    for (const x of first) assert.equal(await s.store.releaseMail(x.id, x.lease, { at: x.was }), true);
    const got = []; await deliverOutbox(s.store, { name: 'fake', dev: true, send: async (x) => { got.push(kind(x)); } }, { now: s.now, prepare: (r) => sch.prepare(r), log: () => {} });
    assert.deepEqual(got.slice(0, 3), [[today.mail, '近'], [week.mail, '近'], [soft.mail, '近']]); assert.deepEqual(got.slice(3).map((x) => x[1]), ['税', '税', '税', '税']);
    // 同一个算法：早说的不占“期限”那一档
    assert.deepEqual(mailLane([{ stage: 7, dl: true, early: true }]), { prio: 7, aheadMs: 0 }); assert.equal(mailLane([{ stage: 7, dl: true }]).prio, reminderPrio(7, true)); assert.ok(mailLane([{ stage: 7, dl: false }]).aheadMs > 27 * DAY);
    assert.deepEqual(mailLane([{ stage: 7, dl: true, early: true }, { stage: 1, dl: true }]), { prio: 4, aheadMs: 0 });
    // 今天、明天到期的积压（mail.behind）不把早说的算进去
    s.set('2027-02-16T09:10'); const n0 = await s.store.mailDueBacklog(); await mk(); await sch.runOnce(); assert.equal(await s.store.mailDueBacklog(), n0);
  } finally { await s.stop(); }
});

test('一轮到时间了：真的发信时手上那封放回去，还是排在早说的前面', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }); for (let i = 0; i < 4; i++) await s.user();
    await sch.runOnce(); s.set('2027-02-16T10:05'); const u = await s.user({ exp: '2027-05-20' }); await sch.runOnce();
    // 闸上排不到时刻、一轮的时间也到了：放回去
    let t = s.now(); const real = s.store.takeMailSlot, o = { now: () => t, budgetMs: 1000, sleep: async (ms) => { t += ms; }, prepare: (r) => sch.prepare(r), log: () => {} };
    s.store.takeMailSlot = async () => { t += 2000; return { ok: false, waitMs: 1, paused: false, streak: 0 }; };
    const got = [], sender = { name: 'fake', dev: false, timeoutMs: 1000, send: async (m) => { got.push([m.to, TAX.test(m.text)]); } };
    try { assert.equal((await deliverOutbox(s.store, sender, o)).more, 1); } finally { s.store.takeMailSlot = real; }
    await deliverOutbox(s.store, sender, Object.assign({}, o, { budgetMs: 0 })); assert.equal(got.length, 6); assert.deepEqual(got[0], [u.mail, false]);
  } finally { await s.stop(); }
});

test('3 月 8 日到 13 日和别的事合在一封里：两种都有时，还有几天的期限也写“到期”，和开头那句对得上；全是期限、全不是期限的写法不变', () => {
  const it = (dl, daysLeft, x) => Object.assign({ due: '2027-03-15', daysLeft, txt: 't', dl }, x), of = (...l) => TEXTS.reminder(l, APP, 'u');
  const mix = of(it(false, 4), it(true, 5, { first: true })); assert.equal(mix.subject, '【在留导航】有 2 件事要留意'); assert.match(mix.text, /写着“到期”的是期限/); assert.match(mix.text, /（还有 4 天）[^]*（还有 5 天到期）/);
  assert.match(of(it(true, 5)).text, /快到期限了：[^]*（还有 5 天）/); assert.match(of(it(false, 5)).text, /（还有 5 天）/); assert.match(of(it(true, 27, { early: true })).text, /离期限还有一段时间[^]*（还有 27 天）/);
});

test('重试都用完以后读库又出一次错：2 月的邮件不因此放弃，库好了照发；对方不收这个地址的最多试 3 天', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), iso = (t) => new Date(t + 9 * 3600e3).toISOString().slice(0, 16);
    const go = async (from, to, send, prepare) => { for (let t = at(from); t < at(to); t += 3600e3) { s.set(iso(t)); await deliverOutbox(s.store, { name: 'fake', dev: true, send }, { now: s.now, prepare: prepare || ((r) => sch.prepare(r)), log: () => {} }); } };
    const down = async () => { throw new Error('连不上'); }, tries = async (u) => (await s.mails(u)).map((m) => [m.status, m.tries]), got = [], ok = async (m) => { got.push(m.text); };
    const u = await s.user(); await sch.runOnce(); await go('2027-02-16T09:05', '2027-02-18T01:00', down); assert.equal((await tries(u))[0][0], 'queued'); const n = (await tries(u))[0][1]; assert.ok(n > 5);
    await go('2027-02-18T01:05', '2027-02-18T13:00', ok, async () => { throw new Error('canceling statement due to statement timeout'); });
    assert.deepEqual(await tries(u), [['queued', n + 1]]); assert.equal(got.length, 0);
    await go('2027-02-18T13:05', '2027-02-20T09:00', ok); assert.equal(got.length, 1); assert.match(got[0], TAX); assert.deepEqual(await taxRows(s, u), [[7, 'sent']]);
    // 地址坏了
    s.set('2027-02-20T09:05'); const v = await s.user(); await sch.runOnce(); await go('2027-02-20T09:05', '2027-03-14T00:00', async () => { throw Object.assign(new Error('邮件接口返回 422'), { rejected: true }); });
    const [st, k] = (await tries(v))[0]; assert.equal(st, 'failed'); assert.ok(k >= 8 && k <= 12, '试了 ' + k + ' 次');
  } finally { await s.stop(); }
});

test('哪些算“对方不收这个地址”：HTTP 400、422 算；密钥、对方出错、限流不算', async () => {
  const f = globalThis.fetch, sender = createSender({ MAIL_SENDER: 'http', MAIL_FROM: 'a@example.com', MAIL_HTTP_URL: 'https://mail.example.invalid/x', MAIL_HTTP_KEY: 'k' });
  try {
    for (const [code, want] of [[400, true], [422, true], [401, false], [403, false], [404, false], [429, false], [500, false], [503, false]]) {
      globalThis.fetch = async () => new Response('{}', { status: code });
      await assert.rejects(sender.send({ to: 'b@example.com', subject: 's', text: 't' }), (e) => { assert.equal(!!e.rejected, want, String(code)); return true; });
    }
  } finally { globalThis.fetch = f; }
});

test('拖过了半夜：说“今天到期”的那封算来不及（mail.late），2 月的那封照发；合在一封里、只有一部分过了日子的，照发也照样算', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), logs = [], got = [];
    const go = () => deliverOutbox(s.store, { name: 'fake', dev: true, send: async (m) => { got.push(m.text); } }, { now: s.now, prepare: (r) => sch.prepare(r), log: (x) => logs.push([x.msg, x.n, x.last]) });
    const u = await s.user(); await s.store.addEvent(u.id, { type: 'move', date: '2027-02-02' }); await sch.runOnce();
    s.set('2027-02-17T00:30'); const r = await go(); assert.deepEqual([r.sent, r.dropped, r.late], [1, 1, 1]); assert.deepEqual(logs, [['mail.late', 1, 1]]); assert.equal(got.length, 1); assert.match(got[0], TAX);
    // 3 月 8 日才打开提醒：确定申告（还有 7 天）和今天到期的搬家合在一封
    logs.length = 0; got.length = 0; s.set('2027-03-08T09:05'); const v = await s.user(); await s.store.addEvent(v.id, { type: 'move', date: '2027-02-22' }); await sch.runOnce(); assert.equal((await s.mails(v)).length, 1);
    s.set('2027-03-09T00:30'); const r2 = await go(); assert.deepEqual([r2.sent, r2.dropped, r2.late], [1, 0, 1]); assert.deepEqual(logs, [['mail.late', 1, 1]]); assert.match(got[0], TAX); assert.doesNotMatch(got[0], /搬家/);
    // 办完了的不算来不及
    logs.length = 0; const w = await s.user(); const ev = await s.store.addEvent(w.id, { type: 'move', date: '2027-02-23' }); assert.ok(ev); s.set('2027-03-09T09:05'); await sch.runOnce(); await s.store.deleteEvent(w.id, (await s.store.listEvents(w.id))[0].id);
    assert.equal((await go()).sent, 1); assert.deepEqual(logs, []);
  } finally { await s.stop(); }
});

test('合在一封里排着的时候标了完成、又取消：没有写进那一封的不记成发过，取消以后补上第一封，只一封', async () => {
  const s = await start('2027-03-08T09:05');
  try {
    const u = await s.user(); await s.store.addEvent(u.id, { type: 'move', date: '2027-02-27' });
    await s.app.remind(); await taxDone(s, u, true); await s.app.deliver();
    const sent = async () => (await s.mails(u)).filter((m) => m.status === 'sent').map((m) => m.body);
    assert.equal((await sent()).length, 1); assert.doesNotMatch((await sent())[0], TAX); assert.deepEqual(await taxRows(s, u), [[7, 'dropped']]);
    await s.app.remind(); await s.app.deliver(); assert.equal((await sent()).length, 1, '还标着完成的不发');
    await taxDone(s, u, false);
    for (let i = 0; i < 3; i++) { await s.app.remind(); await s.app.deliver(); }
    assert.equal((await sent()).length, 2); assert.match((await sent())[1], TAX); assert.doesNotMatch((await sent())[1], /搬家/); assert.deepEqual(await taxRows(s, u), [[7, 'sent']]);
    // 没发成、再试之前又取消了完成的：还写回同一封
    const v = await s.user(); await s.store.addEvent(v.id, { type: 'move', date: '2027-02-27' });
    let down = true; const got = [], sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), go = () => deliverOutbox(s.store, { name: 'fake', dev: true, send: async (m) => { if (down) throw new Error('连不上'); got.push(m.text); } }, { now: s.now, prepare: (r) => sch.prepare(r), log: () => {} });
    await sch.runOnce(); await taxDone(s, v, true); await go(); await taxDone(s, v, false); await sch.runOnce(); down = false; s.set('2027-03-08T09:20'); await go();
    assert.equal(got.length, 1); assert.match(got[0], TAX); assert.match(got[0], /搬家/);
  } finally { await s.stop(); }
});

test('在窗口里发布、滚动发布、退回旧版本：第一封只发一次（旧版本只看 7 天以内，不认识的就丢掉）', async () => {
  const s = await start('2027-02-20');
  try {
    const sch = createScheduler({ store: s.store, clock: s.now, appUrl: APP }), sent = async (u) => (await s.mails(u)).filter((m) => m.status === 'sent').length;
    const deliver = (prepare) => deliverOutbox(s.store, { name: 'fake', dev: true, send: async () => {} }, { now: s.now, prepare, log: () => {} });
    const fresh = (r) => sch.prepare(r), old = async () => null; // 旧版本的 prepare：离到期 7 天以上的在它那里不算要发的
    const oldRun = async (u) => { const it = itemsOf(eng(s.now()), s.now()).filter((x) => x.daysLeft <= 7).map((x) => ({ rkey: x.rkey, due: x.due, stage: x.stage, dl: x.dl, again: true })); return it.length ? s.store.queueReminderMail(u.id, it, STAGES, () => ({ subject: 's', body: 'b' })) : 0; };
    // 窗口里才升级：升级后的第一轮补上
    const a = await s.user(); assert.equal(await oldRun(a), 0); assert.equal((await sch.runOnce()).mails, 1);
    // 滚动发布：旧进程拿到了，丢掉；下一轮再排；再被丢掉再排；最后只发出一封
    await deliver(old); assert.deepEqual(await taxRows(s, a), [[7, 'dropped']]);
    s.set('2027-02-20T13:00'); assert.equal((await sch.runOnce()).mails, 1); await deliver(old);
    s.set('2027-02-20T14:00'); assert.equal((await sch.runOnce()).mails, 1); assert.equal((await sch.runOnce()).mails, 0); await deliver(fresh); assert.equal(await sent(a), 1);
    for (const d of ['2027-02-21', '2027-03-01', '2027-03-08']) { s.set(d); assert.equal((await sch.runOnce()).mails, 0, d); assert.equal(await oldRun(a), 0, '退回旧版本 ' + d); }
    // 退回旧版本：2 月的还没发出去就被旧进程丢掉了的，3 月 8 日由旧版本自己排上
    s.set('2027-02-22'); const b = await s.user(); await sch.runOnce(); await deliver(old); assert.equal(await sent(b), 0);
    s.set('2027-03-08'); assert.equal(await oldRun(b), 1); assert.equal(await oldRun(b), 0); await deliver(fresh); assert.equal(await sent(b), 1);
    // 这一天还有别的事的人：两封分开，旧进程只丢掉确定申告那一封，别的照发；之后新版本补上（合在一封里的话，旧版本会记成发过，这个人就没有第一封了）
    const oldPrep = async (r) => { const rows = await s.store.remindersOfMail(r.id), u = { id: r.userId }, evs = await s.store.listEvents(u.id); const l = itemsOf(eng(s.now(), { events: evs }), s.now()).filter((x) => x.daysLeft <= 7 && rows.some((y) => y.rkey === x.rkey && y.stage === x.stage)); return l.length ? TEXTS.reminder(l.map((x) => Object.assign({}, x, { filing: null })), APP, 'u') : null; };
    s.set('2027-02-22T09:05'); const d = await s.user(); await s.store.addEvent(d.id, { type: 'move', date: '2027-02-10' }); assert.equal((await sch.runOnce()).mails, 2); await deliver(oldPrep);
    assert.equal(await sent(d), 1); assert.deepEqual(await taxRows(s, d), [[7, 'dropped']]); s.set('2027-02-22T10:05'); assert.equal((await sch.runOnce()).mails, 1); await deliver(fresh); assert.equal(await sent(d), 2); assert.deepEqual(await taxRows(s, d), [[7, 'sent']]);
    // 旧版本 3 月 8 日已经发过第一封，3 月 9 日升级：不再发
    s.set('2027-03-08'); const c = await s.user(); assert.equal(await oldRun(c), 1); await deliver(fresh); s.set('2027-03-09'); assert.equal((await sch.runOnce()).mails, 0); assert.equal(await sent(c), 1);
  } finally { await s.stop(); }
});

test('同一天的第二轮不开事务；作废了又能排的照排；一页读不出来退回逐个读也不多发；两个进程同时跑只排一封', async () => {
  const s = await start('2027-02-16T09:05');
  try {
    const us = []; for (let i = 0; i < 6; i++) us.push(await s.user());
    await s.store.addEvent(us[0].id, { type: 'move', date: '2027-02-06' });
    const st = s.store, real = st.queueReminderMail; let n = 0; st.queueReminderMail = function (...a) { n++; return real.apply(st, a); };
    const mk = () => createScheduler({ store: st, clock: s.now, appUrl: APP }), sch = mk();
    const r = await Promise.all([sch.runOnce(), mk().runOnce()]); assert.equal(r[0].mails + r[1].mails, 7, '有别的事的那个人两封'); assert.equal(r[0].errors + r[1].errors, 0);
    n = 0; assert.deepEqual(await sch.runOnce(), { users: 6, mails: 0, items: 0, errors: 0 }); assert.equal(n, 0, '排着的时候');
    await s.app.deliver(); s.set('2027-02-17'); assert.equal((await sch.runOnce()).mails, 0); assert.equal(n, 0, '发过以后');
    // 又有新的事：只带新的那件
    await st.addEvent(us[1].id, { type: 'move', date: '2027-02-05' }); assert.deepEqual(await sch.runOnce(), { users: 6, mails: 1, items: 1, errors: 0 }); assert.equal(n, 1);
    const rs = st.reminderStates; st.reminderStates = async () => { throw new Error('断了'); }; const e = console.error; console.error = () => {};
    let f; try { f = await sch.runOnce(); } finally { console.error = e; st.reminderStates = rs; } assert.equal(f.mails, 0); assert.equal(f.fallbackPages, 1);
    // 读完以后、排信以前被别的进程占了：事务里占不到，不多发
    const v = await s.user(); st.reminderStates = async (...a) => { const x = await rs.apply(st, a); await real.call(st, v.id, itemsOf(eng(s.now()), s.now()), STAGES, () => ({ subject: 's', body: 'b' })); return x; };
    try { assert.equal((await sch.runOnce()).mails, 0); } finally { st.reminderStates = rs; } assert.equal((await s.mails(v)).length, 1);
    st.queueReminderMail = real;
  } finally { await s.stop(); }
});
